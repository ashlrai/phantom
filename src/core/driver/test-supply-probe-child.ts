/** Daemon `test-supply-probe` phase child: one supply-gate dry run, then a
 * bounded JSON result on stdout. The daemon spawns this file by path
 * instead of importing it, so the multi-second synchronous checkout
 * inventory never blocks the tick loop and the driver scan stays out of
 * the daemon's import closure (same pattern as ready-bridge-child.ts).
 * runTestSupplyProbeReport never throws — a catastrophic failure still
 * prints an 'error' result the parent can journal. */
import { runTestSupplyProbeReport } from './test-supply-probe.js';

const result = await runTestSupplyProbeReport();
process.stdout.write(`${JSON.stringify(result)}\n`);
