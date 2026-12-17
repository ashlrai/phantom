/**
 * ci-boundary-sync.ts — the daemon-side producer for the ci_start/ci_complete
 * jobs.jsonl dialect.
 *
 * metrics/jobs.jsonl already carries a complete boundary vocabulary —
 * publish, finish, merged — and three readers wait on two events nothing
 * writes: job-latency's check_wait/ci/merge phases, visit-sync's pr-ci and
 * merge-queue stations, and reward-feed's ciWallMs all key on `ci_start` and
 * `ci_complete` rows (docs/QUEUE-STATS.md, docs/ROUTING.md, CONTRACT.md name
 * the dialect; tests fixture it). This sync derives those boundaries from
 * the GitHub side: every published fleet job's pull request is polled with
 * `gh pr view --json statusCheckRollup`, and the check suite's real
 * startedAt/completedAt envelope is appended back into jobs.jsonl.
 *
 * THE RULES, matching the sibling syncs:
 *   - EVENT TIME IS THE CHECK'S TIME. A ci_start row's ts is the earliest
 *     CheckRun startedAt; ci_complete's is the latest completedAt once every
 *     rollup node is terminal. Sync wall-clock never appears in a stamped
 *     row — recording "now" would fabricate when CI actually ran.
 *   - FIRST STAMP WINS PER JOB. Dedup is the state file plus the ledger
 *     tail: a job with a recorded ci_start is never stamped again, even
 *     when the PR head moves on (a second window would give readers two
 *     timestamps for one boundary and silently void the phase). All three
 *     readers dedup by timestamp, so a replayed identical row is harmless;
 *     a different one is not — the head pin is what keeps stamps stable.
 *   - UNKNOWN STAYS UNKNOWN. A PR whose checks have not started yields no
 *     ci_start; a suite with pending or unreadable nodes yields no
 *     ci_complete. StatusContext nodes gate completion but contribute no
 *     timestamps — only CheckRun startedAt/completedAt are real measured
 *     boundaries, so a StatusContext-only suite is never stamped.
 *   - BOUNDED AND BEST-EFFORT. The ledger read is capped, gh reads per
 *     pass are capped, per-job gh misses retire a candidate, the state
 *     file is size- and age-bounded, and the sync never throws: source
 *     problems come back as state.
 *
 * Candidates come from the ledger itself — publish and outcome rows carry
 * the PR URL — so jobs whose work finished (and left the running set)
 * still get their post-publish CI window stamped. Rows are appended with
 * appendLedgerLine (O_NOFOLLOW, mode 0600) in start-then-complete order.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { credentialExecFile as execFile } from '../integrations/secrets.js';
import {
  appendLedgerLine,
  parseJsonObjectLine,
  readLedgerTail,
  resolveRouterRunsDir,
  type LedgerTailRead,
  type LedgerTailState,
} from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import { ledgerEventName } from './empty-cause.js';
import { isNodePoolLedgerRow, ledgerEventTs, ledgerJobId } from './jobs-ledger-dialect.js';
import { isFleetJobId } from './runs-job-detail.js';

export const CI_BOUNDARY_SYNC_SCHEMA = 'fleet.ci-boundary-sync.v1';
/** `<runs>/metrics/jobs.jsonl` — the ledger the boundary rows join. */
export const CI_BOUNDARY_JOBS_LEDGER_RELATIVE = join('metrics', 'jobs.jsonl');
/** `<runs>/metrics/ci-boundaries.json` — per-job stamp state, the durable dedup. */
export const CI_BOUNDARY_STATE_RELATIVE = join('metrics', 'ci-boundaries.json');
/** Tail window for candidate discovery and ledger-side dedup; ~weeks of fleet activity. */
const CI_BOUNDARY_LEDGER_TAIL_BYTES = 8 * 1024 * 1024;
/** The state file is small; the cap only refuses a corrupt oversized file. */
export const CI_BOUNDARY_STATE_MAX_BYTES = 1024 * 1024;
/** gh reads per pass; each is a `gh pr view` (~1s typical, 15s timeout). */
export const CI_BOUNDARY_MAX_GH_READS = 40;
/** Consecutive gh misses before a candidate stops being polled. */
export const CI_BOUNDARY_GH_MISS_LIMIT = 12;
/** State entries kept; oldest `updated` drops first past the cap. */
const CI_BOUNDARY_STATE_MAX_JOBS = 4096;
/** State entries older than this are pruned — stamps themselves live in the ledger. */
const CI_BOUNDARY_STATE_MAX_AGE_MS = 30 * 24 * 3_600_000;
/** The row's provenance tag; readers ignore it, audits group by it. */
export const CI_BOUNDARY_SOURCE = 'ci-boundary-sync';

