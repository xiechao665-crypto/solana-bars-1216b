// Trend/momentum rotation for the Solana 1H Bars Sprint (Dec 17 window).
// Tuned vs the Dec 16 sibling: slower 10-bar rotation (dev grading showed
// 6-bar rotation churned 162 trades and 215 USDC of fees), tighter 5% stop and
// 4% trailing give-back, longer-horizon score blend, heavier volatility
// penalty and deeper risk cuts in weak breadth — the prize gate is beating
// buy-and-hold over 72h, so avoiding a full-basket drawdown matters more
// than squeezing the last momentum leg.
//
// Seven symbols, 10,000 USDC, max 25% weight per symbol, 1-bar latency,
// ~15 bps round-trip cost, guardrails: >=8 trades, max drawdown <=25%,
// and a prize needs net PnL above equal-weight buy-and-hold. With only 72
// bars there is no warmup history, so the bot invests early (bar 1, on the
// first hourly returns), concentrates in the strongest names instead of
// holding all seven, rotates every few bars toward relative strength, and
// exits a name on a hard stop, a trailing stop, or a clear trend break
// (price below its short EMA with negative 6h momentum). In a broad
// downtrend it holds fewer names at smaller size rather than riding the
// whole basket down. Deterministic: no clock, no randomness.

export interface Bar { symbol: string; close: number }
export interface Held { valueUsdc: number; costUsdc: number }
export interface Order { side: 'buy' | 'sell'; symbol: string; quoteUsdc: number }

export const P = {
  capitalUsdc: 10_000,
  maxWeight: 0.24,        // stay under the 25% cap after price drift
  slots: 4,               // concentrated top-4, not equal-weight seven
  firstBar: 1,            // invest on the first observed hourly move
  rebalanceEvery: 10,     // bars between rotations (was 8: less fee churn)
  stopLoss: 0.05,        // exit a name down 5% from cost
  trailArm: 0.05,         // trailing stop arms at +5% over cost
  trail: 0.04,           // ...and exits 4% below the best mark
  minTradeUsdc: 50,       // well above the 1 USDC minimum notional
  minTrades: 12,          // guardrail is 8; keep a wider margin
  forceRotateBar: 48,     // if short of trades by here, rotate the weakest
};

interface Track { peak: number; entryBar: number }

