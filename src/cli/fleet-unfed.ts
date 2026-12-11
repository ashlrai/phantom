import { join } from 'node:path';
import { renderUnfed, unfedExitCode, FLEET_UNFED_SCHEMA, type UnfedReport } from '../core/fleet/unfed-capacity.js';
import { UNFED_MAX_WINDOW_HOURS, readUnfedReport } from '../core/fleet/unfed-read.js';
import { runsRoot } from '../core/metrics/loop-collect.js';

const USAGE = `Usage: phm fleet unfed [--window <hours>] [--json]
Per-resource utilization of the shared work queue, unfed capacity: lanes with free slots while ready rows wait under another lane's hint, with reason codes and a feedable count (the waiting rows each unfed lane does not reject and the dispatcher's disk reuse-only gate does not hold — queue/run/*.diskguard marks report as disk_guarded, never feedable), the same per-row verdict for each lane's own hinted rows (hintedBlocked — why hinted work itself did not run there), and lane-override accounting over the window — once over market decisions and once over recorded claim launches. When the dispatcher does not publish its own verdict, codes are recomputed from queue/slots.json, models.json, queue/budget-overrides.json, queue/adaptive.json, queue/router-queue.md and HOLD under ~/.ashlr-runs (override with ASHLR_RUNS_DIR). Also folds the last <hours> (default 24, max 168) of unfed ticks and route decisions from metrics/work-market.jsonl — overrides, per-lane rejections and decision outcomes — and claim launches from the tail of metrics/jobs.jsonl.
Also compares running jobs and unfilled slots with the advisory targets from phm resources plan. The report carries status.json's last_tick as statusAsOf and flags statusFresh false when the tick is older than two minutes, in the future, or missing — a stale snapshot is reported as the last published state, never as live. Read-only: no writes or provider calls.
Exit 1 when fresh status shows an unfed lane, 0 when it shows none, and 2 when the current verdict is unknown.`;

/** Read-only: never changes holds, hints or launches work. */
export async function cmdFleetUnfed(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(USAGE);
    return 0;
  }
  let json = false;
  let windowHours: number | undefined;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule fleet supply's work mode follows. The report
  // envelope is the one the status-read failure already emits.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: FLEET_UNFED_SCHEMA, readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) { json = true; continue; }
    // --window=<hours> spells the same flag as --window <hours> — the form the
    // node, org, nodes and pool parsers already take.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== '--window' || windowHours !== undefined) return usageFail();
    const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
    if (raw === undefined || !/^\d+(\.\d+)?$/.test(raw)) return usageFail();
    if (eq === -1) i++;
    windowHours = Number(raw);
    if (windowHours <= 0 || windowHours > UNFED_MAX_WINDOW_HOURS) return usageFail();
  }
  let report: UnfedReport;
  try {
    report = await readUnfedReport({ runsDir: runsRoot(), windowHours });
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const statusPath = join(runsRoot(), 'queue', 'status.json');
    let message: string;
    if (code === 'unfed-status-missing') {
      message = `No dispatcher status at ${statusPath}: this machine has no fleet publishing queue/status.json. `
        + 'phm fleet unfed reads the local dispatcher\'s live state — run it on a node running the fleet, or set ASHLR_RUNS_DIR to a runs root that has one.';
    } else if (code === 'unfed-status-unreadable' || code === 'unfed-status-invalid') {
      const detail = code === 'unfed-status-unreadable'
        ? `${statusPath} exists but cannot be read`
        : `${statusPath} is not a valid dispatchd status document`;
      message = `Cannot read lane status: ${detail}. Expected lanes with running and target.`;
    } else {
      message = 'Cannot read lane status. Expected lanes with running and target in queue/status.json.';
    }
    console.log(json ? JSON.stringify({ schema: FLEET_UNFED_SCHEMA, readOnly: true, error: message }) : message);
    return 2;
  }
  if (json) console.log(JSON.stringify(report));
  else for (const line of renderUnfed(report)) console.log(line);
  return unfedExitCode(report);
}
