/**
 * `ashlr fleet lane-merges` — read-only per-lane launch/PR/merge rollup over a
 * host metrics ledger (<root>/metrics/jobs.jsonl; default ~/.ashlr-runs).
 *
 * Launch and outcome rows join by job id: an outcome or publish row that omits
 * its lane takes the lane its job launched under. Per lane the command prints
 * launches, unique PR urls and merges inside the trailing window (24 h by
 * default). Lane limits come only from the queue's slots.json `target` — an
 * absent or unreadable source reads as `unknown`, never a guess.
 *
 * Rows fold through the fleet's jobs-ledger dialect — the same field sets
 * lane-yield, visit-sync, agent-activity, throughput and the router outcome
 * fold accept: lane aliases lane|pool|arm (account kept as a trailing
 * fallback), phase spellings state|outcome|status|phase|result|conclusion
 * beside the transition words dispatchd writes, terminal stamps mergedAt|
 * landedAt|closedAt and html_url links. RQ-BATCH-* session ids and the
 * node-pool producer schemas are machinery, never lane work — every sibling
 * reader skips them, so this fold does too.
 *
 * Never writes, never routes, never touches merge or dispatch authority.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { jobsLedgerTail, jobsTailNote, readJobsTail, type JobsLedgerRead } from '../core/fleet/report-ledger.js';
import { isNodePoolLedgerRow } from '../core/fleet/jobs-ledger-dialect.js';
import { parseLedgerTs } from '../core/metrics/loop.js';

const usage = 'Usage: ashlr fleet lane-merges [--root <dir>] [--hours <1..168>] [--json]';
const MAX_JOBS_BYTES = 32 * 1024 * 1024;
const MAX_SLOTS_BYTES = 64 * 1024;
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/;
const LANE_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
const LAUNCH_WORDS = new Set(['launch', 'launched', 'start', 'started', 'dispatch', 'dispatched', 'claim', 'claimed', 'running']);
const MERGE_WORDS = new Set(['land', 'landed', 'merge', 'merged', 'pr-merge', 'pr-merged', 'auto-merge', 'automerge', 'auto-merged']);
const EVENT_KEYS = ['event', 'type', 'transition', 'action', 'verb', 'kind'] as const;
const PHASE_KEYS = ['outcome', 'to', 'status', 'state', 'next', 'newStatus', 'phase', 'result', 'conclusion'] as const;
const EVENT_TS_KEYS = ['ts', 'at', 'time', 'timestamp', 'recordedAt', 'updatedAt', 'completedAt', 'landedAt', 'mergedAt', 'closedAt'] as const;
const MERGE_TS_KEYS = ['mergedAt', 'landedAt', 'closedAt', 'completedAt', 'ts', 'at', 'time', 'timestamp', 'recordedAt', 'updatedAt'] as const;
/** RQ-BATCH-* ids are batch-session infrastructure, not jobs: dispatchd runs related ready lines as one session whose own launch/finish rows carry session-aggregate evidence no lane job owns. Every sibling ledger reader skips the prefix. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';

type Row = Record<string, unknown>;
const record = (value: unknown): Row | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
const pickString = (row: Row, names: readonly string[]): string | null => {
  for (const name of names) {
    const value = row[name];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
};
const bounded = (value: string | null, re: RegExp): string | null =>
  value !== null && re.test(value) ? value : null;
const jobOf = (row: Row): string | null => bounded(pickString(row, ['job', 'job_id', 'jobId', 'id']), JOB_ID);
const laneOf = (row: Row): string | null => bounded(pickString(row, ['lane', 'pool', 'arm', 'account']), LANE_ID);
const msOf = (row: Row, keys: readonly string[]): number | null => {
  for (const key of keys) {
    // The canonical ledger stamp reader every sibling fold uses: it
    // normalizes dispatchd's %z offsets and space separators before
    // Date.parse, so this fold cannot drift on timestamp spelling.
    const ms = parseLedgerTs(pickString(row, [key]));
    if (ms !== null) return ms;
  }
  return null;
};
const hasWord = (row: Row, keys: readonly string[], words: Set<string>): boolean =>
  keys.some(key => words.has((pickString(row, [key]) ?? '').toLowerCase()));
const isLaunch = (row: Row): boolean => hasWord(row, EVENT_KEYS, LAUNCH_WORDS) || hasWord(row, PHASE_KEYS, LAUNCH_WORDS);
const isMerge = (row: Row): boolean => hasWord(row, EVENT_KEYS, MERGE_WORDS) || hasWord(row, PHASE_KEYS, MERGE_WORDS)
  || row['landed'] === true || row['merged'] === true;
/** GitHub pull urls fold to owner/repo#n; other spellings keep their own text. */
const prOf = (row: Row): string | null => {
  const value = pickString(row, ['url', 'pr_url', 'prUrl', 'pr', 'html_url']);
  if (value === null || value.length > 512) return null;
  const match = /^https:\/\/github\.com\/([a-z\d_.-]+)\/([a-z\d_.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(value);
  return match ? `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}` : value;
};

export type LaneSourceState = 'healthy' | 'missing' | 'degraded';
export interface LaneLimitsRead { state: LaneSourceState; limits: Map<string, number> }
export interface LaneMergesRow {
  lane: string; launches: number; prs: number; prUrls: string[]; merges: number;
  /** Configured slot target from slots.json; null when no real source read it. */
  limit: number | null;
}
export interface LaneMergesReport {
  schema: 'fleet.lane-merges.v1'; readOnly: true; generatedAt: string; hours: number;
  source: LaneSourceState; limits: LaneSourceState; malformed: number;
  /** True when the jobs-ledger read kept only its newest tail; the counts are
   * a lower bound on the window, not whole history. */
  ledgerTruncated: boolean;
  lanes: LaneMergesRow[];
}
export interface FleetLaneMergesDeps {
  /** jobs.jsonl text for a runs root; null when the ledger is absent. A bare
   * string is a complete read; { text, truncated } carries the retained-tail cut. */
  readJobs?: (root: string) => Promise<JobsLedgerRead | null>;
  /** slots.json lane targets for a runs root; never guessed. */
  readLimits?: (root: string) => Promise<LaneLimitsRead>;
  now?: () => number;
}

/** Bounded, no-follow read of one regular file. */
async function readBounded(path: string, max: number): Promise<string> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > max) throw new Error('unavailable');
    const buffer = Buffer.alloc(max + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > max) throw new Error('unavailable');
    return buffer.subarray(0, offset).toString('utf8');
  } finally { await file.close(); }
}

