/** Read-only: warns when a job's batch keeps finishing empty. Never changes dispatch or merge authority. */
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { ledgerEventName, ledgerPhase, ledgerRows } from '../core/fleet/empty-cause.js';

const usage = 'Usage: ashlr fleet task-check <job-id> [--json]';
const THRESHOLD = 3;
const MAX_BYTES = 32 * 1024 * 1024;

export type TaskCheckReader = () => Promise<string | null>;

export interface TaskCheckReport {
  schema: 'fleet.task-check.v1';
  job: string;
  batch: string;
  /** false when the metrics file could not be read; likely_empty is then false and means nothing. */
  known: boolean;
  likely_empty: boolean;
  skipped_empty: number;
  precheck_skip: number;
  window_hours: 24;
}

/** The job id with its trailing number removed: RQ-PHX-FOO03 -> RQ-PHX-FOO. */
export const taskBatch = (job: string): string => job.replace(/\d+$/, '') || job;

/** The skip marker one jobs-ledger row carries, in the ledger's full dialect:
 * the skip name under event|type|kind, or the same token in a phase field
 * (phase|state|outcome|status|result|conclusion). skipped_empty wins over
 * precheck_skip, the precedence the batch counts always applied. */
export function skipKindOf(row: Record<string, unknown>): 'skipped_empty' | 'precheck_skip' | null {
  const event = ledgerEventName(row);
  const phase = ledgerPhase(row);
  if (event === 'skipped_empty' || phase === 'SKIPPED_EMPTY') return 'skipped_empty';
  if (event === 'precheck_skip' || phase === 'PRECHECK_SKIP') return 'precheck_skip';
  return null;
}

/** Default reader: null when the file is missing, unreadable, not a file or too large. */
export const readTaskCheckJobs: TaskCheckReader = async () => {
  const path = join(defaultRunsDir(), 'metrics', 'jobs.jsonl');
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    return await readFile(path, 'utf8');
  } catch { return null; }
};

export async function taskCheck(job: string, read: TaskCheckReader, now = Date.now()): Promise<TaskCheckReport> {
  const batch = taskBatch(job);
  const base = { schema: 'fleet.task-check.v1', job, batch, window_hours: 24 } as const;
  let text: string | null;
  try { text = await read(); } catch { text = null; }
  if (text === null) return { ...base, known: false, likely_empty: false, skipped_empty: 0, precheck_skip: 0 };
  let skipped = 0;
  let precheck = 0;
  const { rows } = ledgerRows(text, now, 24);
  for (const { row, id } of rows) {
    if (taskBatch(id) !== batch) continue;
    const kind = skipKindOf(row);
    if (kind === 'skipped_empty') skipped++;
    else if (kind === 'precheck_skip') precheck++;
  }
  return { ...base, known: true, likely_empty: skipped + precheck >= THRESHOLD, skipped_empty: skipped, precheck_skip: precheck };
}

export async function cmdFleetTaskCheck(args: string[], read: TaskCheckReader = readTaskCheckJobs, now = Date.now()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\nSays whether the job's batch (job id minus its trailing number) had ${THRESHOLD} or more skipped_empty or precheck_skip rows in the last 24 hours, so it likely has nothing to do. Reads ~/.ashlr-runs/metrics/jobs.jsonl; an unreadable file reports known:false.`);
    return 0;
  }
  const json = args.includes('--json');
  const rest = args.filter(arg => arg !== '--json');
  if (rest.length !== 1 || args.length - rest.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(rest[0]!)) {
    console.error(`error: invalid fleet task-check arguments\n${usage}`);
    return 2;
  }
  const report = await taskCheck(rest[0]!, read, now);
  console.log(json ? JSON.stringify(report) : !report.known
    ? `${report.job}: unknown (metrics unreadable)`
    : `${report.job}: ${report.likely_empty ? 'likely empty' : 'ok'} (batch ${report.batch}: ${report.skipped_empty} skipped_empty, ${report.precheck_skip} precheck_skip in 24h)`);
  return 0;
}
