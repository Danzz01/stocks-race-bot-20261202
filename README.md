# Stocks race bot — 24h

A bot for make.fun's `stocks-race-24h-20261202-0400`: it trades four
tokenized US stocks (NVDAX, QQQX, SPYX, TSLAX) minute by minute on
$1,000 of paper money, for the highest net PnL over 24 hours.

## Strategy

- **Core (the money leg):** $250 of each symbol in five $50 slices
  across the first two bars — 20 fills, which is also the race's
  20-trade bar — then hold to the end. The dev window is
  flat-to-mildly-up and every active 1-minute signal loses money at
  ~31–42 bps round-trip cost, so holding is what passes the dev gate.
- **Trims (NVDAX and TSLAX only):** sell one slice when the position
  sits ≥ +100 bps over its blended cost; buy it back when the gain
  fades to ≤ +20 bps or the 10-bar return drops to −40 bps or worse.
  At most two trim cycles per symbol. Both trim legs are skipped
  while the live round-trip cost estimate (EWMA of the buy shortfall
  actually observed on fills, doubled) runs above 25 bps.
- Long only, no leverage, deterministic (no clock, no randomness,
  no network). `vendor/makefun-bars.ts` is a byte-identical copy of
  the kit's `sdk/makefun-bars.ts` shim.

## Run

```
node main.ts
```

Graded locally with the kit's `grade-local --driver process`.
