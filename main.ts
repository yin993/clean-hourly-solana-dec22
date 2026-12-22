// Rubber Band: buy stretched-down closes, sell the snap back to mean.
//
// On hourly bars these tokens overshoot: a close more than 1.5 standard
// deviations under its 12-bar mean, while still above 85% of the
// 24-bar mean (a stretch, not a collapse), tends to snap back. The bot
// buys that stretch with an eighth of equity and sells when price
// returns to the 12-bar mean or gains 2.5%, whichever comes first; a
// 15% stop admits the snap is not coming. Long only, one position per
// symbol, so a falling knife can only cost one stake at a time.
//
// Deterministic: only delivered bars decide anything. No clock, no
// environment, no randomness; two runs produce identical action logs.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MEAN_BARS = 12;
const LONG_BARS = 24;
const STRETCH_SIGMA = 1.5;
const MAX_SLIPPAGE_BPS = 100;
const STAKE_DIVISOR = 8;

const history = new Map<string, number[]>();

function record(symbol: string, bar: Bar): number[] {
  let closes = history.get(symbol);
  if (closes === undefined) history.set(symbol, (closes = []));
  closes.push(Number(bar.c));
  if (closes.length > 48) closes.shift();
  return closes;
}

function stats(closes: readonly number[], span: number): { mean: number; sigma: number } | null {
  if (closes.length < span) return null;
  const window = closes.slice(closes.length - span);
  const mean = window.reduce((a, x) => a + x, 0) / span;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / span;
  return { mean, sigma: Math.sqrt(variance) };
}

await runBars({
  onBatch(state, batch) {
    const closesBySymbol = new Map<string, number[]>();
    for (const bar of batch.bars) closesBySymbol.set(bar.symbol, record(bar.symbol, bar));

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol);
      if (closes === undefined) continue;
      const now = closes[closes.length - 1];
      const short = stats(closes, MEAN_BARS);
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        const cost = held.cost;
        const backToMean = short !== null && now >= short.mean;
        if (backToMean || value * 1000n >= cost * 1025n || value * 100n <= cost * 85n) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (short !== null && short.sigma > 0) {
        const long = stats(closes, LONG_BARS);
        const stretched = now < short.mean - STRETCH_SIGMA * short.sigma;
        const notCollapsed = long === null || now > long.mean * 0.85;
        const bar = batch.bars.find((b) => b.symbol === symbol)!;
        if (stretched && notCollapsed && bar.v !== '0') entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(STAKE_DIVISOR);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