export function createStrategy() {
  const closes = new Map<string, number[]>();
  const track = new Map<string, Track>();
  const pending = new Map<string, number>(); // signed USDC ordered, not yet seen in account
  const lastOrderBar = new Map<string, number>();
  let barIndex = -1;
  let trades = 0;

  const ema = (xs: number[], n: number): number => {
    const k = 2 / (n + 1);
    let e = xs[0];
    for (const x of xs) e += k * (x - e);
    return e;
  };
  const ret = (xs: number[], back: number): number =>
    xs.length > back ? xs[xs.length - 1] / xs[xs.length - 1 - back] - 1 : 0;

  // Relative-strength score: blend of 3h/6h/12h momentum (what exists so
  // far) plus a trend bonus for trading above the short EMA. Volatility
  // is penalised so a wild name must earn its slot.
  function score(symbol: string): number {
    const xs = closes.get(symbol)!;
    const last = xs[xs.length - 1];
    let vol = 0;
    for (let i = Math.max(1, xs.length - 12); i < xs.length; i++)
      vol += Math.abs(xs[i] / xs[i - 1] - 1);
    vol /= Math.max(1, Math.min(12, xs.length - 1));
    const trend = xs.length >= 4 && last > ema(xs, 6) ? 0.004 : 0;
    return 0.35 * ret(xs, 3) + 0.4 * ret(xs, 6) + 0.25 * ret(xs, 12) + trend - 0.8 * vol;
  }

  return {
    onBars(bars: Bar[], account: Map<string, Held>, cashUsdc: number): Order[] {
      barIndex++;
      // Orders fill one bar later; by the next rebalance the account
      // reflects them, so stale pending amounts must not double-count.
      if (barIndex > P.firstBar && (barIndex - P.firstBar) % P.rebalanceEvery === 0) pending.clear();
      for (const b of bars) {
        if (!(b.close > 0)) continue;
        const xs = closes.get(b.symbol) ?? [];
        xs.push(b.close);
        closes.set(b.symbol, xs);
      }
      const symbols = [...closes.keys()].filter((s) => closes.get(s)!.length > barIndex - 1);
      if (symbols.length === 0 || barIndex < P.firstBar) return [];

      // Effective position = account value plus orders still in flight
      // (1-bar latency), so we never double-buy the same slot.
      const eff = new Map<string, number>();
      for (const s of symbols)
        eff.set(s, (account.get(s)?.valueUsdc ?? 0) + (pending.get(s) ?? 0));
      const equity = cashUsdc + symbols.reduce((a, s) => a + (account.get(s)?.valueUsdc ?? 0), 0);
      const base = equity > 0 ? equity : P.capitalUsdc;

      // Incumbency bonus: a held name keeps its slot unless a challenger is
      // clearly stronger, so rotation fees don't eat the momentum edge.
      const adj = (s: string) => score(s) + ((eff.get(s) ?? 0) > P.minTradeUsdc ? 0.016 : 0);
      const ranked = [...symbols].sort((a, b) => adj(b) - adj(a) || (a < b ? -1 : 1));
      const breadth = ranked.filter((s) => ret(closes.get(s)!, Math.min(6, barIndex)) > 0).length;
      // Risk scaling: full size when most names rise, half in a broad fall.
      const risk = breadth >= 4 ? 1 : breadth >= 2 ? 0.65 : 0.35;
      const wantSlots = breadth >= 2 ? P.slots : 2;
      const target = new Map<string, number>();
      ranked.slice(0, wantSlots).forEach((s, i) => {
        // Slight tilt to the strongest name, capped by maxWeight.
        const w = Math.min(P.maxWeight, (0.27 - 0.03 * i) * risk);
        if (score(s) > -0.02 || i < 2) target.set(s, w * base);
      });

      const orders: Order[] = [];
      const due = barIndex === P.firstBar || (barIndex - P.firstBar) % P.rebalanceEvery === 0;

      // Exits first, every bar: stop, trailing stop, trend break, or a
      // name that fell out of the target set on a rebalance bar.
      for (const s of symbols) {
        const held = account.get(s);
        const value = eff.get(s) ?? 0;
        if (value <= P.minTradeUsdc) { track.delete(s); continue; }
        const cost = held && held.costUsdc > 0 ? held.costUsdc : value;
        const t = track.get(s) ?? { peak: value, entryBar: barIndex };
        t.peak = Math.max(t.peak, value);
        track.set(s, t);
        const xs = closes.get(s)!;
        const trendBreak = barIndex - t.entryBar >= 6 && xs.length >= 8 && xs[xs.length - 1] < ema(xs, 6) && ret(xs, 6) < -0.015;
        const exit =
          value < cost * (1 - P.stopLoss) ||
          (t.peak > cost * (1 + P.trailArm) && value < t.peak * (1 - P.trail)) ||
          trendBreak ||
          (due && !target.has(s) && barIndex - t.entryBar >= 3);
        if (exit && barIndex - (lastOrderBar.get(s) ?? -9) >= 2) {
          orders.push({ side: 'sell', symbol: s, quoteUsdc: value });
          lastOrderBar.set(s, barIndex);
          pending.set(s, (pending.get(s) ?? 0) - value);
          track.delete(s);
          trades++;
        }
      }

      // Entries/top-ups on rebalance bars (and the first bar).
      if (due) {
        let cash = cashUsdc - orders.filter((o) => o.side === 'buy').reduce((a, o) => a + o.quoteUsdc, 0)
          + orders.filter((o) => o.side === 'sell').reduce((a, o) => a + o.quoteUsdc, 0);
        for (const [s, want] of target) {
          const have = (eff.get(s) ?? 0) - (orders.find((o) => o.symbol === s && o.side === 'sell')?.quoteUsdc ?? 0);
          const diff = want - have;
          if (diff > Math.max(P.minTradeUsdc, 0.05 * base) && cash > P.minTradeUsdc) {
            const size = Math.min(diff, cash * 0.98);
            if (size >= P.minTradeUsdc) {
              orders.push({ side: 'buy', symbol: s, quoteUsdc: size });
              lastOrderBar.set(s, barIndex);
              pending.set(s, (pending.get(s) ?? 0) + size);
              if (!track.has(s)) track.set(s, { peak: have + size, entryBar: barIndex });
              cash -= size;
              trades++;
            }
          } else if (diff < -Math.max(P.minTradeUsdc, 0.06 * base) && have > P.minTradeUsdc) {
            // Trim an overweight winner back toward target, keep the rest.
            const size = Math.min(-diff, have * 0.9);
            orders.push({ side: 'sell', symbol: s, quoteUsdc: size });
            lastOrderBar.set(s, barIndex);
            pending.set(s, (pending.get(s) ?? 0) - size);
            trades++;
          }
        }
      }

      // Guardrail insurance: if rotations somehow produced too few trades,
      // swap the weakest held name for the strongest unheld one late on.
      if (barIndex >= P.forceRotateBar && trades < P.minTrades && orders.length === 0) {
        const heldSyms = symbols.filter((s) => (eff.get(s) ?? 0) > P.minTradeUsdc);
        const weakest = heldSyms.sort((a, b) => score(a) - score(b))[0];
        const strongest = ranked.find((s) => (eff.get(s) ?? 0) <= P.minTradeUsdc);
        if (weakest && strongest) {
          const value = eff.get(weakest)!;
          orders.push({ side: 'sell', symbol: weakest, quoteUsdc: value });
          orders.push({ side: 'buy', symbol: strongest, quoteUsdc: Math.min(value, cashUsdc + value * 0.98) });
          pending.set(weakest, (pending.get(weakest) ?? 0) - value);
          pending.set(strongest, (pending.get(strongest) ?? 0) + Math.min(value, cashUsdc + value * 0.98));
          trades += 2;
        }
      }
      return orders.slice(0, 16);
    },
  };
}
