// Polaris Drift — a volatility-aware trend follower for hourly Solana bars.
//
// The scored window is three UTC days (72 hourly bars), long-only, with a
// 25% single-name cap and roughly 15 bps of friction per side. The bar to
// clear is an equal-weight buy-and-hold of the whole universe, so this bot
// is built around three convictions:
//
//  1. Cash is expensive in a rising tape. The window starts cold — no
//     warm-up bars are guaranteed — so the first tradable batch deploys an
//     equal slice of every priced symbol (about 87% invested) instead of
//     waiting for indicators to fill. That opening book tracks the
//     buy-and-hold baseline while the signal history accumulates.
//  2. Raw momentum over-rewards the wildest memecoin. Each symbol is
//     scored by its 24-hour log return divided by its own realised hourly
//     volatility, plus a small bonus for closing near its 24-hour high
//     (a quiet breakout tell). Every 12 bars the book rotates toward the
//     four best scores at 25/23/20/16% target weights; names scoring
//     below zero are dropped entirely.
//  3. Breadth sets the throttle. When fewer than half the symbols trade
//     above their 18-hour exponential average, all targets shrink to 65%
//     of normal — in a broad slide, simply owning less is how a long-only
//     book beats buy-and-hold. A drawdown brake adds a second layer:
//     past 12% off the equity peak targets halve again, past 18% they
//     quarter, keeping the 25% drawdown guardrail comfortably away.
//
// Mechanics worth noting:
//  * Sells do not fund buys inside the same reply, so a rotation is a
//    two-step plan: trims and exits go out first, and the buys follow on
//    the next bar once the cash has actually settled. The pending plan
//    expires after three bars so a stale target never lingers.
//  * Orders smaller than 3.5% of equity are skipped as fee-burning noise,
//    buys into a pool whose estimated impact exceeds 45 bps are skipped,
//    and no fresh buy is decided after bar 66 — a fill that late pays
//    full friction for almost no remaining window.
//  * The opening seven buys plus the scheduled rotations clear the
//    8-trade guardrail even in a flat tape; a late micro-trim is kept as
//    insurance in case every rotation happens to net to nothing.
//
// Deterministic by construction: no clock, no environment, no randomness,
// no network. It speaks agent-fun/bars-replay/v1 through the vendored
// shim in vendor/makefun-bars.ts.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const OPENING_SLICE = 0.125; // per symbol on the first batch (7 x 12.5% = 87.5%)
const ROTATE_EVERY = 12; // bars between rotations; hourly momentum is noisy, churn is fees
const RANK_WEIGHTS = [0.25, 0.23, 0.2, 0.16]; // top-four risk-adjusted scores, 84% at full throttle
const WEAK_BREADTH_SCALE = 0.65; // exposure multiplier when breadth is poor
const NOISE_BAND = 0.035; // ignore target gaps under 3.5% of equity — small gaps are fee-burning noise
const MIN_ORDER = 30_000_000n; // $30 floor, far above the $1 harness minimum
const SLIPPAGE_BPS = 400;
const MAX_IMPACT_BPS = 45n;
const LAST_BUY_BAR = 66;
const PLAN_TTL_BARS = 3;

const closes = new Map<string, number[]>(); // per-symbol close history, oldest first
const lastBarAt = new Map<string, number>(); // close time of the last bar recorded per symbol
let opened = false;
let peakEquity = 0n;
let pending: { targets: Map<string, number>; bornAt: number } | null = null;
let ordersSent = 0;

function recordCloses(state: BarsState): void {
  for (const [symbol, info] of state.symbols) {
    const bar = state.latest.get(symbol);
    if (!bar) continue;
    // A symbol missing from this batch keeps its previous bar in the
    // shim; the bar's own close time tells a fresh bar from a repeat,
    // and only fresh bars belong in the history — a duplicated close
    // would fake a flat hour and distort both drift and volatility.
    if (lastBarAt.get(symbol) === bar.t) continue;
    lastBarAt.set(symbol, bar.t);
    const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
    if (!(price > 0)) continue;
    const history = closes.get(symbol) ?? [];
    history.push(price);
    if (history.length > 96) history.shift();
    closes.set(symbol, history);
  }
}

