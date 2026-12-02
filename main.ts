// Stocks race bot (24h) — sliced buy-and-hold core, no trims (v1b).
//
// In plain terms: the dev window is flat-to-mildly-up and every active
// 1-minute signal loses money at ~31-42 bps round-trip cost, so the
// money leg is just holding the four stocks. The core buys $250 of
// each symbol in five $50 slices across the first two bars (20 fills,
// which is also the race's 20-trade bar) and never sells. The v1
// trims (NVDAX/TSLAx, 8 extra trades) lost ~$0.54 net against the
// buy-and-hold baseline (+$1.42 vs +$1.96), so this variant drops
// them entirely: same sliced core, no sells at all. Nothing here is
// fitted to the dev window's clock: no hard-coded prices or times;
// every threshold is a round number from the market's own costs.
//
// Determinism: only + - * / on numbers and bigints, no clock, no
// environment, no Math.random, no network, no files.

import {
  type BarsState,
  type BuyInput,
  runBars,
} from "./vendor/makefun-bars.ts";

// One core slice: $50 of notional, five slices per symbol, $250 each.
const SLICE = 50_000_000n;
const SLICES_PER_SYMBOL = 5;
// Cap on slippage for any single order: 1% beyond the close the
// choice was made on.
const MAX_SLIP_BPS = 100;
// The window is 1440 bars; orders decided on the last bar are
// rejected (after_end), so the last bar that may carry orders is
// tradeSeq 1438.
const LAST_TRADE_SEQ = 1438;
// Make-up window for core slices rejected on bars 0-1: keep topping
// a symbol up to its five slices while any are still missing.
const MAKEUP_LAST_SEQ = 4;

// Filled core slices per symbol.
const coreFilled = new Map<string, number>();
let nextId = 1;

function nextClientId(tag: string): string {
  return `${tag}${nextId++}`;
}

await runBars({
  onBatch(st: BarsState, batch) {
    // Fills in this batch landed one bar after they were sent.
    // State moves only on a fill verdict, never on an order sent:
    // a rejected buy is not a slice owned.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith("k")) {
        if (fill.status === "filled") {
          coreFilled.set(
            fill.symbol,
            (coreFilled.get(fill.symbol) ?? 0) + 1,
          );
        }
      }
    }

    // While warming up every order would be rejected and never
    // retried: wait for the scored window.
    if (st.warmingUp) return [];
    // Bars are counted from the first tradeable batch, so a warm-up
    // (if the window has one) shifts nothing.
    const tradeSeq = st.seq - st.warmupBars;
    if (tradeSeq < 0 || tradeSeq > LAST_TRADE_SEQ) return [];

    const caps = st.hello.caps;
    const minNtnl = BigInt(st.hello.fees.min_notional_quote_units);
    // Symbols in universe order that have a close to trade on.
    const priced = st.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => st.close(symbol) !== null);
    if (priced.length === 0) return [];

    const buys: BuyInput[] = [];
    // Cash left after the buys queued on this reply.
    let funds = st.cash;
    function queueBuy(
      symbol: string,
      size: bigint,
      tag: string,
    ): string | null {
      if (buys.length >= caps.max_orders_per_bar) return null;
      if (size < minNtnl || size > funds) return null;
      if (st.weightRoom(symbol) < size) return null;
      const id = nextClientId(tag);
      buys.push({
        side: "buy",
        symbol,
        notional_quote_units: size,
        max_slippage_bps: MAX_SLIP_BPS,
        client_id: id,
      });
      funds -= size;
      return id;
    }

    // Core: three slices per symbol on the first tradeable bar, then
    // top every symbol up to its five slices on the second bar (the
    // two planned slices plus any first-bar buy that was rejected),
    // with a short make-up window after that for the same reason.
    // Twelve orders on bar 0, eight on bar 1, twenty fills in all.
    if (tradeSeq === 0) {
      for (const symbol of priced) {
        const px = st.close(symbol);
        if (px === null) continue;
        for (let i = 0; i < 3; i++) queueBuy(symbol, SLICE, "k");
      }
    } else if (tradeSeq === 1 || tradeSeq <= MAKEUP_LAST_SEQ) {
      for (const symbol of priced) {
        const px = st.close(symbol);
        if (px === null) continue;
        const missing =
          SLICES_PER_SYMBOL - (coreFilled.get(symbol) ?? 0);
        for (let i = 0; i < missing; i++) queueBuy(symbol, SLICE, "k");
      }
    }

    return buys;
  },

  onDone(st: BarsState) {
    let core = 0;
    for (const n of coreFilled.values()) core += n;
    console.error(
      `done: core_fills=${core} cash=${st.cash} equity=${st.equity}`,
    );
  },
});
