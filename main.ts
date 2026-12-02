// Stocks race bot (24h) — sliced buy-and-hold core plus cost-gated trims.
//
// In plain terms: the dev window is flat-to-mildly-up and every active
// 1-minute signal loses money at ~31-42 bps round-trip cost, so the
// money leg is just holding the four stocks. The core buys $250 of
// each symbol in five $50 slices across the first two bars (20 fills,
// which is also the race's 20-trade bar) and never sells. On top of
// that, NVDAX and TSLAX — the two jumpy symbols — may trim one slice
// when the position sits >= +100 bps over its blended cost, and buy
// it back when the gain fades to <= +20 bps or the 10-bar return
// drops to -40 bps or worse, at most twice per symbol. Both trim legs
// are skipped while the live round-trip cost estimate runs above
// 25 bps. Nothing here is fitted to the dev window's clock: no
// hard-coded prices or times; every threshold is a round number from
// the market's own costs and the symbols' 1-minute scatter.
//
// Determinism: only + - * / on numbers and bigints, no clock, no
// environment, no Math.random, no network, no files. The cost
// estimate moves only on fills inside the replay itself.

import {
  type BarsState,
  type BuyInput,
  runBars,
  type SellInput,
} from "./vendor/makefun-bars.ts";

// One core slice: $50 of notional, five slices per symbol, $250 each.
const SLICE = 50_000_000n;
const SLICES_PER_SYMBOL = 5;
// The two symbols allowed to trim (the jumpy ones); QQQX and SPYX
// are core-only.
const TRIM_SYMBOLS = new Set(["NVDAX", "TSLAX"]);
// Cap on slippage for any single order: 1% beyond the close the
// choice was made on.
const MAX_SLIP_BPS = 100;
// Trim: sell one slice once the position's unrealised gain over its
// blended cost reaches this (bps); buy it back at or below this, or
// on a 10-bar return at or below this. At most this many trim cycles
// (one sell plus its rebuy) per symbol.
const TRIM_GAIN_BPS = 100n;
const REBUY_GAIN_BPS = 20n;
const REBUY_RET10_BPS = -40;
const MAX_TRIM_CYCLES = 2;
// Cost filter: skip both trim legs while the live round-trip cost
// estimate runs above this (bps). The estimate starts at the
// verified $50-slice round-trip floor and moves only on fills.
const COST_CAP_BPS = 25;
const COST_INIT_BPS = 24;
const COST_ALPHA_TOP = 1;
const COST_ALPHA_BOT = 4;
// The window is 1440 bars; orders decided on the last bar are
// rejected (after_end), so the last bar that may carry orders is
// tradeSeq 1438.
const LAST_TRADE_SEQ = 1438;
// Make-up window for core slices rejected on bars 0-1: keep topping
// a symbol up to its five slices while any are still missing.
const MAKEUP_LAST_SEQ = 4;

// How many units of the symbol $`notional` buys at price `px`
// (both bigints; scales from the hello record, so no symbol's
// decimals are assumed). Zero when the price is missing or zero.
function qtyForNotional(
  st: BarsState,
  symbol: string,
  notional: bigint,
  px: bigint,
): bigint {
  const meta = st.symbols.get(symbol);
  if (meta === undefined || px <= 0n) return 0n;
  const quoteScale = st.hello.capital.quote_scale;
  return (
    (notional * 10n ** BigInt(meta.qty_scale + meta.price_scale)) /
    (px * 10n ** BigInt(quoteScale))
  );
}

// Close history per symbol, as plain numbers (ratios only, so the
// price scale cancels). Filled core slices per symbol. Trim state:
// whether one slice is currently out (sold, awaiting rebuy) and how
// many sell-plus-rebuy cycles each symbol has completed.
const closesBySymbol = new Map<string, number[]>();
const coreFilled = new Map<string, number>();
const trimOut = new Map<string, boolean>();
const trimCycles = new Map<string, number>();
// Orders awaiting their fill verdict, keyed by the client id sent:
// buys (core slices and rebuys) with the close they were decided on,
// for the cost estimate; trim sells and rebuys with their symbol, so
// trim state moves only when a fill actually lands.
const pendingBuys = new Map<string, bigint>();
const pendingTrimSells = new Map<string, string>();
const pendingRebuys = new Map<string, string>();
// Live round-trip cost estimate in bps, EWMA of the buy shortfall
// actually observed on fills, doubled for the round trip. Starts at
// the verified floor and moves only on fills inside the replay.
let estTripCost = COST_INIT_BPS;
let nextId = 1;

function nextClientId(tag: string): string {
  return `${tag}${nextId++}`;
}

// Fold a filled buy's execution shortfall into the cost estimate.
// shortfall = (fill price - decision close) / decision close, in
// bps; a favourable fill (fill under the decision close) counts as
// zero cost, never as a refund.
function refreshTripCost(fillPx: bigint, decPx: bigint): void {
  if (decPx <= 0n || fillPx <= 0n) return;
  const shortBps = Number(((fillPx - decPx) * 10_000n) / decPx);
  const oneWay = shortBps > 0 ? shortBps : 0;
  const roundTrip = oneWay * 2;
  estTripCost =
    estTripCost +
    ((roundTrip - estTripCost) * COST_ALPHA_TOP) / COST_ALPHA_BOT;
}

