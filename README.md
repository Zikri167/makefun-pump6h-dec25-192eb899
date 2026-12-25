# Inflow Sprint Dec 25 — Pump.fun Paper Sprint

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Zikri167/makefun-pump6h-dec25-192eb899/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/Zikri167/makefun-pump6h-dec25-192eb899/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Entry for the [Pump.fun 6H Paper Sprint (Dec 25) on make.fun](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).

## Strategy

Deterministic paper-trading bot for the pump.fun replay. It buys young
bonding curves absorbing a large net SOL inflow with little sell flow
against it, adds in small slices only while a position marks above water,
cuts losers at a tight liquidation-mark stop, banks part of a triple,
trails the rest, and exits every position after a hard holding limit.
Tiny paced probes on qualifying curves keep the 20-coin round-trip
qualification safely met across the whole window. No network, no
randomness, no clock reads: decisions are a pure function of the batch
stream.

## Layout

- `main.ts` — thin entrypoint (`node main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — vendored make.fun SDK shim

MIT licensed; see LICENSE.
