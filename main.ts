// Tokenized-stock trend bot for make.fun `stocks-race-24h-20261202-0400`
// (agent-fun/bars-replay/v1, Node 22, standard library only plus the vendored
// kit shim under vendor/).
//
// Idea
// ----
// One-minute bars of four xStocks move in rare multi-hour trends separated by
// long, slow fades, and a full round trip costs about 40 bps in fees, slippage
// and pool impact. So the bot trades rarely, rides trends, and never chases
// noise:
//
//   * CORE sleeve (the money-maker): enters when a symbol's 60-minute return
//     clears max(70 bps, one 60-minute volatility) or its 240-minute return
//     clears 120 bps while the 120-minute return is still positive; sizes
//     35% of equity; adds 12% once while the trend persists; sells half at
//     +250 bps over its own cost and lets the rest run behind a trailing stop
//     of 3x the 60-minute volatility (100-300 bps), with a -250 bps stop and
//     a 600-bar maximum hold.
//   * FAST sleeve (the trade-count filler): buys 15-minute bursts of 50 bps
//     or more on the volatile symbols, 7% of equity, and exits at +100 bps,
//     -60 bps or 120 bars. Short-horizon trading is slightly negative
//     expectancy after costs on the dev window, but it is what carries the
//     bot over the 20-trade guardrail; it is kept small so its cost stays
//     small.
//
// Each sleeve keeps its own book (quantity, cost, peak, entry bar) per symbol,
// rebuilt only from the fills the harness reports, so the two sleeves never
// interfere: a sleeve sells only its own quantity. Books are reset completely
// when a sleeve's position closes, so no stale peak or entry bar can ever
// exit a fresh position early. Momentum tests are exact BigInt comparisons
// (no float thresholds); only the volatility estimates use float64.
//
// Risk controls: at most 48% of equity in one symbol (below the 50% cap),
// buys never exceed the cash left in the reply, sells are checked against
// the minimum notional, every order caps slippage at 100 bps, and nothing
// depends on the wall clock, the environment or unseeded randomness: two runs
// on the same bars produce the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

/** Slippage cap on every order, in bps (measured from the latest close). */
const MAX_SLIPPAGE_BPS = 100;
/** Internal per-symbol weight cap, bps of equity (harness cap is 5000). */
const WEIGHT_CAP_BPS = 4800;
/** A buy is sent only while at least this much cash is left in the reply. */
const MIN_CASH_TO_BUY_QUOTE_UNITS = 50_000_000n; // 50 USDC

// CORE sleeve: trend rider.
const CORE_SIZE_BPS = 3500; // 35% of equity on entry
const CORE_ADD_BPS = 1200; // +12% once, while the trend persists
const CORE_ADD_MIN_BARS = 20; // bars between entry/add fills and the add
const CORE_ADD_MIN_R60_BPS = 40;
const CORE_TP_BPS = 250; // sell half at +250 bps over the sleeve's cost
const CORE_SL_BPS = 250; // full exit at -250 bps over the sleeve's cost
const CORE_MAX_HOLD_BARS = 600;
const CORE_COOLDOWN_BARS = 10;
const CORE_ENTRY_FAST_MIN_BPS = 70; // 60-min return floor, bps
const CORE_ENTRY_SLOW_R240_BPS = 120; // 240-min return floor, bps
const CORE_ENTRY_SLOW_R120_BPS = 50; // 120-min return floor, bps
const CORE_TRAIL_K = 3; // trailing stop = K x 60-min volatility
const CORE_TRAIL_MIN_BPS = 100;
const CORE_TRAIL_MAX_BPS = 300;
const CORE_MIN_BARS = 241; // closes needed before a core entry
const CORE_MIN_MABS_BPS = 1.0; // skip near-motionless symbols

// FAST sleeve: 15-minute burst filler, small on purpose.
const FAST_SIZE_BPS = 700; // 7% of equity
const FAST_ENTRY_R15_BPS = 50;
const FAST_TP_BPS = 100;
const FAST_SL_BPS = 60;
const FAST_MAX_HOLD_BARS = 120;
const FAST_COOLDOWN_BARS = 15;
const FAST_MIN_BARS = 61; // closes needed before a fast entry
const FAST_MIN_MABS_BPS = 3.0; // only the volatile symbols qualify

// ---------------------------------------------------------------- series

/** One symbol's close history (raw price units) and 1-minute log returns. */
interface Series {
  closes: bigint[];
  logrets: number[];
}

const seriesBySymbol = new Map<string, Series>();

function seriesOf(symbol: string): Series {
  let s = seriesBySymbol.get(symbol);
  if (s === undefined) {
    s = { closes: [], logrets: [] };
    seriesBySymbol.set(symbol, s);
  }
  return s;
}

/** Mean absolute 1-minute log return over the last `n` bars, in bps. */
function meanAbsBps(s: Series, n: number): number {
  const r = s.logrets;
  if (r.length < n) return 0;
  let sum = 0;
  for (let i = r.length - n; i < r.length; i++) sum += Math.abs(r[i]!);
  return (sum / n) * 10000;
}

