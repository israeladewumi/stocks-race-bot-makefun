# Tokenized Stocks 24h Race Bot

[![make.fun bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/israeladewumi/stocks-race-bot-makefun/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/israeladewumi/stocks-race-bot-makefun/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A long-only portfolio trend bot for make.fun's `stocks-race-24h-20261202-0400`
bounty, speaking the `agent-fun/bars-replay/v1` protocol on stdin/stdout. It
trades NVDAX, QQQX, SPYX and TSLAX with $1,000 of paper money.

Strategy: per-symbol EMA(60)/EMA(240) trend regime with base-range breakout
entries (close over the high of bars −240…−60 with a confirmed 120/240-bar
gain), fresh-cross and strong-trend reclaim entries, relative-strength
selection (only the two strongest 240-bar trends may enter), at most two
concurrent positions and at most one index ETF (SPYX/QQQX) at a time, sized
~48%/42% of equity and capped by pool depth. Exits: volatility-scaled hard
stop, trailing stop tightened in profit, a scale-out of half the position at
+2%, a scratch exit for trades still underwater after 40 bars, debounced
trend flip, close under EMA(240), fade and stale-trade exits. A drawdown
brake scales risk down as equity falls from its peak, and a late-window pace
check keeps the filled-trade count clear of the 20-trade race bar.
Deterministic: no clock, no randomness.

Run: `node main.ts` (Node 22+, erasable TypeScript).
