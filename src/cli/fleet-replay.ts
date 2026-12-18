import { join } from 'node:path';

import {
  appendJobClockRecords, deriveJobClocks, MAX_LEDGER_READ_BYTES, mergeJobClockRecords, readJobClockRecords,
  replayText, summarizeJobClocks, type JobClockRecord,
} from '../core/fleet/job-clocks.js';
import { readTail, runsRoot } from '../core/metrics/loop-collect.js';

const USAGE = `Usage: phm fleet replay [--jobs <jobs.jsonl>] [--clocks <job-clocks.jsonl>] [--limit <n>] [--record] [--json]
Six clocks per fleet job: queue_wait, lane_start, first_token, tool_dispatch, verify, merge,
plus pr_to_merged and end_to_end (publish to installed, when an install receipt exists).
Prints jobs, p50, p95 and max per stage and names the slowest stage (JSON schema fleet.replay.v1).
Reads metrics/jobs.jsonl and metrics/job-clocks.jsonl under ~/.ashlr-runs or an absolute $ASHLR_RUNS_DIR.
--limit keeps the most recent n jobs. --record appends derived jobs not yet in job-clocks.jsonl.
Missing or reversed boundaries stay unmeasured; nothing is guessed. Runs no model and no Git.`;

export async function cmdFleetReplay(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  const metrics = join(runsRoot(), 'metrics');
  let jobsPath = join(metrics, 'jobs.jsonl');
  let clocksPath = join(metrics, 'job-clocks.jsonl');
  let json = false, record = false, limit: number | null = null;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg)) { console.error(USAGE); return 2; }
    seen.add(arg);
    const value = args[i + 1];
    if (arg === '--json') json = true;
    else if (arg === '--record') record = true;
    else if ((arg === '--jobs' || arg === '--clocks') && value && !value.startsWith('--')) {
      if (arg === '--jobs') jobsPath = value; else clocksPath = value;
      i++;
    } else if (arg === '--limit' && value && /^[1-9]\d{0,5}$/.test(value)) { limit = Number(value); i++; }
    else { console.error(USAGE); return 2; }
  }

  const ledger = await readTail(jobsPath, MAX_LEDGER_READ_BYTES);
  const recordedRead = await readJobClockRecords(clocksPath);
  if (ledger === null && recordedRead === null) {
    console.log(json ? JSON.stringify({ ...summarizeJobClocks([]), known: false }) : 'Fleet replay: unknown (jobs ledger unreadable).');
    console.error('error: unable to read jobs ledger');
    return 1;
  }
  const derived = ledger ? deriveJobClocks(ledger.text) : [];
  const recorded = recordedRead?.records ?? [];
  let written = 0;
  if (record) {
    const known = new Set(recorded.map(r => r.job));
    const fresh: JobClockRecord[] = derived.filter(r => !known.has(r.job));
    try { written = await appendJobClockRecords(clocksPath, fresh); } catch {
      console.error('error: unable to write job clocks');
      return 1;
    }
  }
  let records = mergeJobClockRecords(recorded, derived);
  if (limit !== null) records = records.slice(-limit);
  const summary = summarizeJobClocks(records);
  if (json) {
    console.log(JSON.stringify({
      ...summary, known: true, ledger_truncated: ledger?.truncated ?? false,
      clocks_skipped: recordedRead?.skipped ?? 0, recorded: record ? written : null,
    }));
  } else {
    console.log(replayText(summary));
    if (record) console.log('Recorded ' + written + ' new job' + (written === 1 ? '' : 's') + ' to ' + clocksPath + '.');
  }
  return 0;
}
