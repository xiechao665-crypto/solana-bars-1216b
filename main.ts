// Solana 1H Bars Sprint entry (agent-fun/bars-replay/v1), Dec 17 window.
//
// The wire protocol is spoken by the vendored SDK (vendor/makefun-bars.ts,
// byte-identical to the kit's sdk/makefun-bars.ts): runBars reads hello /
// batch / done lines on stdin, keeps BarsState current, and writes exactly
// one reply per batch echoing its seq. This file is only the adapter
// between BarsState and the tested decision logic in strategy.ts, which
// thinks in plain USDC numbers:
//
//   in : batch bars -> { symbol, close } at each symbol's price_scale;
//        state.positions -> { valueUsdc, costUsdc } via state.value();
//        state.cash (bigint quote units) -> cashUsdc.
//   out: strategy buys  -> BuyInput  { notional_quote_units } (fee included)
//        strategy sells -> SellInput { qty } in the symbol's qty_scale
//        units, converted from the USDC amount the strategy asked for.
//
// Caps from hello are enforced here, on top of the strategy's own sizing,
// so an order the harness would refuse is clamped or dropped instead:
// max_orders_per_bar (exits come first, so they survive the cut),
// max_open_positions (a same-reply sell does not free its slot: it fills
// next bar), max_weight_bps via state.weightRoom() with a 1% margin for
// the fill price moving, fees.min_notional_quote_units, and cash: a
// sell's proceeds never fund a buy of the same reply, so total buys are
// clamped to state.cash even when the strategy sized a rotation assuming
// the sale had already settled; the clamped remainder of a buy (cash, or
// weight room / an open slot the same-reply sale has not freed yet) is
// deferred to the next batch, when the sale has settled, instead of
// leaving the bot under-invested until the next rebalance (deferred at
// most twice, then dropped, in case the funding sale was rejected).
// max_slippage_bps is set from the pool
// impact the SDK estimates (state.impactBps) plus headroom for the next
// open moving, instead of a fixed guess that thin pools would reject.
//
// Warm-up batches (state.warmingUp) would have every order rejected, so
// the strategy is not called on them at all (its pending/trade bookkeeping
// must not record phantom fills); only the last warm-up closes are kept
// and fed as the strategy's bar 0, so it still invests on the first
// tradable batch using that first hourly move. Without a warm-up the
// first batch is bar 0 and it invests on batch 1, as designed.
//
// Deterministic: no clock, no environment, no randomness; iteration is in
// hello/batch order throughout. Paper money only, no network.
import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';
import { createStrategy, type Bar, type Held } from './strategy.ts';

const strategy = createStrategy();
let started = false;
let prevCloses: Bar[] = [];
// Buy remainders clamped by cash (or the per-bar order cap), to emit on
// the next batch once same-reply sell proceeds have settled.
let deferred: { symbol: string; units: bigint; age: number }[] = [];

// Headroom over the estimated pool impact before max_slippage_bps rejects
// the fill at the next open; exits get more, since a rejected exit leaves
// the position riding whatever the strategy wanted out of.
const BUY_SLIPPAGE_HEADROOM_BPS = 300n;
const SELL_SLIPPAGE_HEADROOM_BPS = 500n;

function slippageBps(state: BarsState, symbol: string, notionalUnits: bigint, headroom: bigint): number {
  const impact = state.impactBps(symbol, notionalUnits) ?? 0n;
  const bps = headroom + impact;
  return Number(bps > 10_000n ? 10_000n : bps);
}