/** An absent metrics file reports as missing; other read failures propagate.
 * The ledger is append-only, so the read keeps its newest MAX_JOBS_BYTES tail;
 * `truncated` marks that cut so the report can disclose it. */
export async function readLaneMergesJobs(root: string): Promise<{ text: string; truncated: boolean } | null> {
  const read = await readJobsTail(join(root, 'metrics', 'jobs.jsonl'), MAX_JOBS_BYTES);
  if (read.missing) return null;
  if (read.text === null) throw new Error('unavailable');
  return { text: read.text, truncated: read.truncated };
}

/** slots.json lane targets; a lane without a readable target simply has none. */
export async function readLaneMergesLimits(root: string): Promise<LaneLimitsRead> {
  let text: string;
  try {
    text = await readBounded(join(root, 'queue', 'slots.json'), MAX_SLOTS_BYTES);
  } catch (error) {
    const missing = ['ENOENT', 'ENOTDIR'].includes(String((error as NodeJS.ErrnoException)?.code));
    return { state: missing ? 'missing' : 'degraded', limits: new Map() };
  }
  try {
    const raw = record(JSON.parse(text));
    const lanes = raw ? (record(raw['lanes']) ?? raw) : null;
    if (lanes === null) return { state: 'degraded', limits: new Map() };
    const limits = new Map<string, number>();
    let dropped = 0;
    for (const [name, entry] of Object.entries(lanes)) {
      const target = typeof entry === 'number' ? entry : record(entry)?.['target'];
      if (LANE_ID.test(name) && typeof target === 'number' && Number.isSafeInteger(target) && target >= 0 && target <= 10_000) {
        limits.set(name, target);
      } else dropped++;
    }
    return { state: dropped > 0 ? 'degraded' : 'healthy', limits };
  } catch {
    return { state: 'degraded', limits: new Map() };
  }
}

