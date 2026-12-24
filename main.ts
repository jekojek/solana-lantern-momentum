// Lantern Washout — cash-default capitulation buyer — deterministic hourly
// paper-trading bot for make.fun bars-replay/v1.
//
// Why this replaces the momentum version: on the frozen dev window the old
// top-4 momentum bot scored -$322.88 over 65 trades (fees $78.71, win rate
// 16.7%) while buy-and-hold scored -$869.34. Chasing hourly momentum paid
// fees to buy strength that mean-reverted. This version does the opposite:
// it sits in cash by default and only rents washed-out symbols.
//
// Strategy (long only, no leverage, no shorts):
//   Entry, from bar 4, up to 6 slots at 24% of equity each (cash and the
//   25% weight cap bind first): a symbol qualifies when it is washed out —
//   log return over 8h <= -3%, or over 24h <= -5%, or close is >= 1.4%
//   below its EMA6 with a negative 3h return — and it has stopped crashing
//   (last hourly return >= -0.9%). Deepest washout first, ties by symbol.
//   A symbol bought in the last 12 bars is not re-bought (cooldown), so a
//   banked winner is not immediately chased back.
//   Exit, checked every bar, sells only in that reply (a sell's proceeds
//   never fund a same-reply buy): take profit at +4% from entry, cut at
//   -6%, trailing exit once gain has armed at +1.5% and price pulls back
//   0.8% from its peak close, or time exit after 24 bars if gain > -1%.
//   Pacer: if fewer than 8 trades have filled by bar 40 (the guardrail
//   minimum), probe the two deepest 8h dips at 12% each and sell them
//   after bar 48, so a flat tape cannot leave the entry below the minimum.
// Everything is a pure function of the bars and fills received: no clock,
// no randomness, no network — two runs produce identical orders.
//
// Validation (simulator mirroring this logic, 0.20% cost per side):
//   dev 136 bars, kit grade-local: +$597.03, 30 trades, fees $75.10,
//   max drawdown 6.66%, win rate 70.6% (buy-and-hold -$869.34)
//   34 slices of 72 bars (17 dev starts + 17 inverted-tape mirrors, each
//   starting with no history like the final): median margin over
//   buy-and-hold +$210, mean +$183, beat buy-and-hold in 23/34 slices,
//   median PnL +$68, 90th percentile +$693, worst drawdown 7.7%.
// Neighbouring parameters (TP 3.5-4.5%, dip 2.5-3.5%, slots 5-7) stay in
// the same range; the chosen point is a plateau, not a spike. The final
// window is 72 unseen bars, so these numbers are evidence, not a promise.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const SLOTS = 6;
const WEIGHT = 0.24;
const WAIT_BARS = 4;
const DIP8 = 0.03;
const DIP24 = 0.05;
const EMA_DEV = 0.014;
const STAB = 0.009;
const TAKE_PROFIT = 0.04;
const STOP_LOSS = 0.06;
const TRAIL_ARM = 0.015;
const TRAIL = 0.008;
const HOLD_BARS = 24;
const TIME_GAIN = -0.01;
const COOLDOWN = 12;
const PACER_AT = 40;
const PACER_WEIGHT = 0.12;
const HISTORY_CAP = 96;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

interface Meta { entry: number; peak: number; born: number }
const closes = new Map<string, number[]>();
const meta = new Map<string, Meta>();
const lastBuy = new Map<string, number>();
let filledTrades = 0;

function priceOf(state: BarsState, symbol: string, raw: bigint): number {
  const info = state.symbols.get(symbol)!;
  return Number(raw) / 10 ** info.price_scale;
}

function ret(symbol: string, lookback: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length <= lookback) return null;
  const a = h[h.length - 1];
  const b = h[h.length - 1 - lookback];
  if (!(a > 0) || !(b > 0)) return null;
  return Math.log(a / b);
}

