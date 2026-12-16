// Entrypoint: speaks agent-fun/bars-replay/v1 via the vendored shim.
// The hello message names the universe and caps; each batch of hourly bars
// gets one reply of orders decided by the rotation strategy in strategy.ts.
import { runBars } from './vendor/makefun-bars.ts';
import { decideOrders } from './strategy.ts';

await runBars({
  onHello(state) {
    console.error(`bars bot ready: ${state.symbols.size} symbols, warmup ${state.warmupBars} bars`);
  },
  onBatch(state, batch) {
    return decideOrders(state, batch);
  },
  onDone(state) {
    console.error(`bars bot done at seq ${state.seq}, equity ${state.equity} quote units`);
  },
});
