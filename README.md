# Washout-200-plus — a cbBTC trading bot for make.fun

[![make.fun](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/huydieu9296/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/huydieu9296/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800)

A long-only bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on
1-minute on-chain bars, with $1,000 of paper money, for the
[make.fun 24h race](https://make.fun/bounty/btc-race-24h-20261201-1800)
($100 in prizes, 50 places paid).

## Strategy

BTC's 1-minute tape is mostly noise with occasional sharp air pockets and
occasional steady grinds. The bot buys only when the tape says something,
then rides the bounce with a wide trailing stop and a hard time cap.

**Entries** (all full cash, first match wins, decided on a bar's close,
filled at the next bar's open):

| Entry | Rule |
|---|---|
| Washout | Close > 2.00% below the close 60 bars ago; may re-enter; only up to bar 1319 |
| Sharp dip | Close > 1.80% below the close 60 bars ago; only before any trade of the day, from bar 120 |
| Momentum | Close > 1.00% above the close 120 bars ago; only before any trade of the day, bars 180–1080 |
| Late trend | From bar 1080, only before any trade of the day, close > 0.25% above the close 240 bars ago |

**Exits** (whole position, whichever comes first): trailing stop 1.50%
below the highest close since entry, stop-loss 2.00% below the entry fill
price, or 400 bars after the fill bar. `max_slippage_bps` is 100 on every
order.

No randomness, no wall clock, no network, no files: every decision is a
BigInt comparison on closes seen. `vendor/makefun-bars.ts` is a byte-identical
copy of the kit's SDK shim.

## Dev-window grade

Dev window: 30/11 18:00 → 01/12 18:00 UTC, 1,440 bars, BTC +2.87%
(early dip to $57,832, grind to $61,400). Graded with the kit's
`grade-local --driver process`:

| Net PnL | Trades | Max drawdown | Fees | PnL at 2x fees |
|---|---|---|---|---|
| **+$27.3035** | 2 | 0.81% | $0.81 | +$26.4829 |

Win rate 1.00, 0 rejected orders, guardrails met, L1 regrade reproduced
byte for byte (deterministic). `action_log_sha256`:
`04fdd2a98bce8c080a6f34ff98627a00e85c62517e401a98146b2937eef3851a`.

Robustness (offline simulator with the harness's exact integer fill math,
validated to the cent against the 0200 race's grade-local): positive on all
7 tested 24h windows (this dev window + 6 older ones), **+$91.21 total**,
worst day +$1.75, worst max drawdown 4.54%, traded on 7/7 days.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
