# Tokenized Stocks 24h Race Bot

A long-only portfolio trend bot for make.fun's `stocks-race-24h-20261202-0400`
bounty, speaking the `agent-fun/bars-replay/v1` protocol on stdin/stdout. It
trades NVDAX, QQQX, SPYX and TSLAX with $1,000 of paper money.

Strategy: per-symbol EMA(60)/EMA(240) trend regime with volatility-scaled
entry triggers (fresh cross, pullback reclaim, momentum thrust, 60-bar
breakout) and volatility-scaled stops (hard stop, trailing stop, trend flip,
fade and stale-trade exits). The portfolio holds at most two positions,
strongest trend first, at most one index ETF (SPYX/QQQX) at a time, sized
~48%/42% of equity and capped by pool depth. A drawdown brake scales risk
down as equity falls from its peak, and a late-window pace check keeps the
filled-trade count clear of the 20-trade race bar. Deterministic: no clock,
no randomness.

Run: `node main.ts` (Node 22+, erasable TypeScript).
