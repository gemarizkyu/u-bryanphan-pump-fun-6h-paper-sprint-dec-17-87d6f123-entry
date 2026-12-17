// Entrypoint for the pump.fun 6h paper sprint entry.
// The vendored shim owns the replay wire; the strategy decides the orders.
import { runBot } from './vendor/makefun-bot.ts';
import { MomentumScalper } from './strategy.ts';

// One scalper instance for the whole replay: all state is per-run and
// derived only from harness batches, so two executions agree byte for byte.
const scalper = new MomentumScalper();

await runBot({
  onBatch(state, batch) {
    return scalper.onBatch(state, batch);
  },
});
