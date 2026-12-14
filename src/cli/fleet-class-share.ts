/** Offline accounting only; never changes dispatch or merge authority. */
import { join } from 'node:path';
import { runsRoot } from '../core/metrics/loop-collect.js';
import { laneClassShare } from '../core/fleet/lane-class-share.js';
import { jobsLedgerTail, jobsTailNote, readJobsTail, type JobsLedgerRead } from '../core/fleet/report-ledger.js';

/** Retained tail bound for the class-share ledger read. */
export const CLASS_SHARE_JOBS_TAIL_BYTES = 32 * 1024 * 1024;

const usage = `ashlr fleet class-share [--hours N] [--json]
Read-only event totals in the trailing window. Missing finishes contribute zero known tokens; PRs dedupe by URL.
Reads only the newest ${CLASS_SHARE_JOBS_TAIL_BYTES / (1024 * 1024)} MiB of metrics/jobs.jsonl and reports ledgerTruncated when older rows were cut.`;

/** Newest CLASS_SHARE_JOBS_TAIL_BYTES of metrics/jobs.jsonl under the runs
 * root (ASHLR_RUNS_DIR, else ~/.ashlr-runs — the same resolution fleet unfed
 * and the other fleet reads apply); any read failure throws. `truncated` is
 * true exactly when older ledger bytes were not read, so callers disclose the
 * cut instead of passing partial counts off as whole history. */
export async function readClassShareJobs(): Promise<{ text: string; truncated: boolean }> {
  const read = await readJobsTail(join(runsRoot(), 'metrics', 'jobs.jsonl'), CLASS_SHARE_JOBS_TAIL_BYTES);
  if (read.text === null) throw new Error('Unavailable metrics');
  return { text: read.text, truncated: read.truncated };
}

export async function cmdFleetClassShare(args: string[], readJobs: () => Promise<JobsLedgerRead> = readClassShareJobs, now = Date.now()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(usage);
    return 0;
  }
  let hours = 3;
  let json = false;
  let hasHours = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json' && !json) { json = true; continue; }
    // --hours=<N> spells the same flag as --hours <N> — the form the node, org
    // and fleet unfed parsers already take.
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (name !== '--hours' || hasHours) return 2;
    const raw = eq === -1 ? args[i + 1] : arg.slice(eq + 1);
    if (!/^\d+(?:\.\d+)?$/.test(raw ?? '')) return 2;
    if (eq === -1) i++;
    hours = Number(raw); hasHours = true;
    if (!Number.isFinite(hours) || hours <= 0) return 2;
  }
  try {
    const ledger = jobsLedgerTail(await readJobs());
    const report = laneClassShare(ledger.text, hours, now);
    if (json) {
      console.log(JSON.stringify({ ...report, ledgerTruncated: ledger.truncated }));
      return 0;
    }
    const note = jobsTailNote(ledger.truncated, CLASS_SHARE_JOBS_TAIL_BYTES);
    console.log([...(note === null ? [] : [note]), 'lane class launches tokens_total prs_opened prs_merged',
      ...report.rows.map(r => `${r.lane} ${r.class} ${r.launches} ${r.tokens_total} ${r.prs_opened} ${r.prs_merged}`),
      `Malformed rows: ${report.malformed}`].join('\n'));
    return 0;
  } catch {
    // --json consumers parse stdout: the failure is a schema document, the
    // same shape fleet bet-trace and fleet admission emit, never the thrown
    // error's text.
    if (json) console.log(JSON.stringify({ schema: 'fleet.class-share.v1', readOnly: true, error: 'metrics unavailable' }));
    else console.error('fleet class-share: metrics unavailable');
    return 1;
  }
}