/** Population stdev of the last `n` 1-minute log returns, scaled to `n` bars, in bps. */
function sigmaBps(s: Series, n: number): number {
  const r = s.logrets;
  if (r.length < n) return 0;
  let mean = 0;
  for (let i = r.length - n; i < r.length; i++) mean += r[i]!;
  mean /= n;
  let variance = 0;
  for (let i = r.length - n; i < r.length; i++) {
    const d = r[i]! - mean;
    variance += d * d;
  }
  variance /= n;
  return Math.sqrt(variance) * Math.sqrt(n) * 10000;
}

/**
 * Exact test: (close now / close `lookback` closes ago - 1) * 10000 >= `thresholdBps`.
 * Cross-multiplied in BigInt, so no float is ever near a decision boundary.
 */
function returnAtLeastBps(closes: readonly bigint[], lookback: number, thresholdBps: number): boolean {
  if (closes.length <= lookback) return false;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - lookback]!;
  return now * 10000n >= then * (10000n + BigInt(thresholdBps));
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// ---------------------------------------------------------------- sleeves

/** One sleeve's position in one symbol, rebuilt from fills only. */
interface Book {
  qty: bigint;
  cost: bigint; // quote units spent on the quantity still held, fees included
  peak: bigint; // highest close seen while holding (raw price units)
  entrySeq: number; // batch seq whose fills opened the position
  nAdds: number;
  lastAddSeq: number;
  tpDone: boolean;
}

class Sleeve {
  readonly tag: string;
  readonly book = new Map<string, Book>();
  /** Batch seq of each symbol's last full exit (survives the book reset). */
  readonly lastExit = new Map<string, number>();
  /** Client ids of add buys sent but not yet filled. */
  readonly addIds = new Set<string>();
  #n = 0;

  constructor(tag: string) {
    this.tag = tag;
  }

  nextId(): string {
    return `${this.tag}${++this.#n}`;
  }
}

const core = new Sleeve('C');
const fast = new Sleeve('F');

/** Fold the batch's fills into the sleeves' books. */
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const sleeve = fill.client_id.startsWith('C') ? core : fill.client_id.startsWith('F') ? fast : null;
    if (sleeve === null) continue;
    const qty = BigInt(fill.qty);
    const book = sleeve.book.get(fill.symbol);
    if (fill.side === 'buy') {
      const notional = BigInt(fill.notional_quote_units);
      if (book === undefined) {
        sleeve.book.set(fill.symbol, {
          qty,
          cost: notional,
          peak: state.close(fill.symbol) ?? 0n,
          entrySeq: state.seq,
          nAdds: 0,
          lastAddSeq: state.seq,
          tpDone: false,
        });
      } else {
        book.qty += qty;
        book.cost += notional;
        if (sleeve.addIds.has(fill.client_id)) {
          book.nAdds += 1;
          book.lastAddSeq = state.seq;
          sleeve.addIds.delete(fill.client_id);
        }
      }
    } else {
      if (book === undefined) continue;
      const before = book.qty;
      const after = before - qty;
      if (after <= 0n) {
        // Full exit: drop the whole book entry so no stale peak, entry bar
        // or take-profit flag can ever touch the next position.
        sleeve.book.delete(fill.symbol);
        sleeve.lastExit.set(fill.symbol, state.seq);
      } else {
        book.qty = after;
        book.cost = (book.cost * after) / before;
        // A partial sell is a take-profit sell: only those ever sell part.
        if (qty < before) book.tpDone = true;
      }
    }
  }
}

// ---------------------------------------------------------------- decisions

