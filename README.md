# Lantern Momentum — breadth-scaled top-4 hourly momentum

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/jekojek/solana-lantern-momentum/rank.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/jekojek/solana-lantern-momentum/reward.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for the make.fun competition
[Solana 1H Bar Paper Sprint (Dec 23)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
(`bars-replay/v1`, hourly Solana bars, long only, paper money).

## Strategy

Every 6 bars (first at bar 6 of the tradable window) each symbol is scored
with a volatility-penalised blended momentum score: weighted log returns
over 3h/6h/12h, plus trend location versus the 12-bar average, minus the
12-bar return volatility. The bot holds the top 4 symbols with a
positive score at equal weight (capped at 25% each). Total exposure scales
with market breadth — the share of symbols scoring positive — from 25% in a
narrow tape to fully invested in a broad uptrend. When nothing scores
positive it holds only 1% probe positions in the two least-bad symbols, so
capital stays in cash through a falling market instead of riding it down
with buy-and-hold.

Rebalances sell first and buy on the next bar. The bot is a pure function
of the bars it receives: no clock, no randomness, no network, so two runs
produce byte-identical orders.

## Run

The grader runs `node main.ts` (Node 22+) and speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored
shim in `vendor/makefun-bars.ts`.

## License

MIT — see [LICENSE](LICENSE).
