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
const COLLAPSE_FLOOR = 0.85;
const MAX_SLIPPAGE_BPS = 100;
const STAKE_DIVISOR = 8;
const HISTORY_LIMIT = 48;

// Exit thresholds as exact integer ratios of position cost, so the
// +2.5% target and -15% stop never depend on floating-point rounding.
const TARGET_NUM = 1025n;
const TARGET_DEN = 1000n;
const STOP_NUM = 85n;
const STOP_DEN = 100n;

interface Stats {
  mean: number;
  sigma: number;
}

type ExitReason = 'back-to-mean' | 'target' | 'stop' | 'hold';

const history = new Map<string, number[]>();

function record(symbol: string, bar: Bar): number[] {
  let closes = history.get(symbol);
  if (closes === undefined) {
    closes = [];
    history.set(symbol, closes);
  }
  closes.push(Number(bar.c));
  if (closes.length > HISTORY_LIMIT) closes.shift();
  return closes;
}

function stats(closes: readonly number[], span: number): Stats | null {
  if (closes.length < span) return null;
  const window = closes.slice(closes.length - span);
  const mean = window.reduce((a, x) => a + x, 0) / span;
  const variance = window.reduce((a, x) => a + (x - mean) * (x - mean), 0) / span;
  return { mean, sigma: Math.sqrt(variance) };
}

// A buyable stretch: far enough below the short mean to expect a snap
// back, but not so far below the long mean that the move is a
// collapse rather than an overshoot. With no long window yet, only
// the stretch test applies.
function isStretched(now: number, short: Stats | null, long: Stats | null): boolean {
  if (short === null || short.sigma <= 0) return false;
  const stretched = now < short.mean - STRETCH_SIGMA * short.sigma;
  const notCollapsed = long === null || now > long.mean * COLLAPSE_FLOOR;
  return stretched && notCollapsed;
}

// Why an open position should close now. Mean reversion is the
// strategy's thesis, so returning to the mean exits first; the
// target and stop bound the trade when the mean itself moves.
function exitReason(
  now: number,
  short: Stats | null,
  value: bigint,
  cost: bigint,
): ExitReason {
  if (short !== null && now >= short.mean) return 'back-to-mean';
  if (value * TARGET_DEN >= cost * TARGET_NUM) return 'target';
  if (value * STOP_DEN <= cost * STOP_NUM) return 'stop';
  return 'hold';
}

function sellOrder(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// Size one buy: the smaller of the fixed stake and the weight cap,
// further clipped to cash on hand. Zero means nothing tradable is
// left, which the caller treats as "stop opening positions".
function buySlice(stake: bigint, byWeight: bigint, cash: bigint): bigint {
  const capped = stake < byWeight ? stake : byWeight;
  return cash < capped ? cash : capped;
}

function buyOrder(symbol: string, slice: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const closesBySymbol = new Map<string, number[]>();
    const barBySymbol = new Map<string, Bar>();
    for (const bar of batch.bars) {
      closesBySymbol.set(bar.symbol, record(bar.symbol, bar));
      barBySymbol.set(bar.symbol, bar);
    }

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
        const reason = exitReason(now, short, state.value(symbol, held.qty), held.cost);
        if (reason !== 'hold') sells.push(sellOrder(symbol, held.qty));
      } else if (isStretched(now, short, stats(closes, LONG_BARS))) {
        const bar = barBySymbol.get(symbol);
        if (bar !== undefined && bar.v !== '0') entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(STAKE_DIVISOR);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const slice = buySlice(stake, byWeight, cash);
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push(buyOrder(symbol, slice));
      cash -= slice;
      room--;
    }
    return orders;
  },
});