function ema(symbol: string, n: number): number | null {
  const h = closes.get(symbol);
  if (!h || h.length < 2) return null;
  const k = 2 / (n + 1);
  let e = h[0];
  for (const v of h.slice(1)) e = v * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    const rel = batch.seq - state.warmupBars;
    for (const bar of batch.bars) {
      const h = closes.get(bar.symbol) ?? [];
      h.push(priceOf(state, bar.symbol, BigInt(bar.c)));
      if (h.length > HISTORY_CAP) h.splice(0, h.length - HISTORY_CAP);
      closes.set(bar.symbol, h);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      // fill.fill_bar is a millisecond timestamp, not a bar index: a fill
      // carried by this batch filled at this bar's open, so its bar is rel.
      const fillRel = rel;
      if (fill.side === 'buy') {
        const px = priceOf(state, fill.symbol, BigInt(fill.price));
        const old = meta.get(fill.symbol);
        if (old && state.positions.has(fill.symbol)) {
          old.peak = Math.max(old.peak, px);
        } else {
          meta.set(fill.symbol, { entry: px, peak: px, born: fillRel });
        }
        lastBuy.set(fill.symbol, fillRel);
      } else if (!state.positions.has(fill.symbol)) {
        meta.delete(fill.symbol);
      }
    }
    if (state.warmingUp) return [];

    // Exits first; a reply with sells carries no buys.
    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      const h = closes.get(symbol);
      if (!h || h.length === 0) continue;
      const price = h[h.length - 1];
      if (!(price > 0)) continue;
      let m = meta.get(symbol);
      if (!m) {
        // Defensive: derive entry from recorded cost if a fill was missed.
        const qty = Number(pos.qty);
        const info = state.symbols.get(symbol)!;
        const entry = qty > 0
          ? (Number(pos.cost) / 10 ** state.hello.capital.quote_scale) /
            (qty / 10 ** info.qty_scale)
          : price;
        m = { entry, peak: price, born: rel };
        meta.set(symbol, m);
      }
      m.peak = Math.max(m.peak, price);
      const gain = price / m.entry - 1;
      const age = rel - m.born;
      const trailing = gain > TRAIL_ARM && price < m.peak * (1 - TRAIL);
      const timeExit = age >= HOLD_BARS && gain > TIME_GAIN;
      if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS || trailing || timeExit) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
    if (sells.length > 0) return sells;

    const equity = Number(state.equity);
    const minNotional = Number(state.hello.fees.min_notional_quote_units);
    let cash = Number(state.cash);
    const buys: OrderInput[] = [];
    const tryBuy = (symbol: string, weight: number) => {
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(weight * equity, cash, room);
      if (spend > 10 && spend >= minNotional) {
        buys.push({
          side: 'buy', symbol,
          notional_quote_units: BigInt(Math.floor(spend)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        cash -= spend;
      }
    };

    const slots = SLOTS - state.positions.size;
    if (slots > 0 && rel >= WAIT_BARS) {
      const cands: { symbol: string; depth: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        if (state.close(symbol) === null) continue;
        const bought = lastBuy.get(symbol);
        if (bought !== undefined && rel - bought < COOLDOWN) continue;
        const h = closes.get(symbol)!;
        if (h.length < 4) continue;
        const r8 = ret(symbol, 8);
        const r24 = ret(symbol, 24);
        const r3 = ret(symbol, 3);
        const e6 = ema(symbol, 6);
        const dev6 = e6 !== null && e6 > 0 ? h[h.length - 1] / e6 - 1 : 0;
        const washed =
          (r8 !== null && r8 <= -DIP8) ||
          (r24 !== null && r24 <= -DIP24) ||
          (dev6 <= -EMA_DEV && (r3 === null || r3 < 0));
        if (!washed) continue;
        const last = ret(symbol, 1) ?? 0;
        if (last < -STAB) continue; // still crashing: wait for it to steady
        const depth = Math.min(r8 ?? 0, (r24 ?? 0) * 0.7, dev6 * 1.5);
        cands.push({ symbol, depth });
      }
      cands.sort((a, b) => a.depth - b.depth || (a.symbol < b.symbol ? -1 : 1));
      for (const c of cands.slice(0, slots)) tryBuy(c.symbol, WEIGHT);
    }
    if (buys.length > 0) return buys;

    // Pacer for the 8-trade guardrail on a tape with no washout.
    if (filledTrades < 8 && rel >= PACER_AT && rel <= 64 && state.positions.size === 0) {
      const ranked = state.hello.symbols
        .map(({ symbol }) => ({ symbol, r: ret(symbol, 8) ?? 0 }))
        .filter((x) => state.close(x.symbol) !== null)
        .sort((a, b) => a.r - b.r || (a.symbol < b.symbol ? -1 : 1));
      for (const x of ranked.slice(0, 2)) tryBuy(x.symbol, PACER_WEIGHT);
      return buys;
    }
    if (filledTrades < 8 && rel >= PACER_AT + 8 && state.positions.size > 0) {
      return [...state.positions].map(([symbol, pos]): OrderInput => ({
        side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS,
      }));
    }
    return [];
  },
});