await runBars({
  onBatch(state, batch) {
    const { caps, fees } = state.hello;
    const unit = 10 ** state.hello.capital.quote_scale;
    const toUsdc = (units: bigint): number => Number(units) / unit;

    // This batch's closes in USDC, one per symbol, in batch order. A
    // symbol with no bar this batch is simply absent (its stale close is
    // not re-fed, which would flatten its momentum).
    const bySymbol = new Map<string, Bar>();
    for (const b of batch.bars) {
      const meta = state.symbols.get(b.symbol);
      if (!meta) continue;
      const close = Number(BigInt(b.c)) / 10 ** meta.price_scale;
      if (close > 0) bySymbol.set(b.symbol, { symbol: b.symbol, close });
    }
    const bars = [...bySymbol.values()];

    if (state.warmingUp) {
      prevCloses = bars;
      return [];
    }

    const held = new Map<string, Held>();
    for (const { symbol } of state.hello.symbols) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const valueUsdc = toUsdc(state.value(symbol, pos.qty));
      if (valueUsdc > 0) held.set(symbol, { valueUsdc, costUsdc: toUsdc(pos.cost) });
    }
    const cashUsdc = toUsdc(state.cash);

    if (!started) {
      started = true;
      // Seed bar 0 with the last warm-up closes (none without a warm-up),
      // so the first tradable batch is the strategy's investing bar 1.
      if (prevCloses.length > 0) strategy.onBars(prevCloses, new Map(), cashUsdc);
    }
    const wanted = strategy.onBars(bars, held, cashUsdc);

    const minNotional = BigInt(fees.min_notional_quote_units);
    const openCount = [...state.positions.values()].filter((p) => p.qty > 0n).length;
    const newOpens = new Set<string>();
    const boughtUnits = new Map<string, bigint>();
    const soldQty = new Map<string, bigint>();
    let cashLeft = state.cash;
    const orders: OrderInput[] = [];
    const nextDeferred: typeof deferred = [];
    const defer = (symbol: string, units: bigint, age: number): void => {
      if (units >= minNotional && age < 2) nextDeferred.push({ symbol, units, age: age + 1 });
    };

    // Emit a buy clamped by weight room and cash; any shortfall is
    // deferred to the next batch (see header) and re-clamped there, so
    // caps are never violated by the retry. Weight-room and open-slot
    // shortfalls are usually temporary in exactly the same way as cash:
    // rebuying a symbol sold in this same reply has almost no weight
    // room until that sale fills next bar. The age limit drops a buy
    // whose shortfall does not clear.
    const emitBuy = (symbol: string, wantUnits: bigint, age: number): void => {
      if (!state.symbols.has(symbol)) return;
      if (state.close(symbol) === null) { defer(symbol, wantUnits, age); return; }
      if (!held.has(symbol) && !newOpens.has(symbol)
        && openCount + newOpens.size >= caps.max_open_positions) { defer(symbol, wantUnits, age); return; }
      const room = state.weightRoom(symbol) - (boughtUnits.get(symbol) ?? 0n);
      const roomCap = room - room / 100n;
      const sized = wantUnits < roomCap ? wantUnits : roomCap;
      if (orders.length >= caps.max_orders_per_bar) { defer(symbol, wantUnits, age); return; }
      const amount = sized < cashLeft ? sized : cashLeft;
      if (amount < minNotional || amount <= 0n) { defer(symbol, wantUnits, age); return; }
      orders.push({
        side: 'buy', symbol, notional_quote_units: amount,
        max_slippage_bps: slippageBps(state, symbol, amount, BUY_SLIPPAGE_HEADROOM_BPS),
      });
      cashLeft -= amount;
      boughtUnits.set(symbol, (boughtUnits.get(symbol) ?? 0n) + amount);
      if (!held.has(symbol)) newOpens.add(symbol);
      if (amount < wantUnits) defer(symbol, wantUnits - amount, age);
    };

    // Deferred remainders first: they are the older decision, and the
    // strategy's pending bookkeeping already counts them as bought.
    for (const d of deferred) emitBuy(d.symbol, d.units, d.age);

    for (const o of wanted) {
      if (!state.symbols.has(o.symbol) || state.close(o.symbol) === null) continue;
      const wantUnits = BigInt(Math.max(0, Math.floor(o.quoteUsdc * unit)));

      if (o.side === 'buy') {
        emitBuy(o.symbol, wantUnits, 0);
      } else {
        if (orders.length >= caps.max_orders_per_bar) continue;
        const pos = state.positions.get(o.symbol);
        if (!pos || pos.qty <= 0n) continue;
        const remaining = pos.qty - (soldQty.get(o.symbol) ?? 0n);
        if (remaining <= 0n) continue;
        const valueUnits = state.value(o.symbol, pos.qty);
        if (valueUnits <= 0n) continue;
        // Full exit (or more than the account shows, e.g. sized off a
        // pending buy) sells the whole remaining quantity, leaving no
        // dust; a partial trim sells the same fraction of the quantity.
        let qty = wantUnits >= (valueUnits * 99n) / 100n
          ? remaining
          : (remaining * wantUnits) / valueUnits;
        if (qty > remaining) qty = remaining;
        if (qty <= 0n) continue;
        let estUnits = state.value(o.symbol, qty);
        if (estUnits < minNotional) {
          if (state.value(o.symbol, remaining) < minNotional) continue;
          qty = remaining;
          estUnits = state.value(o.symbol, qty);
        }
        orders.push({
          side: 'sell', symbol: o.symbol, qty,
          max_slippage_bps: slippageBps(state, o.symbol, estUnits, SELL_SLIPPAGE_HEADROOM_BPS),
        });
        soldQty.set(o.symbol, (soldQty.get(o.symbol) ?? 0n) + qty);
      }
    }
    deferred = nextDeferred;
    return orders;
  },
});
