import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { ledgerEventName } from '../core/fleet/empty-cause.js';
import { isPrecheckSkipRow, ledgerJobId } from '../core/fleet/jobs-ledger-dialect.js';

export interface FleetWaitingRow {
  id: string;
  pool: string;
  repo: string;
  ageSeconds: number | 'unknown';
}
export interface FleetWaitingReaders {
  queue(): Promise<string>;
  jobs(): Promise<string>;
  /** Dispatch-events lines, yielded one at a time: the log is append-only and
   *  never compacted, so the reader streams it instead of holding the whole
   *  file — the same discipline queue stuck's reader applies. */
  events(): AsyncIterable<string>;
}
const USAGE = 'Usage: ashlr fleet waiting [--json]\nRead-only: list READY leader jobs without a launch or precheck skip in the last 3000 metric lines. Age is seconds since the first dispatch event, or unknown.';
// The runs root resolves exactly as the sibling fleet reads do —
// ASHLR_RUNS_DIR first, else ~/.ashlr-runs — so a relocated fleet state is
// the state this report reads, never a stale default-home copy.
const root = () => defaultRunsDir();

/** Absent evidence reads as empty, not unreadable — the same verdict
 *  readLandedCloses and the queue dedupe apply to a missing file: no queue
 *  file means no READY rows, no ledger means no recorded launches to
 *  exclude, no event log means every age stays unknown. A file that exists
 *  but cannot be read is still unreadable evidence and fails the report. */
const isAbsent = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';
const readEvidence = async (path: string): Promise<string> => {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if (isAbsent(err)) return '';
    throw err;
  }
};

/** Stream the ledger with bounded retained memory. */
async function jobsTail(): Promise<string> {
  const lines = createInterface({ input: createReadStream(join(root(), 'metrics/jobs.jsonl')), crlfDelay: Infinity });
  const ring: string[] = [];
  let count = 0;
  try {
    for await (const line of lines) ring[count++ % 3000] = line;
  } catch (err) {
    if (isAbsent(err)) return '';
    throw err;
  } finally {
    lines.close();
  }
  const start = count > 3000 ? count % 3000 : 0;
  return [...ring.slice(start), ...ring.slice(0, start)].join('\n');
}
/** Stream dispatch-events.log line by line; the log is append-only and never
 *  compacted, so the fold keeps memory flat however large it grows — the same
 *  discipline queue stuck's reader applies. A missing file yields no lines;
 *  any other read failure rejects like readFile did. */
async function* eventLines(path: string): AsyncGenerator<string> {
  const lines = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity });
  try {
    for await (const line of lines) yield line;
  } catch (err) {
    if (!isAbsent(err)) throw err;
  } finally {
    lines.close();
  }
}
const readers: FleetWaitingReaders = {
  queue: () => readEvidence(join(root(), 'queue/router-queue.md')),
  jobs: jobsTail,
  events: () => eventLines(join(root(), 'dispatch-events.log')),
};

/** Fold one dispatch-events line into job-id → first-mention stamp: the line's
 *  own leading timestamp, NaN when absent or unparseable, recorded once per id
 *  at its first mention in file order. */
function foldEventLine(line: string, first: Map<string, number>): void {
  const stamp = line.match(/^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/)?.[1];
  const at = stamp === undefined ? NaN : Date.parse(stamp);
  for (const id of line.match(/\bRQ-[A-Za-z0-9_-]+\b/g) ?? []) {
    if (!first.has(id)) first.set(id, at);
  }
}

/** Fold streamed dispatch-events lines into the same first-mention map the
 *  string form builds, so the unbounded log never sits in memory whole. */
async function eventFirstStamps(events: AsyncIterable<string>): Promise<Map<string, number>> {
  const first = new Map<string, number>();
  for await (const line of events) foldEventLine(line, first);
  return first;
}

/** Project only queue metadata; never copy prompts or log bodies into output. */
export function explainFleetWaiting(queue: string, jobs: string, events: string, now = Date.now()): FleetWaitingRow[] {
  const first = new Map<string, number>();
  for (const line of events.split(/\r?\n/)) foldEventLine(line, first);
  return explainFleetWaitingStamps(queue, jobs, first, now);
}

function explainFleetWaitingStamps(queue: string, jobs: string, first: ReadonlyMap<string, number>, now: number): FleetWaitingRow[] {
  const started = new Set<string>();
  const metricLines = jobs.split(/\r?\n/);
  if (metricLines.at(-1) === '') metricLines.pop();
  for (const line of metricLines.slice(-3000)) {
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      // Read the launch across the jobs-ledger dialect (event|type|kind,
      // job|job_id|jobId|id) the way every sibling ledger reader does, so a
      // launch spelled in an alternate dialect still retires the READY row
      // instead of leaving a started job reported as waiting.
      if (ledgerEventName(row) === 'launch' || isPrecheckSkipRow(row)) {
        const id = ledgerJobId(row);
        if (id !== null) started.add(id);
      }
    } catch { /* Partial or malformed ledger rows provide no evidence. */ }
  }
  const waiting = new Map<string, FleetWaitingRow>();
  for (const line of queue.split(/\r?\n/)) {
    const id = line.match(/^- READY (RQ-[A-Za-z0-9_-]+)(?=\s|$)/)?.[1];
    if (!id || started.has(id) || !/(?:^|\s)src=leader(?=\s|[,;)]|$)/.test(line)) continue;
    const field = (key: string) => line.match(new RegExp(`(?:^|[\\s,(])${key}=([A-Za-z0-9_./-]+)(?=\\s|[,;)]|$)`))?.[1];
    const pool = field('pool');
    const repo = field('repo');
    if (!pool || !repo) continue;
    const timestamp = first.get(id);
    const ageSeconds = timestamp !== undefined && Number.isFinite(timestamp) && timestamp <= now
      ? Math.floor((now - timestamp) / 1000) : 'unknown';
    if (!waiting.has(id)) waiting.set(id, { id, pool, repo, ageSeconds });
  }
  return [...waiting.values()];
}

export async function cmdFleetWaiting(args: string[], input: FleetWaitingReaders = readers, now = Date.now()): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(USAGE);
    return 0;
  }
  // --json still answers with the report envelope — read off raw argv since
  // the refusal can fire before a later --json token is consumed — so a
  // --json consumer never parses the stderr usage text for the verdict.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.waiting.v1', readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE);
    return 2;
  }
  try {
    const [queue, jobs, first] = await Promise.all([input.queue(), input.jobs(), eventFirstStamps(input.events())]);
    const rows = explainFleetWaitingStamps(queue, jobs, first, now);
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.waiting.v1', readOnly: true, rows }));
    // An empty report still says so in text mode — every sibling fleet read
    // prints its own "nothing" line (fleet pr-wait's "No PR-OPEN jobs
    // waiting."), and bare silence cannot be told apart from a command that
    // never ran. --json keeps the typed {rows: []} envelope.
    else if (rows.length === 0) console.log('No READY leader jobs waiting.');
    else for (const row of rows) console.log(`${row.id} pool=${row.pool} repo=${row.repo} age=${row.ageSeconds === 'unknown' ? 'unknown' : `${row.ageSeconds}s`}`);
    return 0;
  } catch {
    const error = 'Waiting-job evidence is unreadable.';
    console.log(args.includes('--json') ? JSON.stringify({ schema: 'fleet.waiting.v1', readOnly: true, error }) : error);
    return 2;
  }
}