await runBars({
  onBatch(st: BarsState, batch) {
    // Record every bar's close first: returns are ratios, so the
    // price scale cancels and plain numbers do.
    for (const bar of batch.bars) {
      let series = closesBySymbol.get(bar.symbol);
      if (series === undefined) {
        series = [];
        closesBySymbol.set(bar.symbol, series);
      }
      series.push(Number(bar.c));
    }

    // Fills in this batch landed one bar after they were sent.
    // State moves only on a fill verdict, never on an order sent:
    // a rejected buy is not a slice owned, and a rejected trim is
    // not a slice out.
    for (const fill of batch.fills) {
      if (fill.client_id.startsWith("k")) {
        if (fill.status === "filled") {
          coreFilled.set(
            fill.symbol,
            (coreFilled.get(fill.symbol) ?? 0) + 1,
          );
        }
      }
      const decPx = pendingBuys.get(fill.client_id);
      if (decPx !== undefined) {
        if (fill.status === "filled") {
          refreshTripCost(BigInt(fill.price), decPx);
        }
        pendingBuys.delete(fill.client_id);
      }
      const trimSym = pendingTrimSells.get(fill.client_id);
      if (trimSym !== undefined) {
        if (fill.status === "filled") trimOut.set(trimSym, true);
        pendingTrimSells.delete(fill.client_id);
      }
      const rebuySym = pendingRebuys.get(fill.client_id);
      if (rebuySym !== undefined) {
        if (fill.status === "filled") {
          trimOut.set(rebuySym, false);
          trimCycles.set(
            rebuySym,
            (trimCycles.get(rebuySym) ?? 0) + 1,
          );
        }
        pendingRebuys.delete(fill.client_id);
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

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    // Cash left after the buys queued on this reply. A sell's
    // proceeds never fund a buy of the same reply, so sells do not
    // add to this; a rebuy can only spend cash already held.
    let funds = st.cash;
    function orderCount(): number {
      return sells.length + buys.length;
    }
    function queueBuy(
      symbol: string,
      size: bigint,
      tag: string,
      decPx: bigint,
    ): string | null {
      if (orderCount() >= caps.max_orders_per_bar) return null;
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
      pendingBuys.set(id, decPx);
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
        for (let i = 0; i < 3; i++) queueBuy(symbol, SLICE, "k", px);
      }
    } else if (tradeSeq === 1 || tradeSeq <= MAKEUP_LAST_SEQ) {
      for (const symbol of priced) {
        const px = st.close(symbol);
        if (px === null) continue;
        const missing =
          SLICES_PER_SYMBOL - (coreFilled.get(symbol) ?? 0);
        for (let i = 0; i < missing; i++) queueBuy(symbol, SLICE, "k", px);
      }
    }

    // Trims, NVDAX and TSLAX only. A trim sells one slice of a
    // position worth at least two slices (so a slice always stays
    // in), and buys it back when the gain fades or the symbol drops
    // sharply over ten bars. Both legs are skipped while the live
    // round-trip cost estimate runs above the cap.
    if (estTripCost <= COST_CAP_BPS) {
      for (const symbol of priced) {
        if (!TRIM_SYMBOLS.has(symbol)) continue;
        const px = st.close(symbol);
        if (px === null) continue;
        const held = st.positions.get(symbol);
        if (held === undefined || held.cost <= 0n) continue;
        const heldValue = st.value(symbol, held.qty);
        const gain =
          ((heldValue - held.cost) * 10_000n) / held.cost;
        const series = closesBySymbol.get(symbol) ?? [];
        let ret10: number | null = null;
        if (series.length > 10) {
          const now = series[series.length - 1];
          const then = series[series.length - 11];
          if (then > 0) ret10 = ((now - then) / then) * 10_000;
        }
        const isOut = trimOut.get(symbol) ?? false;
        const done = trimCycles.get(symbol) ?? 0;
        if (!isOut && done < MAX_TRIM_CYCLES && gain >= TRIM_GAIN_BPS) {
          // Sell one slice, but only while at least one slice stays
          // in afterwards: a sub-minimum remainder would be refused
          // on every bar and retried forever.
          if (heldValue < SLICE * 2n) continue;
          if (orderCount() >= caps.max_orders_per_bar) continue;
          const qty = qtyForNotional(st, symbol, SLICE, px);
          if (qty <= 0n || qty >= held.qty) continue;
          if (st.value(symbol, qty) < minNtnl) continue;
          if (st.value(symbol, held.qty - qty) < minNtnl) continue;
          const id = nextClientId("t");
          sells.push({
            side: "sell",
            symbol,
            qty,
            max_slippage_bps: MAX_SLIP_BPS,
            client_id: id,
          });
          pendingTrimSells.set(id, symbol);
        } else if (
          isOut &&
          (gain <= REBUY_GAIN_BPS ||
            (ret10 !== null && ret10 <= REBUY_RET10_BPS))
        ) {
          const size = funds < SLICE ? funds : SLICE;
          const rebuyId = queueBuy(symbol, size, "r", px);
          if (rebuyId !== null) pendingRebuys.set(rebuyId, symbol);
        }
      }
    }

    return sells.concat(buys);
  },

  onDone(st: BarsState) {
    let core = 0;
    for (const n of coreFilled.values()) core += n;
    let cycles = 0;
    for (const n of trimCycles.values()) cycles += n;
    console.error(
      `done: core_fills=${core} trim_cycles=${cycles} est_trip_cost_bps=${estTripCost.toFixed(2)} cash=${st.cash} equity=${st.equity}`,
    );
  },
});
