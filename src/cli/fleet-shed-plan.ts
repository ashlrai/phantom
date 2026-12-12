import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { planFleetShed } from '../core/fleet/shed-plan.js';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';

const usage = 'Usage: phm fleet shed-plan [--json]';
const COMMAND = 'phm fleet shed-plan';
export async function cmdFleetShedPlan(args: string[], reader: (path: string) => Promise<string> = path => readFile(path, 'utf8')): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  // --json still answers with the report envelope — read off raw argv since
  // the refusal can fire before a later --json token is consumed — so a
  // --json consumer never parses the stderr usage text for the verdict.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.shed-plan.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage); return 2;
  }
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  // Same classified read the other queue/status.json reports serve: the whole
  // plan is this one file, so a failure names the probed path and the fix.
  const result = await readQueueStatusReport(statusPath, reader, status => planFleetShed(status));
  if (!result.ok) {
    const error = queueStatusFailureMessage(COMMAND, statusPath, result.failure);
    console.log(args.includes('--json') ? JSON.stringify({ schema: 'fleet.shed-plan.v1', readOnly: true, error }) : error);
    return 2;
  }
  const plan = result.report;
  if (args.includes('--json')) console.log(JSON.stringify(plan));
  else console.log(`Memory pressure: ${plan.pressure} (free: ${plan.memFreePct === null ? 'unknown' : `${plan.memFreePct}%`}; swap: ${plan.swapGb === null ? 'unknown' : `${plan.swapGb} GiB`}).\n${plan.nextAction}\n${plan.gaps.join('\n')}`);
  return 0;
}
