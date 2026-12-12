/** Daemon `test-supply-probe` phase child: one supply-gate pass, then a
 * bounded JSON result on stdout. The daemon spawns this file by path
 * instead of importing it, so the multi-second synchronous checkout
 * inventory never blocks the tick loop and the driver scan stays out of
 * the daemon's import closure (same pattern as ready-bridge-child.ts).
 * runTestSupplyProbeReport never throws — a catastrophic failure still
 * prints an 'error' result the parent can journal.
 *
 * ASHLR_TEST_SUPPLY_APPLY=1 arms the apply half: the parent sets it only
 * while foundry.testSupplyApply is true, so the same pass that dry-runs
 * the plan persists its minted lines under the queue lock. Unset (the
 * default) the pass stays a pure read-only measurement. */
import { runTestSupplyProbeReport } from './test-supply-probe.js';

const result = await runTestSupplyProbeReport(
  process.env['ASHLR_TEST_SUPPLY_APPLY'] === '1' ? { apply: true } : {},
);
process.stdout.write(`${JSON.stringify(result)}\n`);
