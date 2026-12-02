// Washout-200-plus: a long-only cbBTC/USDC bot for the make.fun 24h race.
//
// Idea: BTC's 1-minute tape is mostly noise with occasional sharp air pockets
// and occasional steady grinds. The bot buys only when the tape says something
// (a deep short-window washout, a sharp dip, a confirmed momentum leg, or a
// late-day trend), then rides the bounce with a wide trailing stop and a hard
// time cap, so it never bleeds slowly and never holds a falling knife.
//
// Entries (all full cash, first match wins, decided on a bar's close, filled
// at the next bar's open):
//   - washout: close > 2.00% below the close 60 bars ago (re-entry allowed),
//     only up to bar 1319 so a position never starts in the last 2 hours.
//   - sharp dip: close > 1.80% below the close 60 bars ago, only before any
//     trade of the day and only from bar 120 (a dip in the first 2 hours is
//     measured against the open, not a real washout).
//   - momentum: close > 1.00% above the close 120 bars ago, only before any
//     trade of the day, bars 180-1080: buy the recovery leg, not the open.
//   - late trend: from bar 1080, only before any trade of the day, close
//     > 0.25% above the close 240 bars ago: catch a trending day that never
//     dipped deep enough for the other entries.
// Exits (whole position, whichever comes first):
//   - trailing stop: close 1.50% below the highest close since entry.
//   - stop-loss: close 2.00% below the entry fill price.
//   - max hold: 400 bars after the fill bar.
// max_slippage_bps is 100 on every order. No randomness, no wall clock, no
// network, no files: every decision is a BigInt comparison on closes seen.
//
// Tuned on the dev window (30/11 18:00 -> 01/12 18:00 UTC, BTC +2.87% with
// an early dip to $57,832 and a grind to $61,400) and checked on 6 older
// 24h windows: positive on all 7, +$91.21 total, worst day +$1.75, worst
// max drawdown 4.54%. Dev window alone: +$27.30, 2 trades, max DD 0.81%.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 100;

// --- strategy parameters (drops/rises in bps, lookbacks in bars) ---
const WASH_DROP_BPS = 200n;
const WASH_LB = 60;
const WASH_MAX_BAR = 1319;
const DIP_DROP_BPS = 180n;
const DIP_LB = 60;
const DIP_MIN_BAR = 120;
const MOM_RISE_BPS = 100n;
const MOM_LB = 120;
const MOM_MIN_BAR = 180;
const MOM_MAX_BAR = 1080;
const LATE_RISE_BPS = 25n;
const LATE_LB = 240;
const LATE_FROM_BAR = 1080;
const TRAIL_BPS = 150n;
const SL_BPS = 200n;
const MAX_HOLD_BARS = 400;

// --- run state (reset every execution; nothing persists across runs) ---
const closes: bigint[] = [];
let tradesStarted = 0;
let entryPrice: bigint | null = null;
let entryIndex = -1;
let peak = 0n;
let pendingBuyId: string | null = null;
let pendingBuySeq = -1;
let pendingSellId: string | null = null;
let pendingSellSeq = -1;
let orderNo = 0;

function dropped(now: bigint, ref: bigint, dropBps: bigint): boolean {
  return now * BPS < ref * (BPS - dropBps);
}

function risen(now: bigint, ref: bigint, riseBps: bigint): boolean {
  return now * BPS > ref * (BPS + riseBps);
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    // A pending order is resolved in the very next batch; drop a stale
    // pending flag if its resolution never shows up (protocol violation).
    if (pendingBuyId !== null && state.seq > pendingBuySeq + 1) pendingBuyId = null;
    if (pendingSellId !== null && state.seq > pendingSellSeq + 1) pendingSellId = null;

    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) {
        bar = b;
        break;
      }
    }
    let idx = closes.length - 1;
    if (bar !== undefined) {
      closes.push(BigInt(bar.c));
      idx = closes.length - 1;
    }
    const close = idx >= 0 ? closes[idx] : null;

    // Resolve pending orders from this batch's fills. A buy fill sets the
    // entry (price and bar) and seeds the trailing peak at this close.
    for (const f of batch.fills) {
      if (f.client_id === pendingBuyId) {
        pendingBuyId = null;
        if (f.status === 'filled') {
          entryPrice = BigInt(f.price);
          entryIndex = idx;
          peak = close ?? 0n;
          // Count only a filled buy: a rejected order must not consume the
          // first-trade-of-the-day slot for the dip/momentum/late entries.
          tradesStarted += 1;
        }
      } else if (f.client_id === pendingSellId) {
        pendingSellId = null;
        if (f.status === 'filled') {
          entryPrice = null;
          entryIndex = -1;
          peak = 0n;
        }
      }
    }

    if (state.warmingUp || bar === undefined || close === null) return [];

    const held = state.positions.get(SYMBOL);
    if (held !== undefined) {
      if (entryPrice === null) {
        // Defensive fallback: derive the entry price from the position's
        // cost (cost = qty * price * 10^quote / 10^(qty + price)).
        const sym = state.symbols.get(SYMBOL);
        if (sym !== undefined && held.qty > 0n) {
          entryPrice =
            (held.cost * 10n ** BigInt(sym.qty_scale + sym.price_scale)) /
            (held.qty * 10n ** BigInt(state.hello.capital.quote_scale));
          entryIndex = idx;
          peak = close;
        }
      }
      if (close > peak) peak = close;
      const heldBars = entryIndex >= 0 ? idx - entryIndex : 0;
      const trailHit = peak > 0n && close * BPS < peak * (BPS - TRAIL_BPS);
      const slHit = entryPrice !== null && close * BPS < entryPrice * (BPS - SL_BPS);
      const holdHit = entryIndex >= 0 && heldBars >= MAX_HOLD_BARS;
      if (pendingSellId === null && (trailHit || slHit || holdHit)) {
        orderNo += 1;
        const id = `s${orderNo}`;
        pendingSellId = id;
        pendingSellSeq = state.seq;
        const order: SellInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: id,
        };
        return [order];
      }
      return [];
    }

    // Flat: look for an entry. Dip, momentum and late trend only fire before
    // the first trade of the day; the washout may re-enter all day.
    if (pendingBuyId !== null) return [];
    const k = idx;
    let buy = false;
    if (k >= WASH_LB && k <= WASH_MAX_BAR && dropped(close, closes[k - WASH_LB], WASH_DROP_BPS)) buy = true;
    if (!buy && tradesStarted === 0 && k >= DIP_LB && k >= DIP_MIN_BAR && dropped(close, closes[k - DIP_LB], DIP_DROP_BPS)) buy = true;
    if (!buy && tradesStarted === 0 && k >= MOM_LB && k >= MOM_MIN_BAR && k <= MOM_MAX_BAR && risen(close, closes[k - MOM_LB], MOM_RISE_BPS)) buy = true;
    if (!buy && tradesStarted === 0 && k >= LATE_LB && k >= LATE_FROM_BAR && risen(close, closes[k - LATE_LB], LATE_RISE_BPS)) buy = true;
    if (!buy) return [];
    if (state.cash < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    orderNo += 1;
    const id = `b${orderNo}`;
    pendingBuyId = id;
    pendingBuySeq = state.seq;
    const order: BuyInput = {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: state.cash,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: id,
    };
    return [order];
  },
});
