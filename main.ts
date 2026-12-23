// Lantern Momentum — breadth-scaled top-4 hourly momentum — deterministic hourly paper-trading bot for make.fun bars-replay/v1.
//
// Strategy (long only, no leverage, no shorts):
//   Score every symbol each rebalance (every 6 bars, first at bar 6 of the
//   tradable window) with a blended, volatility-penalised momentum score:
//     score = weighted mean of log returns over 3h/6h/12h (weights 1/2/2,
//             each scaled by 1/sqrt(lookback))
//           + 0.5 * log(close / SMA12)          (trend location)
//           - 1.0 * stdev of the last 12 hourly log returns  (vol penalty)
//   Hold the top 4 symbols whose score is positive, equal weight,
//   capped at the harness max weight (25%). Total exposure scales with
//   market breadth (share of symbols with a positive score):
//   exposure = 0.25 + 0.75 * breadth, so a broad uptrend is fully invested
//   while a narrow or falling tape keeps most capital in cash — cash is how
//   this bot beats buy-and-hold when the universe falls.
//   If no symbol scores positive, it holds only 1% probe positions in the
//   two least-bad symbols, so it stays engaged (and keeps trading) without
//   risking real drawdown in a downtrend.
//   It waits for 6 bars of history before its first position, so every
//   entry is chosen on observed momentum, never blind.
//   Rebalancing sells first and buys on the next bar (a sell's proceeds never
//   fund a same-reply buy). Adjustments smaller than 0.2% of equity are
//   skipped as dust. Everything is a pure function of the bars received:
//   no clock, no randomness, no network — two runs produce identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const TOP_K = 4;
const SEED_EXPOSURE = 0; // fraction of equity seeded on the first tradable bar
const WAIT_BARS = 6;
const REBALANCE_EVERY = 6;
const PROBE_WEIGHT = 0.01;
const DUST_FRACTION = 0.002;
const MAX_SLIPPAGE_BPS = 300;
const HISTORY_CAP = 96; // bars kept per symbol; scoring reads at most 13

const closes = new Map<string, number[]>();
const opens = new Map<string, number[]>();
let pendingTarget: Map<string, number> | null = null;
let seeded = false;

function priceOf(state: BarsState, symbol: string, raw: bigint): number {
  const info = state.symbols.get(symbol)!;
  return Number(raw) / 10 ** info.price_scale;
}

function score(symbol: string): number | null {
  const c = closes.get(symbol)!;
  const n = c.length;
  if (n < 4 || !(c[n - 1] > 0)) return null;
  let acc = 0;
  let tot = 0;
  for (const [lb, w] of [[3, 1], [6, 2], [12, 2]] as const) {
    if (n > lb && c[n - 1 - lb] > 0) {
      acc += (w * Math.log(c[n - 1] / c[n - 1 - lb])) / Math.sqrt(lb);
      tot += w;
    }
  }
  if (tot === 0) return null;
  let s = acc / tot;
  if (n >= 13) {
    const sma = c.slice(n - 12).reduce((a, b) => a + b, 0) / 12;
    if (sma > 0) s += 0.5 * Math.log(c[n - 1] / sma);
    const rets: number[] = [];
    for (let i = n - 12; i < n; i++) {
      if (c[i] > 0 && c[i - 1] > 0) rets.push(Math.log(c[i] / c[i - 1]));
    }
    if (rets.length >= 6) {
      const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
      const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
      s -= 1.0 * sd;
    }
  }
  return Number.isFinite(s) ? s : null;
}

function targetWeights(state: BarsState): Map<string, number> {
  const scored: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(symbol);
    if (s !== null && state.close(symbol) !== null) scored.push({ symbol, s });
  }
  // Highest score first; exact ties break by symbol name so the order is
  // deterministic even if the universe order ever changes.
  scored.sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  const chosen = scored.slice(0, TOP_K).filter((x) => x.s > 0);
  const out = new Map<string, number>();
  if (chosen.length === 0) {
    for (const x of scored.slice(0, 2)) out.set(x.symbol, PROBE_WEIGHT);
    return out;
  }
  const breadth = scored.filter((x) => x.s > 0).length / Math.max(1, scored.length);
  const exposure = 0.25 + 0.75 * breadth;
  const cap = state.hello.caps.max_weight_bps / 10_000;
  const w = Math.min(cap, exposure / chosen.length);
  for (const x of chosen) out.set(x.symbol, w);
  return out;
}

function ordersToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const dust = equity * DUST_FRACTION;
  const sells: OrderInput[] = [];
  for (const [symbol, pos] of state.positions) {
    const held = Number(state.value(symbol, pos.qty));
    const want = (target.get(symbol) ?? 0) * equity;
    if (held - want > dust) {
      // Sell the excess fraction of the position (all of it when want is 0).
      const frac = want <= 0 ? 1 : Math.min(1, (held - want) / held);
      const qty = frac >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (sells.length > 0) {
    pendingTarget = target; // buys next bar, funded by the proceeds
    return sells;
  }
  return buysToward(state, target);
}

function buysToward(state: BarsState, target: Map<string, number>): OrderInput[] {
  const equity = Number(state.equity);
  const dust = equity * DUST_FRACTION;
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  let cash = Number(state.cash);
  const buys: OrderInput[] = [];
  for (const [symbol, w] of target) {
    const pos = state.positions.get(symbol);
    const held = pos ? Number(state.value(symbol, pos.qty)) : 0;
    const want = w * equity;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(want - held, cash, room);
    if (spend > dust && spend >= minNotional) {
      const amount = BigInt(Math.floor(spend));
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= spend;
    }
  }
  return buys;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const c = closes.get(bar.symbol) ?? [];
      c.push(priceOf(state, bar.symbol, BigInt(bar.c)));
      if (c.length > HISTORY_CAP) c.splice(0, c.length - HISTORY_CAP);
      closes.set(bar.symbol, c);
      const o = opens.get(bar.symbol) ?? [];
      o.push(priceOf(state, bar.symbol, BigInt(bar.o)));
      if (o.length > HISTORY_CAP) o.splice(0, o.length - HISTORY_CAP);
      opens.set(bar.symbol, o);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      return buysToward(state, target);
    }

    if (!seeded && SEED_EXPOSURE > 0) {
      seeded = true;
      // Seed on the first tradable bar: rank by that bar's open->close move.
      const ranked = state.hello.symbols
        .map(({ symbol }) => {
          const c = closes.get(symbol);
          const o = opens.get(symbol);
          const move = c && o && c.length > 0 && o[o.length - 1] > 0 ? Math.log(c[c.length - 1] / o[o.length - 1]) : null;
          return { symbol, move };
        })
        .filter((x) => x.move !== null && state.close(x.symbol) !== null)
        .sort((a, b) => (b.move as number) - (a.move as number) || (a.symbol < b.symbol ? -1 : 1));
      const chosen = ranked.slice(0, TOP_K);
      if (chosen.length === 0) return [];
      const cap = state.hello.caps.max_weight_bps / 10_000;
      const w = Math.min(cap, SEED_EXPOSURE / chosen.length);
      return buysToward(state, new Map(chosen.map((x) => [x.symbol, w])));
    }
    seeded = true;

    if (rel < WAIT_BARS || (rel - WAIT_BARS) % REBALANCE_EVERY !== 0) return [];
    return ordersToward(state, targetWeights(state));
  },
});
