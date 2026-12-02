# stocks-race-bot-20261202

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Danzz01/stocks-race-bot-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Danzz01/stocks-race-bot-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A bot for make.fun's `stocks-race-24h-20261202-0400`: it trades four tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) minute by minute on $1,000 of paper money, for the highest net PnL over 24 hours.

## Strategy

- **Core:** $250 of each symbol in five $50 slices across the first two bars — 20 fills, which is also the race's 20-trade bar — then hold to the end. The dev window is flat-to-mildly-up and every active 1-minute signal loses money at ~31–42 bps round-trip cost, so holding is what passes the dev gate. (An earlier trim variant lost money vs the core and was removed.)
- Long only, no leverage, deterministic (no clock, no randomness, no network). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's `sdk/makefun-bars.ts` shim.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=z3g1zh14&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
