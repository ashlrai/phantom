/** Offline accounting only; never changes dispatch or merge authority. */
import { join } from 'node:path';
import { runsRoot } from '../core/metrics/loop-collect.js';
import { jobClassShare } from '../core/fleet/job-class-share.js';
import { jobsLedgerTail, jobsTailNote, readJobsTail, type JobsLedgerRead } from '../core/fleet/report-ledger.js';

/** Retained tail bound for the job-class-share ledger read. */
const JOB_CLASS_SHARE_JOBS_TAIL_BYTES = 32 * 1024 * 1024;

const usage = 'Usage: ashlr fleet job-class-share [--root <dir>] [--hours <1..168>] [--json]';

/** An absent metrics file is an empty report; other read failures still propagate.
 * `truncated` is true exactly when older ledger bytes were not read, so callers
 * disclose the cut instead of passing partial counts off as whole history. */
export async function readJobClassShareJobs(root: string): Promise<{ text: string; truncated: boolean }> {
  const read = await readJobsTail(join(root, 'metrics', 'jobs.jsonl'), JOB_CLASS_SHARE_JOBS_TAIL_BYTES);
  if (read.missing) return { text: '', truncated: false };
  if (read.text === null) throw new Error('Unavailable metrics');
  return { text: read.text, truncated: read.truncated };
}

const percent = (value: number | null): string => value === null ? '-' : value.toFixed(1);

export async function cmdFleetJobClassShare(args: string[], readJobs: (root: string) => Promise<JobsLedgerRead> = readJobClassShareJobs, now = Date.now()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nShare of each lane's finished-job tokens by class in the trailing window: author (auto-authored filler), drain and real. Reads <root>/metrics/jobs.jsonl (default the runs root: ASHLR_RUNS_DIR, else ~/.ashlr-runs); a missing file reports empty totals. Only the newest ${JOB_CLASS_SHARE_JOBS_TAIL_BYTES / (1024 * 1024)} MiB is read and ledgerTruncated reports when older rows were cut.`);
    return 0;
  }
  let root = runsRoot();
  let hours = 6;
  let json = false;
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg) || !['--json', '--hours', '--root'].includes(arg)) {
      console.error(`error: invalid fleet job-class-share arguments\n${usage}`);
      return 2;
    }
    seen.add(arg);
    if (arg === '--json') json = true;
    else if (arg === '--hours') {
      const value = args[++i];
      if (!value || !/^\d+(?:\.\d+)?$/.test(value)) { console.error(`error: --hours needs a number\n${usage}`); return 2; }
      hours = Number(value);
      if (!Number.isFinite(hours) || hours < 1 || hours > 168) { console.error(`error: --hours must be within 1..168\n${usage}`); return 2; }
    } else {
      const value = args[++i];
      if (!value || value.startsWith('-')) { console.error(`error: --root needs a directory\n${usage}`); return 2; }
      root = value;
    }
  }
  let report;
  let truncated = false;
  try {
    const ledger = jobsLedgerTail(await readJobs(root));
    truncated = ledger.truncated;
    report = jobClassShare(ledger.text, hours, now);
  } catch {
    // --json consumers parse stdout: the failure is a schema document, the
    // same shape fleet bet-trace and fleet admission emit, never the thrown
    // error's text.
    if (json) console.log(JSON.stringify({ schema: 'fleet.job-class-share.v1', readOnly: true, error: 'metrics unavailable' }));
    else console.error('fleet job-class-share: metrics unavailable');
    return 1;
  }
  if (json) {
    console.log(JSON.stringify({ ...report, ledgerTruncated: truncated }));
    return 0;
  }
  const note = jobsTailNote(truncated, JOB_CLASS_SHARE_JOBS_TAIL_BYTES);
  console.log([...(note === null ? [] : [note]),
    'lane jobs tokens author_pct drain_pct real_pct',
    ...report.rows.map(row => `${row.lane} ${row.jobs} ${row.tokens} ${percent(row.author_pct)} ${percent(row.drain_pct)} ${percent(row.real_pct)}`),
    `Malformed rows: ${report.malformed}`,
  ].join('\n'));
  return 0;
}
