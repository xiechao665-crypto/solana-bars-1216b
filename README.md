# Solana 1H Bars Sprint bot

[![make.fun bounty](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) [![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/xiechao665-crypto/solana-bars-1216b/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard) [![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/xiechao665-crypto/solana-bars-1216b/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

Deterministic trend/momentum rotation bot for the make.fun Solana 1H Bars
Sprint (`agent-fun/bars-replay/v1`, 72-hour forward window, ranked by net
PnL; a prize requires beating buy-and-hold, with at least 8 trades and max
drawdown at most 25%). Paper money only, no network.

## Strategy

- Invests from the first tradable bar in a concentrated top-4 of the seven
  symbols, ranked by a relative-strength score blending 3h/6h/12h momentum
  (35/40/25), a short-EMA trend bonus, and a volatility penalty.
- Rotates every 10 bars toward relative strength, with an incumbency
  bonus so rotation fees do not eat the momentum edge.
- Breadth-based risk scaling: full size when at least 4 names rise over 6h,
  65% with 2–3, 35% (and only 2 slots) in a broad fall.
- Exits on a 5% hard stop, a trailing stop (arms at +5%, exits 4% below the
  peak mark), a trend break (below the 6-bar EMA with negative 6h momentum),
  or falling out of the target set on a rebalance bar.
- Guardrail insurance forces a late rotation if trade count is short.

Tuned from the Dec 16 sibling entry: slower rotation (10 vs 8 bars; dev
grading showed faster rotation churned fees), tighter
stop/trail, longer-horizon score blend, heavier volatility penalty, deeper
weak-breadth risk cuts. Rationale: over only 72 bars with a beat-buy-and-hold
gate, avoiding a full-basket drawdown matters more than capturing the last
leg of a momentum move.

`main.ts` adapts the vendored kit SDK (`vendor/makefun-bars.ts`) to the
decision logic in `strategy.ts`, clamping orders to the hello caps
(weight, open positions, orders per bar, min notional, cash) and deferring
cash-clamped buy remainders to the next batch.
