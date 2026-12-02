// washout-200-plus — long-only cbBTC/USDC bot for the make.fun
// btc-race-24h-20261201-1800 bounty (1-minute bars, $1,000 paper).
//
// Strategy: buy when the tape "says something", then ride with a wide
// trailing stop and a time cap, never catching a falling knife.
//
// Entries (all BigInt comparisons on closes seen; close[k] is the close
// of bar k, bar index = batch seq):
//   - washout (main, re-entry allowed): close < close[k-60] by > 200 bps,
//     up to bar 1319.
//   - sharp dip (first trade only): close < close[k-60] by > 180 bps,
//     from bar 120.
//   - momentum (first trade only): close > close[k-120] by > 100 bps,
//     bars 180-1080.
//   - late trend (first trade only): close > close[k-240] by > 25 bps,
//     from bar 1080.
// Exits (whole position): trailing stop 150 bps below the peak close
// since entry, stop-loss 200 bps below the fill price, or max hold
// 400 bars. max_slippage_bps = 100. Full-cash buys.
//
// Deterministic: no randomness, no wall clock, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 100;

// Entry parameters.
const WASHOUT_BPS = 200n;
const WASHOUT_LOOKBACK = 60;
const WASHOUT_LAST_BAR = 1319;
const DIP_BPS = 180n;
const DIP_LOOKBACK = 60;
const DIP_FIRST_BAR = 120;
const MOM_BPS = 100n;
const MOM_LOOKBACK = 120;
const MOM_FIRST_BAR = 180;
const MOM_LAST_BAR = 1080;
const LATE_BPS = 25n;
const LATE_LOOKBACK = 240;
const LATE_FIRST_BAR = 1080;

// Exit parameters.
const TRAIL_BPS = 150n;
const STOP_BPS = 200n;
const MAX_HOLD_BARS = 400;

const BPS = 10_000n;

// Closes seen so far, indexed by bar (batch seq).
const closes: bigint[] = [];

// Position state, set when a buy fill lands.
let entryPrice: bigint | null = null;
let entryIndex: number | null = null;
let peak: bigint | null = null;

// Number of buy fills so far this run. The dip / momentum /
// late-trend entries only fire before any trade.
let tradesStarted = 0;

// Orders awaiting their fill in the next batch.
let pendingBuyId: string | null = null;
let pendingBuySeq = -1;
let pendingSellId: string | null = null;
let pendingSellSeq = -1;

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes[state.seq] = BigInt(bar.c);
    const close = bar === undefined ? null : BigInt(bar.c);

    // Resolve pending orders from this batch's fills.
    let buyResolved = false;
    let sellResolved = false;
    for (const f of batch.fills) {
      if (f.client_id === pendingBuyId) {
        buyResolved = true;
        pendingBuyId = null;
        if (f.status === 'filled') {
          entryPrice = BigInt(f.price);
          entryIndex = f.fill_bar;
          peak = entryPrice;
          // Count only a filled buy: a rejected order must not consume the
          // first-trade-of-the-day slot for the dip/momentum/late entries.
          tradesStarted += 1;
        }
      } else if (f.client_id === pendingSellId) {
        sellResolved = true;
        pendingSellId = null;
        if (f.status === 'filled') {
          entryPrice = null;
          entryIndex = null;
          peak = null;
        }
      }
    }
    // Drop a stale pending flag if its resolution never shows up.
    if (pendingBuyId !== null && !buyResolved && state.seq > pendingBuySeq) {
      pendingBuyId = null;
    }
    if (pendingSellId !== null && !sellResolved && state.seq > pendingSellSeq) {
      pendingSellId = null;
    }

    if (state.warmingUp || close === null) return orders;

    // Defensive fallback: a position is held but the entry price was
    // never recorded (e.g. a missed fill). Derive it from the position
    // cost so the exits still have something to work from.
    const qty = heldQty(state);
    if (qty > 0n && entryPrice === null) {
      const pos = state.positions.get(SYMBOL);
      if (pos !== undefined && pos.qty > 0n) {
        const sym = state.symbols.get(SYMBOL);
        if (sym !== undefined) {
          entryPrice =
            (pos.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
            (pos.qty * 10n ** BigInt(state.hello.capital.quote_scale));
          if (entryIndex === null) entryIndex = state.seq;
          if (peak === null) peak = entryPrice;
        }
      }
    }

    if (qty > 0n && pendingSellId === null) {
      // Holding: maintain the peak and check the exits.
      if (entryPrice !== null) {
        if (peak === null || close > peak) peak = close;
        const trailHit =
          peak !== null && close * BPS < peak * (BPS - TRAIL_BPS);
        const stopHit = close * BPS < entryPrice * (BPS - STOP_BPS);
        const holdHit =
          entryIndex !== null && state.seq - entryIndex >= MAX_HOLD_BARS;
        if (trailHit || stopHit || holdHit) {
          const id = state.clientId();
          pendingSellId = id;
          pendingSellSeq = state.seq;
          orders.push({
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
        }
      }
      return orders;
    }

    if (qty === 0n && pendingBuyId === null) {
      // Flat: check the entries, washout first.
      const k = state.seq;
      const drop60 =
        k >= WASHOUT_LOOKBACK &&
        closes[k - WASHOUT_LOOKBACK] !== undefined &&
        close * BPS < closes[k - WASHOUT_LOOKBACK]! * (BPS - WASHOUT_BPS);
      const dip =
        tradesStarted === 0 &&
        k >= DIP_FIRST_BAR &&
        k >= DIP_LOOKBACK &&
        closes[k - DIP_LOOKBACK] !== undefined &&
        close * BPS < closes[k - DIP_LOOKBACK]! * (BPS - DIP_BPS);
      const momentum =
        tradesStarted === 0 &&
        k >= MOM_FIRST_BAR &&
        k <= MOM_LAST_BAR &&
        k >= MOM_LOOKBACK &&
        closes[k - MOM_LOOKBACK] !== undefined &&
        close * BPS > closes[k - MOM_LOOKBACK]! * (BPS + MOM_BPS);
      const late =
        tradesStarted === 0 &&
        k >= LATE_FIRST_BAR &&
        k >= LATE_LOOKBACK &&
        closes[k - LATE_LOOKBACK] !== undefined &&
        close * BPS > closes[k - LATE_LOOKBACK]! * (BPS + LATE_BPS);
      const washout = drop60 && k <= WASHOUT_LAST_BAR;
      if (washout || dip || momentum || late) {
        const cash = state.cash;
        if (cash > 0n) {
          const id = state.clientId();
          pendingBuyId = id;
          pendingBuySeq = state.seq;
          orders.push({
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
            client_id: id,
          });
        }
      }
    }

    return orders;
  },
});