/** Fold the ledger into per-lane launch/PR/merge counts inside [now-hours, now]. */
export function foldLaneMerges(text: string, hours: number, nowMs: number): { lanes: LaneMergesRow[]; malformed: number } {
  const rows: { row: Row; index: number }[] = [];
  let malformed = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    let row: Row | null = null;
    try { row = record(JSON.parse(line)); } catch { /* counted below */ }
    if (row === null) malformed++;
    else rows.push({ row, index: rows.length });
  }
  // job→lane from every row that honestly carries both; last observation wins.
  // Machinery rows (node-pool producers, batch sessions) never donate a lane.
  const jobLane = new Map<string, string>();
  for (const { row } of rows) {
    if (isNodePoolLedgerRow(row)) continue;
    const job = jobOf(row), lane = laneOf(row);
    if (job !== null && lane !== null && !job.startsWith(BATCH_SESSION_PREFIX)) jobLane.set(job, lane);
  }
  const cutoff = nowMs - hours * 3_600_000;
  const inWindow = (ms: number | null): ms is number => ms !== null && ms >= cutoff && ms <= nowMs;
  const lanesSeen = new Set<string>();
  const launches = new Map<string, number>();
  const launchDedupe = new Set<string>();
  const prs = new Map<string, Set<string>>();
  const mergeCandidates = new Map<string, { job: string | null; pr: string | null; key: string }[]>();
  const acc = <T>(map: Map<string, T>, lane: string, make: () => T): T => {
    const existing = map.get(lane);
    if (existing !== undefined) return existing;
    const created = make();
    map.set(lane, created);
    return created;
  };
  for (const { row, index } of rows) {
    if (isNodePoolLedgerRow(row)) continue;
    const job = jobOf(row);
    if (job !== null && job.startsWith(BATCH_SESSION_PREFIX)) continue;
    const lane = laneOf(row) ?? (job !== null ? jobLane.get(job) ?? null : null);
    if (lane === null) continue;
    const eventMs = msOf(row, EVENT_TS_KEYS);
    let touched = false;
    // A launch row's own instant, or a job row's startedAt, inside the window.
    const launchMs = (isLaunch(row) ? eventMs : null) ?? msOf(row, ['startedAt']);
    if (inWindow(launchMs)) {
      const key = `${job ?? `row-${index}`}@${launchMs}`;
      if (!launchDedupe.has(key)) {
        launchDedupe.add(key);
        launches.set(lane, (launches.get(lane) ?? 0) + 1);
        touched = true;
      }
    }
    const pr = prOf(row);
    if (pr !== null && inWindow(eventMs)) {
      acc(prs, lane, () => new Set()).add(pr);
      touched = true;
    }
    const mergeMs = isMerge(row) ? msOf(row, MERGE_TS_KEYS) : null;
    if (inWindow(mergeMs)) {
      acc(mergeCandidates, lane, () => []).push({ job, pr, key: `row-${index}` });
      touched = true;
    }
    if (touched) lanesSeen.add(lane);
  }
  // Prefer PR identity per merge; a job-only observation of a PR-known job is a
  // duplicate — same convention as the lane console's merges-per-hour count.
  const jobsWithPr = new Set(
    [...mergeCandidates.values()].flat().filter(c => c.pr !== null && c.job !== null).map(c => c.job!),
  );
  const lanes: LaneMergesRow[] = [];
  for (const lane of lanesSeen) {
    const seen = new Set<string>();
    let merges = 0;
    for (const candidate of mergeCandidates.get(lane) ?? []) {
      if (candidate.pr === null && candidate.job !== null && jobsWithPr.has(candidate.job)) continue;
      const key = candidate.pr !== null ? `pr:${candidate.pr}` : candidate.job !== null ? `job:${candidate.job}` : candidate.key;
      if (seen.has(key)) continue;
      seen.add(key);
      merges++;
    }
    const prUrls = [...(prs.get(lane) ?? [])].sort((a, b) => a.localeCompare(b));
    lanes.push({ lane, launches: launches.get(lane) ?? 0, prs: prUrls.length, prUrls, merges, limit: null });
  }
  lanes.sort((a, b) => a.lane.localeCompare(b.lane));
  return { lanes, malformed };
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;

