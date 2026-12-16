// Momentum-rotation strategy for the agent-fun/bars-replay/v1 hourly hello/batch/orders flow.
// Every 10 bars it ranks the universe, holds the strongest few names, and lets
// stop-loss / trailing rules cut losers between rotations. Deterministic, paper only.
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 10; // bars between full re-ranks
const FORCE_ROTATE = 48; // bars: no position may sit untouched longer than this
const MIN_TRADES = 12; // guardrail is 8; aim above it
const HOLD_COUNT = 4; // 4 names x ~23% respects the 25% max-weight cap
const PER_NAME = 0.23; // target weight per held symbol, fraction of equity
const STOP_LOSS = 0.05;
const TRAIL_ARM = 0.05; // trailing exit arms once a position is up this much
const TRAIL_GIVEBACK = 0.04; // then exits after giving back this much from peak value
const INCUMBENCY = 0.016; // score bonus for names already held (anti-churn)
const VOL_PENALTY = 0.8;
const SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

interface Held {
  sinceBar: number;
  peakRatio: number; // best value/cost seen since entry
}

const closes = new Map<string, number[]>();
const held = new Map<string, Held>();
const targets = new Map<string, number>(); // symbol -> target weight after last rotation
let filledTrades = 0;
let lastRotationBar = -ROTATE_EVERY;
let peakEquity = 0; // for drawdown-aware exposure scaling

function logReturn(series: number[], lookback: number): number {
  const n = series.length;
  if (n <= lookback) return 0;
  const a = series[n - 1 - lookback]!;
  const b = series[n - 1]!;
  return a > 0 && b > 0 ? Math.log(b / a) : 0;
}

function upBreadth(series: number[], lookback: number): number {
  const n = series.length;
  const span = Math.min(lookback, n - 1);
  if (span <= 0) return 0.5;
  let ups = 0;
  for (let i = n - span; i < n; i++) if (series[i]! > series[i - 1]!) ups++;
  return ups / span;
}

function realisedVol(series: number[], lookback: number): number {
  const n = series.length;
  const span = Math.min(lookback, n - 1);
  if (span < 3) return 0.01;
  const rets: number[] = [];
  for (let i = n - span; i < n; i++) {
    const a = series[i - 1]!;
    const b = series[i]!;
    if (a > 0 && b > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const variance = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance) * Math.sqrt(span); // scale hourly vol to the lookback horizon
}

// Score blends momentum (35), up-bar breadth (40) and a volatility penalty (25).
function scoreSymbol(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  if (series.length < 8) return -Infinity;
  const momentum = 0.5 * logReturn(series, 6) + 0.3 * logReturn(series, 12) + 0.2 * logReturn(series, 24);
  const breadth = upBreadth(series, 12) - 0.5;
  const vol = realisedVol(series, 24);
  let score = 0.35 * momentum + 0.4 * 0.15 * breadth - 0.25 * VOL_PENALTY * vol;
  if (held.has(symbol)) score += INCUMBENCY;
  return score;
}

// Weak market breadth scales total exposure down instead of forcing full investment.
function exposureScale(symbols: string[]): number {
  let positive = 0;
  let counted = 0;
  for (const symbol of symbols) {
    const series = closes.get(symbol) ?? [];
    if (series.length < 13) continue;
    counted++;
    if (logReturn(series, 12) > 0) positive++;
  }
  if (counted === 0) return 0.65;
  const breadth = positive / counted;
  if (breadth < 0.35) return 0.35;
  if (breadth < 0.5) return 0.65;
  return 1;
}

function sellAll(symbol: string, qty: bigint): OrderInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS };
}

