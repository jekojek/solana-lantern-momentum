# Lantern Washout — cash-default capitulation buyer, 24% x6, TP4 / trail0.8 / cut6

[![make.fun competition](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/jekojek/solana-lantern-momentum/rank.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/jekojek/solana-lantern-momentum/reward.svg)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A deterministic paper-trading bot for the make.fun competition
[Solana 1H Bar Paper Sprint (Dec 23)](https://make.fun/competitions/u-bryanphan-solana-1h-bar-paper-fa2d5333)
(`bars-replay/v1`, hourly Solana bars, long only, paper money).

## Strategy

Cash by default. From bar 4, up to 6 slots at 24% of equity each rent a
washed-out symbol: 8h log return <= -3%, or 24h <= -5%, or close >= 1.4%
below EMA6 with a negative 3h return — only once it has stopped crashing
(last hour >= -0.9%). Deepest washout first; 12-bar cooldown before a
symbol can be re-bought. Exits are checked every bar and a reply with
sells carries no buys: take profit +4%, cut -6%, trailing exit after a
+1.5% arm on a 0.8% pullback from the peak close, or time exit after
24 bars if gain > -1%. A pacer probes the two deepest dips at 12% after
bar 40 if fewer than 8 trades have filled, so a flat tape cannot leave
the entry under the trade minimum. No clock, no randomness, no network:
two runs produce identical orders.

This replaces a top-4 momentum version that scored -$322.88 on the dev
window over 65 trades (fees $78.71): chasing hourly strength paid fees
to buy moves that mean-reverted.

## Validation

- Method: simulator mirroring `main.ts` (orders fill next bar open,
  sell proceeds cannot fund a same-reply buy, 0.20% cost per side),
  then the kit's own `grade-local` on the frozen dev window.
- Baseline: buy-and-hold, same window and costs.
- Dev 136 bars (kit `grade-local`, two identical runs): **+$597.03**,
  30 trades, fees $75.10, max drawdown 6.66%, win rate 70.6%,
  vs buy-and-hold **-$869.34**.
- 72-bar slices, each starting with no history like the final
  (17 dev starts + 17 inverted-tape mirrors): median margin over
  buy-and-hold **+$210**, mean +$183, beat buy-and-hold in **23/34**,
  median PnL +$68, 90th percentile +$693, worst drawdown 7.7%.
- Alternatives tested and dropped: momentum top-4 (dev -$323),
  trend sleeve on top of washout (median margin fell), EMA-rebound
  exit (dev -$410), tighter EMA-deviation entry at 1.0% (dev -$328).
- Limitation: the final is 72 unseen bars. Dev and slice numbers are
  evidence for a plateau of neighbouring parameters (TP 3.5-4.5%,
  dip 2.5-3.5%, slots 5-7 all similar), not a promise of any rank.
  A straight bull tape can leave this bot behind buy-and-hold; that
  is the price of sitting in cash until a washout appears.

## Run

The grader runs `node main.ts` (Node 22+) and speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored
shim in `vendor/makefun-bars.ts`.

## License

MIT — see [LICENSE](LICENSE).