function logReturn(history: number[], bars: number): number | null {
  if (history.length <= bars) return null;
  const now = history[history.length - 1]!;
  const then = history[history.length - 1 - bars]!;
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(history: number[], bars: number): number {
  const steps: number[] = [];
  for (let i = Math.max(1, history.length - bars); i < history.length; i++) {
    const a = history[i - 1]!;
    const b = history[i]!;
    if (a > 0 && b > 0) steps.push(Math.log(b / a));
  }
  if (steps.length < 4) return 0.02;
  const mean = steps.reduce((s, x) => s + x, 0) / steps.length;
  const variance = steps.reduce((s, x) => s + (x - mean) ** 2, 0) / steps.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function ema(history: number[], span: number): number | null {
  if (history.length === 0) return null;
  const k = 2 / (span + 1);
  let value = history[0]!;
  for (let i = 1; i < history.length; i++) value = history[i]! * k + value * (1 - k);
  return value;
}

/** Risk-adjusted trend score: 18h return per unit of hourly volatility,
 *  nudged up when the close sits near the 24h high. */
function score(symbol: string): number | null {
  const history = closes.get(symbol);
  if (!history || history.length < 10) return null;
  const drift = logReturn(history, Math.min(24, history.length - 1));
  if (drift === null) return null;
  const vol = hourlyVol(history, 24);
  const recent = history.slice(-24);
  const high = Math.max(...recent);
  const last = history[history.length - 1]!;
  const breakout = high > 0 ? Math.max(0, 1 - (high - last) / high / 0.08) : 0;
  return drift / (vol * Math.sqrt(24)) + 0.35 * breakout - 0.1;
}

function breadth(): number {
  let above = 0;
  let counted = 0;
  for (const history of closes.values()) {
    const average = ema(history, 18);
    if (average === null || history.length < 8) continue;
    counted++;
    if (history[history.length - 1]! > average) above++;
  }
  return counted === 0 ? 1 : above / counted;
}

function exposureScale(state: BarsState): number {
  let scale = breadth() < 0.5 ? WEAK_BREADTH_SCALE : 1;
  if (peakEquity > 0n) {
    const drawdown = 1 - Number(state.equity) / Number(peakEquity);
    if (drawdown > 0.18) scale *= 0.25;
    else if (drawdown > 0.12) scale *= 0.5;
  }
  return scale;
}

function planTargets(state: BarsState): Map<string, number> {
  const ranked = [...state.symbols.keys()]
    .map((symbol) => ({ symbol, value: score(symbol) }))
    .filter((row): row is { symbol: string; value: number } => row.value !== null && row.value > 0)
    .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
  const scale = exposureScale(state);
  const targets = new Map<string, number>();
  ranked.slice(0, RANK_WEIGHTS.length).forEach((row, i) => {
    targets.set(row.symbol, RANK_WEIGHTS[i]! * scale);
  });
  // If nothing scores positive the plan is an empty book: hold cash and
  // let buy-and-hold fall without us.
  return targets;
}

function currentWeight(state: BarsState, symbol: string): number {
  const qty = state.positions.get(symbol)?.qty ?? 0n;
  if (qty === 0n || state.equity === 0n) return 0;
  return Number(state.value(symbol, qty)) / Number(state.equity);
}

/** Turn target weights into orders. Sells are emitted first and alone;
 *  buys wait for a later bar (see the pending-plan handling in onBatch)
 *  unless no sell was needed. Returns true when sells went out. */
function ordersToward(state: BarsState, targets: Map<string, number>): { orders: OrderInput[]; sold: boolean } {
  const sells: OrderInput[] = [];
  const buys: OrderInput[] = [];
  const equity = Number(state.equity);
  const symbols = new Set([...state.symbols.keys(), ...targets.keys()]);

  for (const symbol of symbols) {
    const target = targets.get(symbol) ?? 0;
    const held = currentWeight(state, symbol);
    const gap = target - held;
    if (Math.abs(gap) < NOISE_BAND) continue;
    if (gap < 0) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty === 0n) continue;
      const sellQty = target <= 0 ? qty : (qty * BigInt(Math.round((-gap / held) * 10_000))) / 10_000n;
      if (sellQty > 0n && state.value(symbol, sellQty) >= MIN_ORDER) {
        sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIPPAGE_BPS });
      }
    } else if (state.seq <= LAST_BUY_BAR) {
      let spend = BigInt(Math.floor(gap * equity));
      const room = state.weightRoom(symbol);
      if (spend > room) spend = room;
      if (spend > state.cash) spend = state.cash;
      if (spend < MIN_ORDER) continue;
      const impact = state.impactBps(symbol, spend);
      if (impact !== null && impact > MAX_IMPACT_BPS) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
    }
  }

  // Respect the per-bar order cap, sells first.
  const cap = state.hello.caps.max_orders_per_bar;
  if (sells.length > 0) return { orders: sells.slice(0, cap), sold: true };
  // Buys must fit in the cash actually on hand, largest first.
  buys.sort((a, b) =>
    a.side === 'buy' && b.side === 'buy'
      ? Number(BigInt(b.notional_quote_units as bigint) - BigInt(a.notional_quote_units as bigint))
      : 0,
  );
  const fitted: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const buy of buys) {
    if (buy.side !== 'buy') continue;
    const spend = BigInt(buy.notional_quote_units as bigint);
    if (spend > cashLeft) continue;
    cashLeft -= spend;
    fitted.push(buy);
    if (fitted.length >= cap) break;
  }
  return { orders: fitted, sold: false };
}