const GH_BIN = 'gh';
const GH_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER = 2 * 1024 * 1024;
const GH_MAX_CHARS = 1024 * 1024;
const GH_PR_VIEW_FIELDS = 'headRefOid,statusCheckRollup,state';
/** Same pull-URL shape reward-feed's pullRequestKey and visit-sync's prKeyOf accept. */
const PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;
const REPO_WITH_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
/** Batch session ids are shared workers; their members carry their own evidence. */
const BATCH_PREFIX = 'RQ-BATCH-';

/** Run `gh` with array args; trimmed stdout, or null on ANY failure. outside-prs.ts's runner contract. */
export type CiBoundaryGhRunner = (args: readonly string[]) => Promise<string | null> | string | null;

const realGh: CiBoundaryGhRunner = (args) =>
  new Promise((resolveOut) => {
    try {
      execFile(GH_BIN, [...args], {
        cwd: process.cwd(), timeout: GH_TIMEOUT_MS, encoding: 'utf8',
        maxBuffer: GH_MAX_BUFFER, windowsHide: true,
        env: {
          ...process.env, GH_HOST: 'github.com',
          GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', NO_COLOR: '1',
        },
      }, (err, stdout) => resolveOut(err || typeof stdout !== 'string' ? null : stdout.trim()));
    } catch {
      resolveOut(null);
    }
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function safeJson(raw: string | null): unknown {
  if (raw === null || raw.length > GH_MAX_CHARS) return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

/** ISO-ish timestamp to epoch ms; anything unparseable is no evidence. */
function stampMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

const iso = (ms: number): string => new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Pull-request identity
// ---------------------------------------------------------------------------

export interface PullRequestRef {
  /** The ledger row's own URL string — stamped verbatim so raw-string joins still match. */
  url: string;
  /** `owner/repo` exactly as the URL spells it. */
  repo: string;
  number: number;
}

/**
 * Parse one candidate URL field into a PR ref, or null. The regex is the
 * same shape reward-feed.pullRequestKey and job-latency.prKeyOf fold, so a
 * URL this accepts is one the readers will join on.
 */
export function parsePullRequestUrl(value: unknown): PullRequestRef | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  const match = PULL_URL.exec(url);
  if (!match) return null;
  const repo = `${match[1]}/${match[2]}`;
  if (!REPO_WITH_OWNER.test(repo)) return null;
  const number = Number(match[3]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { url, repo, number };
}

/** First pull-URL field across the dialect keys job-latency and ledgerPrUrl read. */
function pullUrlOf(row: Record<string, unknown>): PullRequestRef | null {
  for (const key of ['url', 'prUrl', 'pr_url', 'pr', 'html_url'] as const) {
    const ref = parsePullRequestUrl(row[key]);
    if (ref !== null) return ref;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Check-suite window from `gh pr view --json statusCheckRollup`
// ---------------------------------------------------------------------------

export interface CiWindow {
  /** Earliest CheckRun startedAt, ms; null when no check has started. */
  startMs: number | null;
  /** Latest CheckRun completedAt, ms; only meaningful when allTerminal. */
  completeMs: number | null;
  /** Every rollup node reached a terminal state (and at least one exists). */
  allTerminal: boolean;
  /** Rollup nodes seen. */
  checks: number;
  /** Nodes still pending or of an unrecognized shape. */
  pending: number;
  /** Green requires at least one passing check and a known result for every node. */
  green: boolean | null;
}

const CHECKRUN_TERMINAL = 'COMPLETED';
const STATUS_TERMINAL = new Set(['SUCCESS', 'FAILURE', 'ERROR']);
const CHECKRUN_GREEN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const CHECKRUN_RED = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE', 'STARTUP_FAILURE']);

/**
 * Fold one statusCheckRollup node list into the CI window. CheckRun nodes
 * carry real startedAt/completedAt; StatusContext nodes only gate
 * completion — their createdAt/updatedAt are post times, not measured
 * check boundaries, so they never contribute timestamps. An unrecognized
 * node shape counts as pending: unknown evidence never reads as done.
 */
export function ciWindowFromRollup(nodes: unknown): CiWindow | null {
  if (!Array.isArray(nodes)) return null;
  let startMs: number | null = null;
  let completeMs: number | null = null;
  let pending = 0;
  let passes = 0;
  let failures = 0;
  let unknown = 0;
  for (const node of nodes) {
    if (!isRecord(node)) { pending += 1; continue; }
    const kind = node['__typename'];
    if (kind === 'CheckRun') {
      const terminal = node['status'] === CHECKRUN_TERMINAL;
      if (!terminal) pending += 1;
      const started = stampMs(node['startedAt']);
      if (started !== null) startMs = startMs === null ? started : Math.min(startMs, started);
      if (terminal) {
        const completed = stampMs(node['completedAt']);
        if (completed !== null) completeMs = completeMs === null ? completed : Math.max(completeMs, completed);
        const conclusion = node['conclusion'];
        if (conclusion === 'SUCCESS') passes += 1;
        else if (typeof conclusion === 'string' && CHECKRUN_RED.has(conclusion)) failures += 1;
        else if (typeof conclusion !== 'string' || !CHECKRUN_GREEN.has(conclusion)) unknown += 1;
      }
      continue;
    }
    if (kind === 'StatusContext') {
      const state = node['state'];
      if (typeof state !== 'string' || !STATUS_TERMINAL.has(state.toUpperCase())) pending += 1;
      else if (state.toUpperCase() === 'SUCCESS') passes += 1;
      else failures += 1;
      continue;
    }
    pending += 1;
  }
  const checks = nodes.length;
  const allTerminal = checks > 0 && pending === 0;
  return {
    startMs, completeMs,
    allTerminal,
    checks, pending,
    green: allTerminal && failures > 0 ? false : allTerminal && unknown === 0 && passes > 0 ? true : null,
  };
}

/** `gh pr view` JSON -> the fields the sync consumes; null on any malformed shape. */
export function parsePrView(raw: string | null): {
  head: string | null;
  state: string | null;
  window: CiWindow;
} | null {
  const doc = safeJson(raw);
  if (!isRecord(doc)) return null;
  const head = typeof doc['headRefOid'] === 'string' && doc['headRefOid'] !== ''
    ? scrubSecrets(doc['headRefOid'].trim()).slice(0, 64) : null;
  const state = typeof doc['state'] === 'string' ? doc['state'].toUpperCase() : null;
  const window = ciWindowFromRollup(doc['statusCheckRollup']);
  if (window === null) return null;
  return { head, state, window };
}

// ---------------------------------------------------------------------------
// State file — the durable dedup behind the bounded ledger tail
// ---------------------------------------------------------------------------

export interface CiBoundaryJobState {
  url: string;
  repo: string;
  number: number;
  /** Latest observed headRefOid; stamps are first-write-wins so a moved head never re-stamps. */
  head: string | null;
  /** Stamped boundary ISO stamps (or the ledger row's own ts); null while unresolved. */
  start: string | null;
  complete: string | null;
  /** Consecutive gh read misses; retires the candidate at CI_BOUNDARY_GH_MISS_LIMIT. */
  ghMisses: number;
  /** True once ghMisses hit the limit — the candidate is no longer polled. */
  dead: boolean;
  /** Last state touch, ISO — the prune key. */
  updated: string;
}

interface CiBoundaryStateDoc {
  schema: typeof CI_BOUNDARY_SYNC_SCHEMA;
  jobs: Record<string, CiBoundaryJobState>;
}

function stateEntryOf(value: unknown): CiBoundaryJobState | null {
  if (!isRecord(value)) return null;
  const url = value['url'];
  const repo = value['repo'];
  const number = value['number'];
  const updated = value['updated'];
  if (typeof url !== 'string' || url === '' || typeof repo !== 'string' || repo === ''
      || typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0
      || typeof updated !== 'string' || updated === '') return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
  return {
    url, repo, number,
    head: str(value['head']),
    start: str(value['start']),
    complete: str(value['complete']),
    ghMisses: typeof value['ghMisses'] === 'number' && Number.isSafeInteger(value['ghMisses']) && value['ghMisses'] >= 0
      ? value['ghMisses'] : 0,
    dead: value['dead'] === true,
    updated,
  };
}

/** Tolerant state read: schema checked, entries validated one by one, never throws. */
export function readCiBoundaryState(text: string | null): Map<string, CiBoundaryJobState> {
  const jobs = new Map<string, CiBoundaryJobState>();
  if (text === null) return jobs;
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return jobs; }
  if (!isRecord(doc) || doc['schema'] !== CI_BOUNDARY_SYNC_SCHEMA || !isRecord(doc['jobs'])) return jobs;
  for (const [job, value] of Object.entries(doc['jobs'])) {
    if (!isFleetJobId(job)) continue;
    const entry = stateEntryOf(value);
    if (entry !== null) jobs.set(job, entry);
  }
  return jobs;
}

// ---------------------------------------------------------------------------
// Ledger scan — candidates plus the ledger-side dedup sets
// ---------------------------------------------------------------------------

export interface CiBoundaryScan {
  /** job -> latest PR ref seen on a publish/outcome row, in ledger order. */
  candidates: Map<string, PullRequestRef>;
  /** job -> epoch ms of a ci_start row's stamp (first seen wins; null when undated). */
  starts: Map<string, number | null>;
  /** job -> epoch ms of a ci_complete row's stamp (first seen wins; null when undated). */
  completes: Map<string, number | null>;
  /** Lines that were not JSON objects. */
  malformed: number;
}

/**
 * Fold the jobs.jsonl tail into PR candidates and boundary dedup sets.
 * Only publish/outcome rows are trusted as PR evidence — other url-carrying
 * dialects (revert receipts naming a foreign PR) must not re-key a job.
 * Boundary rows dedup by job regardless of timestamp validity: an undated
 * row still counts as seen, it just cannot donate its ts to state.
 */
export function scanCiBoundaryLedger(text: string): CiBoundaryScan {
  const candidates = new Map<string, PullRequestRef>();
  const starts = new Map<string, number | null>();
  const completes = new Map<string, number | null>();
  let malformed = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = parseJsonObjectLine(line);
    if (row === null) { malformed += 1; continue; }
    if (row['launched'] === false || isNodePoolLedgerRow(row)) continue;
    const job = ledgerJobId(row);
    if (job === null || job.startsWith(BATCH_PREFIX) || !isFleetJobId(job)) continue;
    const event = ledgerEventName(row);
    if (event === 'ci_start' || event === 'ci_complete') {
      const target = event === 'ci_start' ? starts : completes;
      if (!target.has(job)) target.set(job, ledgerEventTs(row, null));
      continue;
    }
    if (event !== 'publish' && event !== 'outcome') continue;
    const ref = pullUrlOf(row);
    if (ref !== null) candidates.set(job, ref);
  }
  return { candidates, starts, completes, malformed };
}

// ---------------------------------------------------------------------------
// The sync
// ---------------------------------------------------------------------------

export interface CiBoundarySyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling syncs). */
  runsDir?: string;
  /** Injected gh runner; defaults to the real `gh pr view` spawn. */
  gh?: CiBoundaryGhRunner;
  signal?: AbortSignal;
  /** Injected ledger tail text; skips the ledger read when set. */
  ledgerText?: string;
  /** Injected state file contents; undefined reads the file, a string is used as-is. */
  stateText?: string;
  now?: () => number;
  /** Per-pass gh read cap; defaults to CI_BOUNDARY_MAX_GH_READS. */
  maxGhReads?: number;
}

export interface CiBoundarySyncResult {
  /**
   * 'ok' — the pass completed (stamps may or may not have been needed);
   * 'ledger-blocked' — the jobs ledger cannot be read, so dedup is
   * unverifiable and nothing was appended or persisted;
   * 'error' — an unexpected failure or a failed ledger append (reported, never thrown).
   */
  state: 'ok' | 'ledger-blocked' | 'error';
  ledgerState: LedgerTailState | 'not-read';
  ledgerTruncated: boolean;
  /** State file read outcome; 'not-read' when stateText was injected. */
  stateFile: 'read' | 'missing' | 'unreadable' | 'not-file' | 'degraded' | 'not-read';
  /** PR candidates discovered in the retained ledger tail. */
  candidates: number;
  /** State entries carried into the pass. */
  stateJobs: number;
  /** gh pr view calls attempted this pass. */
  ghReads: number;
  /** gh calls that returned no usable document. */
  ghFailures: number;
  /** ci_start rows appended this pass. */
  stampedStart: number;
  /** ci_complete rows appended this pass. */
  stampedComplete: number;
  /** Candidates skipped because both boundaries were already recorded. */
  settled: number;
  /** Candidates still awaiting a resolvable window (or beyond the gh cap). */
  pending: number;
  /** Ledger lines that were not JSON objects. */
  malformed: number;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

function result(over: Partial<CiBoundarySyncResult>): CiBoundarySyncResult {
  return {
    state: 'ok',
    ledgerState: 'not-read',
    ledgerTruncated: false,
    stateFile: 'not-read',
    candidates: 0,
    stateJobs: 0,
    ghReads: 0,
    ghFailures: 0,
    stampedStart: 0,
    stampedComplete: 0,
    settled: 0,
    pending: 0,
    malformed: 0,
    ...over,
  };
}

interface PendingJob {
  job: string;
  ref: PullRequestRef;
  entry: CiBoundaryJobState | null;
}

type SyncCounts = Pick<CiBoundarySyncResult,
  'ghReads' | 'ghFailures' | 'stampedStart' | 'stampedComplete' | 'settled' | 'pending' | 'malformed'>;

function failAppend(
  counts: SyncCounts,
  ledger: LedgerTailRead,
  stateFile: CiBoundarySyncResult['stateFile'],
  scan: CiBoundaryScan,
  stateSize: number,
): CiBoundarySyncResult {
  return result({
    state: 'error',
    error: 'jobs ledger append failed',
    ledgerState: ledger.state,
    ledgerTruncated: ledger.state === 'read' && ledger.truncated,
    stateFile,
    candidates: scan.candidates.size,
    stateJobs: stateSize,
    ...counts,
  });
}

/**
 * One sync pass: scan the jobs-ledger tail for published PRs, poll each
 * unresolved candidate's check suite via gh, and append the real CI
 * boundaries into jobs.jsonl. Runs inside the daemon's ci-boundary-sync
 * off-tick job; safe to call any time. Never throws.
 */
export async function syncCiBoundaries(opts: CiBoundarySyncOptions = {}): Promise<CiBoundarySyncResult> {
  const nowMs = opts.now?.() ?? Date.now();
  const nowIso = iso(nowMs);
  const gh = opts.gh ?? realGh;
  try {
    const runsDir = resolveRouterRunsDir(opts.runsDir);
    const ledgerPath = join(runsDir, CI_BOUNDARY_JOBS_LEDGER_RELATIVE);
    const statePath = join(runsDir, CI_BOUNDARY_STATE_RELATIVE);

    // State first: it is the durable dedup when the ledger tail has rolled,
    // and it keeps completion polling alive for jobs whose publish row aged out.
    let stateFile: CiBoundarySyncResult['stateFile'] = 'not-read';
    let stateText: string | null = null;
    if (opts.stateText !== undefined) {
      stateText = opts.stateText;
      stateFile = 'read';
    } else {
      try {
        const raw = await readFile(statePath, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > CI_BOUNDARY_STATE_MAX_BYTES) {
          stateFile = 'degraded';
        } else {
          stateText = raw;
          stateFile = 'read';
        }
      } catch (error) {
        stateFile = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
      }
    }
    const state = readCiBoundaryState(stateText);

    // The ledger gates every append: without a readable seen-set a write
    // could stamp a second, different window for an already-recorded job.
    const ledger: LedgerTailRead = opts.ledgerText !== undefined
      ? { state: 'read', text: opts.ledgerText, truncated: false }
      : await readLedgerTail(ledgerPath, CI_BOUNDARY_LEDGER_TAIL_BYTES);
    if (ledger.state !== 'read' && ledger.state !== 'missing') {
      return result({
        state: 'ledger-blocked', ledgerState: ledger.state,
        stateFile, stateJobs: state.size,
      });
    }
    const scan = scanCiBoundaryLedger(ledger.state === 'read' ? ledger.text : '');
    // Ledger rows donate their ts to state so a rolled tail cannot reopen a stamp.
    const seenStartTs = new Map<string, string | null>();
    const seenCompleteTs = new Map<string, string | null>();
    for (const [job, ms] of scan.starts) seenStartTs.set(job, ms === null ? null : iso(ms));
    for (const [job, ms] of scan.completes) seenCompleteTs.set(job, ms === null ? null : iso(ms));
    for (const [job, entry] of state) {
      if (entry.start !== null && !seenStartTs.has(job)) seenStartTs.set(job, entry.start);
      if (entry.complete !== null && !seenCompleteTs.has(job)) seenCompleteTs.set(job, entry.complete);
    }

    // Absorb ledger-seen stamps into state so a rolled tail cannot reopen a
    // stamp, then build the work list: state-held entries first (mid-flight
    // completions and misses to retire), then ledger candidates in order.
    const next = new Map<string, CiBoundaryJobState>(state);
    let stateDirty = false;
    for (const [job, entry] of state) {
      const s = seenStartTs.get(job);
      const c = seenCompleteTs.get(job);
      if (entry.start === null && typeof s === 'string') { entry.start = s; stateDirty = true; }
      if (entry.complete === null && typeof c === 'string') { entry.complete = c; stateDirty = true; }
    }
    const pendingJobs: PendingJob[] = [];
    const inPending = new Set<string>();
    for (const [job, entry] of state) {
      if (entry.dead) continue;
      if (seenStartTs.has(job) && seenCompleteTs.has(job)) continue;
      pendingJobs.push({
        job,
        ref: scan.candidates.get(job) ?? { url: entry.url, repo: entry.repo, number: entry.number },
        entry,
      });
      inPending.add(job);
    }
    let settled = 0;
    for (const [job, ref] of scan.candidates) {
      if (inPending.has(job)) continue;
      if (seenStartTs.has(job) && seenCompleteTs.has(job)) { settled += 1; continue; }
      const entry = state.get(job) ?? null;
      if (entry?.dead === true) continue;
      pendingJobs.push({ job, ref, entry });
    }

    const maxGhReads = Math.max(0, opts.maxGhReads ?? CI_BOUNDARY_MAX_GH_READS);
    let ghReads = 0;
    let ghFailures = 0;
    let stampedStart = 0;
    let stampedComplete = 0;
    let pending = 0;

    const baseCounts = () => ({
      ghReads, ghFailures, stampedStart, stampedComplete, settled, pending, malformed: scan.malformed,
    });

    for (const item of pendingJobs) {
      if (opts.signal?.aborted || ghReads >= maxGhReads) { pending += 1; continue; }
      ghReads += 1;
      const raw = await gh(['pr', 'view', String(item.ref.number), '--repo', item.ref.repo,
        '--json', GH_PR_VIEW_FIELDS]);
      const view = parsePrView(raw);
      const prior = item.entry;
      if (view === null) {
        ghFailures += 1;
        pending += 1;
        const misses = (prior?.ghMisses ?? 0) + 1;
        next.set(item.job, {
          url: item.ref.url, repo: item.ref.repo, number: item.ref.number,
          head: prior?.head ?? null,
          start: prior?.start ?? seenStartTs.get(item.job) ?? null,
          complete: prior?.complete ?? seenCompleteTs.get(item.job) ?? null,
          ghMisses: misses, dead: misses >= CI_BOUNDARY_GH_MISS_LIMIT,
          updated: nowIso,
        });
        stateDirty = true;
        continue;
      }
      const { head, state: prState, window } = view;
      const hasStart = seenStartTs.has(item.job);
      const hasComplete = seenCompleteTs.has(item.job);
      // A merged or closed PR's rollup is final: pending nodes there will
      // never resolve, so the candidate retires instead of polling forever.
      const dead = prState !== null && prState !== 'OPEN' && !window.allTerminal;
      const entry: CiBoundaryJobState = {
        url: item.ref.url,
        repo: item.ref.repo,
        number: item.ref.number,
        head: head ?? prior?.head ?? null,
        start: prior?.start ?? seenStartTs.get(item.job) ?? null,
        complete: prior?.complete ?? seenCompleteTs.get(item.job) ?? null,
        ghMisses: 0,
        dead,
        updated: nowIso,
      };
      // ci_start: the suite's first real check start, once.
      if (!hasStart && window.startMs !== null) {
        const row = {
          event: 'ci_start', job: item.job, ts: iso(window.startMs),
          url: item.ref.url, repo: item.ref.repo,
          head: entry.head, checks: window.checks, source: CI_BOUNDARY_SOURCE,
        };
        try {
          await appendLedgerLine(ledgerPath, JSON.stringify(row), 'ci-boundary row must be a JSON object');
        } catch {
          return failAppend(baseCounts(), ledger, stateFile, scan, state.size);
        }
        stampedStart += 1;
        entry.start = row.ts;
        seenStartTs.set(item.job, row.ts);
      }
      // ci_complete: the suite's last real check end, only once every node is terminal.
      if (!hasComplete && window.allTerminal && window.completeMs !== null) {
        const row = {
          event: 'ci_complete', job: item.job, ts: iso(window.completeMs),
          url: item.ref.url, repo: item.ref.repo,
          head: entry.head, checks: window.checks, source: CI_BOUNDARY_SOURCE,
          ci_green: window.green, observed_at: iso((opts.now ?? Date.now)()),
          ci_wall_ms: window.startMs !== null && window.startMs <= window.completeMs
            ? window.completeMs - window.startMs : null,
        };
        try {
          await appendLedgerLine(ledgerPath, JSON.stringify(row), 'ci-boundary row must be a JSON object');
        } catch {
          return failAppend(baseCounts(), ledger, stateFile, scan, state.size);
        }
        stampedComplete += 1;
        entry.complete = row.ts;
        seenCompleteTs.set(item.job, row.ts);
      }
      next.set(item.job, entry);
      stateDirty = true;
      const resolvedStart = seenStartTs.has(item.job);
      const resolvedComplete = seenCompleteTs.has(item.job);
      const startResolvable = window.startMs !== null;
      const completeResolvable = window.allTerminal && window.completeMs !== null;
      if (!dead && ((!resolvedStart && !startResolvable) || (!resolvedComplete && !completeResolvable))) {
        pending += 1;
      }
    }

    // Persist dedup state when anything changed: prune stale, cap oversized.
    if (stateDirty) {
      const cutoff = nowMs - CI_BOUNDARY_STATE_MAX_AGE_MS;
      const kept = [...next.entries()].filter(([, e]) => {
        const ms = Date.parse(e.updated);
        return Number.isFinite(ms) && ms >= cutoff;
      });
      kept.sort((a, b) => Date.parse(a[1].updated) - Date.parse(b[1].updated));
      const jobs: Record<string, CiBoundaryJobState> = {};
      for (const [job, entry] of kept.slice(-CI_BOUNDARY_STATE_MAX_JOBS)) jobs[job] = entry;
      const doc: CiBoundaryStateDoc = { schema: CI_BOUNDARY_SYNC_SCHEMA, jobs };
      const tmp = `${statePath}.tmp-${process.pid}`;
      await mkdir(dirname(statePath), { recursive: true });
      await writeFile(tmp, `${JSON.stringify(doc)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, statePath);
    }

    return result({
      state: 'ok',
      ledgerState: ledger.state,
      ledgerTruncated: ledger.state === 'read' && ledger.truncated,
      stateFile,
      candidates: scan.candidates.size,
      stateJobs: state.size,
      ...baseCounts(),
    });
  } catch (err) {
    return result({ state: 'error', error: err instanceof Error ? err.message : String(err) });
  }
}