export function decideOrders(state: BarsState, batch: Batch): OrderInput[] {
  for (const bar of batch.bars) {
    const series = closes.get(bar.symbol) ?? [];
    series.push(Number(BigInt(bar.c)));
    if (series.length > 96) series.splice(0, series.length - 96);
    closes.set(bar.symbol, series);
  }
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
  if (state.warmingUp) return [];

  const bar = state.seq - state.warmupBars;
  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const orders: OrderInput[] = [];
  const exiting = new Set<string>();

  // Sync bookkeeping with reality: new positions get an entry stamp, gone ones drop out.
  for (const symbol of [...held.keys()]) if (!state.positions.has(symbol)) held.delete(symbol);
  for (const symbol of state.positions.keys()) {
    if (!held.has(symbol)) held.set(symbol, { sinceBar: bar, peakRatio: 1 });
  }

  // Risk exits run every bar, not only on rotation bars.
  for (const [symbol, position] of state.positions) {
    const info = held.get(symbol)!;
    const value = Number(state.value(symbol, position.qty));
    const cost = Number(position.cost);
    if (cost <= 0) continue;
    const ratio = value / cost;
    if (ratio > info.peakRatio) info.peakRatio = ratio;
    const stopped = ratio <= 1 - STOP_LOSS;
    const trailed = info.peakRatio >= 1 + TRAIL_ARM && ratio <= info.peakRatio * (1 - TRAIL_GIVEBACK);
    const stale = bar - info.sinceBar >= FORCE_ROTATE;
    if (stopped || trailed || stale) {
      orders.push(sellAll(symbol, position.qty));
      exiting.add(symbol);
      targets.delete(symbol);
    }
  }

  const symbols = [...state.symbols.keys()];
  const rotationDue = bar - lastRotationBar >= ROTATE_EVERY;
  const needTrades = bar >= 55 && filledTrades + orders.length < MIN_TRADES;
  if (rotationDue || needTrades) {
    lastRotationBar = bar;
    const ranked = symbols
      .map((symbol) => ({ symbol, score: scoreSymbol(symbol) }))
      .filter((row) => Number.isFinite(row.score))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const ddScale = drawdown > 0.08 ? 0.35 : drawdown > 0.04 ? 0.65 : 1;
    const scale = exposureScale(symbols) * ddScale;
    const chosen = ranked.filter((row) => row.score > 0.004).slice(0, HOLD_COUNT);
    // Late in the window, guarantee the trade-count guardrail with the best available names.
    if (needTrades && chosen.length < HOLD_COUNT) {
      for (const row of ranked) {
        if (chosen.length >= HOLD_COUNT) break;
        if (!chosen.some((c) => c.symbol === row.symbol)) chosen.push(row);
      }
    }
    targets.clear();
    for (const row of chosen) targets.set(row.symbol, PER_NAME * scale);
    // Sell held names that fell out of the chosen set (unless already exiting).
    for (const [symbol, position] of state.positions) {
      if (!targets.has(symbol) && !exiting.has(symbol)) {
        orders.push(sellAll(symbol, position.qty));
        exiting.add(symbol);
      }
    }
  }

  // Top up toward target weights with whatever cash is free. Sell proceeds from
  // this same reply cannot fund buys, so underweights are revisited next bar.
  let cash = state.cash;
  const maxOrders = state.hello.caps.max_orders_per_bar;
  for (const [symbol, weight] of targets) {
    if (orders.length >= maxOrders) break;
    if (exiting.has(symbol)) continue;
    const position = state.positions.get(symbol);
    const current = position ? Number(state.value(symbol, position.qty)) : 0;
    const deficit = weight * equity - current;
    if (deficit < 0.03 * equity) continue; // ignore small drift: fees punish churn
    let spend = BigInt(Math.floor(deficit));
    if (spend > cash) spend = cash;
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    // Shrink the order if modelled pool impact would eat the edge.
    const impact = state.impactBps(symbol, spend);
    if (impact !== null && impact > 150n) spend = (spend * 150n) / impact;
    if (spend < MIN_NOTIONAL) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
    cash -= spend;
  }
  return orders.slice(0, maxOrders);
}