export async function cmdFleetLaneMerges(args: string[], deps: FleetLaneMergesDeps = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(`${usage}\n` +
      'Per lane in the last --hours: launches, unique PR urls and merges, joined\n' +
      'from metrics/jobs.jsonl by job id, plus the slots.json lane limit (unknown\n' +
      'when no real source read it). Only the newest 32 MiB of the ledger is\n' +
      'read; ledgerTruncated reports when older rows were cut. Read-only;\n' +
      'never dispatches or mutates.');
    return 0;
  }
  let root = join(homedir(), '.ashlr-runs');
  let hours = 24;
  let json = false;
  const seen = new Set<string>();
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the sibling fleet read verbs follow. The
  // report is read-only, so the envelope carries readOnly.
  const refuse = (message: string): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'lane-merges', readOnly: true,
      error: { code: 'usage', message, fix: 'Run: phm fleet lane-merges --help' } }));
    console.error(`error: ${message}\n${usage}`);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg) || !['--json', '--hours', '--root'].includes(arg)) {
      return refuse('invalid fleet lane-merges arguments');
    }
    seen.add(arg);
    if (arg === '--json') json = true;
    else if (arg === '--hours') {
      const value = args[++i];
      if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 168) {
        return refuse('--hours must be within 1..168');
      }
      hours = Number(value);
    } else {
      const value = args[++i];
      if (!value || !isAbsolute(value)) {
        return refuse('--root needs an absolute directory');
      }
      root = value;
    }
  }
  const now = deps.now ?? Date.now;
  const nowMs = now();
  // --json still answers with the report envelope: no lanes key, an error
  // reason, exit 1 — the same shape the unfed/lane-starve/dead-heads family
  // uses, so a script never parses prose on stderr for the failure verdict.
  const unavailable = (): number => {
    if (json) console.log(JSON.stringify({ schema: 'fleet.lane-merges.v1', readOnly: true, error: 'metrics unavailable' }));
    console.error('fleet lane-merges: metrics unavailable');
    return 1;
  };
  if (!Number.isFinite(nowMs)) return unavailable();
  let ledgerRead: { text: string; truncated: boolean } | null = null;
  try {
    const read = await (deps.readJobs ?? readLaneMergesJobs)(root);
    ledgerRead = read === null ? null : jobsLedgerTail(read);
  } catch {
    return unavailable();
  }
  const text = ledgerRead?.text ?? null;
  const truncated = ledgerRead?.truncated ?? false;
  let limitsRead: LaneLimitsRead = { state: 'degraded', limits: new Map() };
  try {
    limitsRead = await (deps.readLimits ?? readLaneMergesLimits)(root);
  } catch {
    limitsRead = { state: 'degraded', limits: new Map() };
  }
  const folded = foldLaneMerges(text ?? '', hours, nowMs);
  // Lanes with a configured limit but no windowed activity still get a line.
  const known = new Set(folded.lanes.map(row => row.lane));
  for (const lane of limitsRead.limits.keys()) {
    if (!known.has(lane)) folded.lanes.push({ lane, launches: 0, prs: 0, prUrls: [], merges: 0, limit: null });
  }
  folded.lanes.sort((a, b) => a.lane.localeCompare(b.lane));
  for (const row of folded.lanes) row.limit = limitsRead.limits.get(row.lane) ?? null;
  const report: LaneMergesReport = {
    schema: 'fleet.lane-merges.v1',
    readOnly: true,
    generatedAt: new Date(nowMs).toISOString(),
    hours,
    source: text === null ? 'missing' : folded.malformed > 0 ? 'degraded' : 'healthy',
    limits: limitsRead.state,
    malformed: folded.malformed,
    ledgerTruncated: truncated,
    lanes: folded.lanes,
  };
  if (json) {
    console.log(JSON.stringify(report));
    return 0;
  }
  const tailNote = jobsTailNote(truncated, MAX_JOBS_BYTES);
  if (tailNote !== null) console.log(tailNote);
  if (report.lanes.length === 0) {
    console.log(`no lane activity in the last ${plural(hours, 'hour')}${text === null ? ' (jobs ledger missing)' : ''}`);
    return 0;
  }
  for (const row of report.lanes) {
    console.log(`${row.lane}: ${plural(row.launches, 'launch')}, ${plural(row.prs, 'PR')}, ${plural(row.merges, 'merge')}, limit ${row.limit ?? 'unknown'}`);
  }
  if (report.limits !== 'healthy') console.log(`lane limits unknown (slots.json ${report.limits})`);
  if (report.malformed > 0) console.log(`malformed rows: ${report.malformed}`);
  return 0;
}