await runBars({
  onBatch(state, batch) {
    // 1. Indicators: append each bar's close (and its log return).
    for (const bar of batch.bars) {
      const s = seriesOf(bar.symbol);
      const c = BigInt(bar.c);
      if (s.closes.length > 0) {
        const prev = s.closes[s.closes.length - 1]!;
        s.logrets.push(Math.log(Number(c) / Number(prev)));
      }
      s.closes.push(c);
    }
    // 2. Fills first: the books are current before any decision is made.
    applyFills(state, batch);

    const orders: OrderInput[] = [];
    let spent = 0n; // quote units this reply's buys have committed
    const accBuy = new Map<string, bigint>();
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    /** Quote units this reply may still spend on `symbol` under the weight cap. */
    function room(symbol: string): bigint {
      const held = state.positions.get(symbol);
      const heldValue = held === undefined ? 0n : state.value(symbol, held.qty);
      const room = (BigInt(WEIGHT_CAP_BPS) * state.equity) / 10000n - heldValue - (accBuy.get(symbol) ?? 0n);
      return room > 0n ? room : 0n;
    }

    /** A buy sized by `fracBps` of equity, capped by weight room and cash. */
    function tryBuy(sleeve: Sleeve, symbol: string, fracBps: number): BuyInput | null {
      const byFrac = (BigInt(fracBps) * state.equity) / 10000n;
      let n = byFrac;
      const r = room(symbol);
      if (n > r) n = r;
      const cashLeft = state.cash - spent;
      if (n > cashLeft) n = cashLeft;
      if (n < minNotional) return null;
      if (cashLeft < MIN_CASH_TO_BUY_QUOTE_UNITS) return null;
      spent += n;
      accBuy.set(symbol, (accBuy.get(symbol) ?? 0n) + n);
      return { side: 'buy', symbol, notional_quote_units: n, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sleeve.nextId() };
    }

    /** A sell is allowed when it empties the harness position or is worth the minimum. */
    function sellOk(symbol: string, qty: bigint): boolean {
      const total = state.positions.get(symbol)?.qty ?? 0n;
      if (qty >= total) return true;
      return state.value(symbol, qty) >= minNotional;
    }

    function sellOrder(sleeve: Sleeve, symbol: string, qty: bigint): SellInput {
      return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sleeve.nextId() };
    }

    const symbols = state.hello.symbols;

    // 3. CORE exits: take half at +250 bps, else trail / stop / max hold.
    for (const { symbol } of symbols) {
      const b = core.book.get(symbol);
      if (b === undefined || b.qty <= 0n) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      if (close > b.peak) b.peak = close;
      const value = state.value(symbol, b.qty);
      if (!b.tpDone && value * 10000n >= b.cost * BigInt(10000 + CORE_TP_BPS)) {
        const half = b.qty / 2n;
        if (half > 0n && sellOk(symbol, half)) orders.push(sellOrder(core, symbol, half));
        continue;
      }
      const trailBps = clamp(CORE_TRAIL_K * sigmaBps(seriesOf(symbol), 60), CORE_TRAIL_MIN_BPS, CORE_TRAIL_MAX_BPS);
      const trailExit = Number(close) < Number(b.peak) * (1 - trailBps / 10000);
      const stopExit = value * 10000n < b.cost * BigInt(10000 - CORE_SL_BPS);
      const holdExit = state.seq - b.entrySeq >= CORE_MAX_HOLD_BARS;
      if (trailExit || stopExit || holdExit) orders.push(sellOrder(core, symbol, b.qty));
    }

    // 4. CORE adds and entries.
    for (const { symbol } of symbols) {
      const s = seriesOf(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const b = core.book.get(symbol);
      if (b !== undefined && b.qty > 0n) {
        if (
          b.nAdds < 1 &&
          b.entrySeq >= 0 &&
          state.seq - b.lastAddSeq >= CORE_ADD_MIN_BARS &&
          returnAtLeastBps(s.closes, 60, CORE_ADD_MIN_R60_BPS) &&
          state.value(symbol, b.qty) > b.cost
        ) {
          const order = tryBuy(core, symbol, CORE_ADD_BPS);
          if (order !== null) {
            core.addIds.add(order.client_id!);
            orders.push(order);
          }
        }
        continue;
      }
      if (s.closes.length < CORE_MIN_BARS) continue;
      if (state.seq - (core.lastExit.get(symbol) ?? -1000000000) < CORE_COOLDOWN_BARS) continue;
      if (meanAbsBps(s, 60) < CORE_MIN_MABS_BPS) continue;
      const sig60 = sigmaBps(s, 60);
      const fastLeg = returnAtLeastBps(s.closes, 60, Math.max(CORE_ENTRY_FAST_MIN_BPS, Math.ceil(sig60)));
      const slowLeg =
        returnAtLeastBps(s.closes, 240, CORE_ENTRY_SLOW_R240_BPS) &&
        returnAtLeastBps(s.closes, 120, CORE_ENTRY_SLOW_R120_BPS) &&
        returnAtLeastBps(s.closes, 60, 0);
      if (!fastLeg && !slowLeg) continue;
      const order = tryBuy(core, symbol, CORE_SIZE_BPS);
      if (order !== null) orders.push(order);
    }

    // 5. FAST exits: +100 bps, -60 bps, or 120 bars.
    for (const { symbol } of symbols) {
      const b = fast.book.get(symbol);
      if (b === undefined || b.qty <= 0n) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      if (close > b.peak) b.peak = close;
      const value = state.value(symbol, b.qty);
      const tp = value * 10000n >= b.cost * BigInt(10000 + FAST_TP_BPS);
      const sl = value * 10000n <= b.cost * BigInt(10000 - FAST_SL_BPS);
      const hold = state.seq - b.entrySeq >= FAST_MAX_HOLD_BARS;
      if (tp || sl || hold) orders.push(sellOrder(fast, symbol, b.qty));
    }

    // 6. FAST entries: 15-minute bursts on volatile symbols.
    for (const { symbol } of symbols) {
      const s = seriesOf(symbol);
      if (state.close(symbol) === null) continue;
      if (fast.book.get(symbol) !== undefined) continue;
      if (s.closes.length < FAST_MIN_BARS) continue;
      if (state.seq - (fast.lastExit.get(symbol) ?? -1000000000) < FAST_COOLDOWN_BARS) continue;
      if (meanAbsBps(s, 60) < FAST_MIN_MABS_BPS) continue;
      if (!returnAtLeastBps(s.closes, 15, FAST_ENTRY_R15_BPS)) continue;
      const order = tryBuy(fast, symbol, FAST_SIZE_BPS);
      if (order !== null) orders.push(order);
    }

    return orders;
  },
});
