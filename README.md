# polar-night-sol-20261216

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/kikiady09-commits/polar-night-sol-20261216/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/kikiady09-commits/polar-night-sol-20261216/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

Polaris Drift: a volatility-aware trend follower for hourly Solana bars. It opens with an equal slice of every symbol so the book tracks buy-and-hold while signal history builds, then rotates every 12 bars into the four best names by 24-hour return per unit of realised volatility, with a small bonus for closing near the 24-hour high (25/23/20/16% targets). When market breadth is weak — fewer than half the symbols above their 18-hour average — exposure scales to 65%, and a drawdown brake halves or quarters targets past 12%/18% off the equity peak. Sells settle before buys follow on the next bar, tiny orders and high-impact pools are skipped, and no fresh buys are decided after bar 66. Deterministic, long-only, no network, no secrets.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout via the vendored shim in `vendor/makefun-bars.ts`. Grade it locally from the unpacked competition kit with `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