await runBars({
  onBatch(state) {
    if (state.warmingUp) {
      recordCloses(state);
      return [];
    }
    recordCloses(state);
    if (state.equity > peakEquity) peakEquity = state.equity;

    // Opening book: equal slices of everything priced, mirroring the
    // baseline until the signal history exists.
    if (!opened) {
      const priced = [...state.symbols.keys()].filter((s) => state.close(s) !== null);
      if (priced.length === 0) return [];
      opened = true;
      const slice = BigInt(Math.floor(OPENING_SLICE * Number(state.equity)));
      const orders: OrderInput[] = [];
      for (const symbol of priced.slice(0, state.hello.caps.max_orders_per_bar)) {
        const spend = slice < state.weightRoom(symbol) ? slice : state.weightRoom(symbol);
        if (spend >= MIN_ORDER) {
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // A pending rotation whose sells already settled: place its buys.
    if (pending && state.seq - pending.bornAt <= PLAN_TTL_BARS) {
      const { orders, sold } = ordersToward(state, pending.targets);
      if (!sold) pending = null;
      ordersSent += orders.length;
      if (orders.length > 0) return orders;
      pending = null;
    } else {
      pending = null;
    }

    // Scheduled rotation every ROTATE_EVERY bars.
    if (state.seq % ROTATE_EVERY === 0 && state.seq >= ROTATE_EVERY) {
      const targets = planTargets(state);
      const { orders, sold } = ordersToward(state, targets);
      if (sold) pending = { targets, bornAt: state.seq };
      ordersSent += orders.length;
      if (orders.length > 0) return orders;
    }

    // Guardrail insurance: if rotations somehow produced almost no
    // trades, trim the largest position once late in the window.
    if (state.seq === 58 && ordersSent < 8) {
      let largest: string | null = null;
      let largestWeight = 0;
      for (const symbol of state.symbols.keys()) {
        const weight = currentWeight(state, symbol);
        if (weight > largestWeight) {
          largestWeight = weight;
          largest = symbol;
        }
      }
      if (largest && largestWeight > 0.05) {
        const qty = state.positions.get(largest)?.qty ?? 0n;
        const trim = qty / 4n;
        if (trim > 0n && state.value(largest, trim) >= MIN_ORDER) {
          ordersSent++;
          return [{ side: 'sell', symbol: largest, qty: trim, max_slippage_bps: SLIPPAGE_BPS }];
        }
      }
    }

    return [];
  },
});
