/**
 * jobs.jsonl session-pool lease-expiry finishes → self-improvement backlog items.
 *
 * `phm fleet session run --runner` hosts a node-pool session through
 * runSessionPool (src/core/fleet/session-pool.ts), and the host appends
 * every lifecycle event to metrics/jobs.jsonl under the fleet runs
 * directory (src/core/fleet/session-pool-host.ts) as
 * `fleet.session-pool.v1` rows: session_start, session_rotate, launch,
 * finish and session_stop, keyed by sessionId with the in-flight task's
 * `job` attempt id and logical `jobId` (`ready:<job>:<attempt>`). The
 * finish row's outcome is 'completed' or 'lease-expiry' — the latter
 * emitted only when the pool ends with a task still in flight: an abort
 * or held() stop, a lost claim lease, the task timeout, a refused
 * completion, or an executor error. The task's outcome is then
 * ambiguous — the claim requeues at expiry and the work can run twice.
 *
 * The router outcome fold deliberately excludes these rows from
 * outcome attribution (jobs-ledger-dialect.ts marks them node-pool
 * machinery, and outcomes.ts consumes them only keyed on jobId), and
 * slot-yield/lane-adapt/outcome-metrics read them for their own
 * metrics — but no fold turned the lease-expiry signal into work. A
 * fleet whose sessions kept dying mid-task looked like ordinary
 * telemetry in a file nobody opened: requeue churn, duplicated work
 * risk and stalled queue jobs with no backlog item behind them.
 *
 * sessionLeaseBacklogItems carries the same bounded read into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling jobs-ledger feeds.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. metrics/jobs.jsonl is read once through readLedgerTail's
 *    bounded no-follow tail at ROUTER_OUTCOME_LEDGER_LIMIT; nothing is
 *    written and no network is touched. The bounded tail is the evidence
 *    window: a truncated tail folds lower-bound flagged.
 *  - Adverse means recorded, never inferred. A lease-expiry finish is
 *    the producer's own verdict that the session ended with the task
 *    unresolved — never a guess at why. The fold counts what the rows
 *    recorded: expiry finishes, all finish events (the denominator the
 *    churn share is measured against), launches and session starts for
 *    context. Rows of other schemas, other events and malformed lines
 *    are skipped, never guessed.
 *  - Recurring means recorded across days. The fleet cell emits only at
 *    SESSION_LEASE_MIN_EXPIRIES expiry finishes spanning
 *    SESSION_LEASE_MIN_DAYS distinct UTC days AND a material share of
 *    the recorded finishes (SESSION_LEASE_MIN_EXPIRY_SHARE) — enough
 *    events that the churn is a pattern, not one host reboot, and enough
 *    share that high-volume pools do not emit on background noise. A
 *    per-job cell emits when one logical job (`ready:<job>:<attempt>`
 *    normalized to `<job>`) lease-expired at least
 *    SESSION_LEASE_JOB_MIN_EXPIRIES times across distinct days — a
 *    poison-pill task whose own shape keeps killing sessions, judged on
 *    its own recurrence rather than the fleet share.
 *  - Fleet machinery only. The session-pool rows describe this install's
 *    node-pool session machinery and carry no repository column, so
 *    items emit only when the backlog target's repository name is
 *    'phantom' — the same last-segment rule the sibling fleet-evidence
 *    sources apply.
 *  - Dedup is downstream. The item id hashes the cell identity — never
 *    the counts, sessions or timestamps — so a refresh re-derives the
 *    same ids and appendUserBacklogItems adds only what is new; a pool
 *    whose expiries stop simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing and the
 *    no-change escape: counts are quoted only as recorded, the bounded
 *    window and lower-bound flag are named, and the brief names the
 *    reproduction pointers plus the honest alternatives.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { SESSION_POOL_SCHEMA } from '../fleet/jobs-ledger-dialect.js';
import { readLedgerTail, ROUTER_OUTCOME_LEDGER_LIMIT, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit: one fleet cell plus the per-job cells below. */
export const SESSION_LEASE_BACKLOG_MAX_ITEMS = 6;
const SESSION_LEASE_ITEM_HARD_MAX = 25;
/** Lease-expiry finishes the fleet cell needs before the churn counts as recurring evidence. */
export const SESSION_LEASE_MIN_EXPIRIES = 3;
/** Distinct UTC days the fleet cell's evidence must span — recurring means recorded across days. */
export const SESSION_LEASE_MIN_DAYS = 2;
/**
 * The expiry finishes must be at least this share of all recorded session
 * finishes in the window — a material churn rate, so a high-volume pool's
 * rare ambiguous completions stay noise instead of work.
 */
export const SESSION_LEASE_MIN_EXPIRY_SHARE = 0.1;
/** Lease-expiry finishes one logical job needs before it reads as a poison pill. */
export const SESSION_LEASE_JOB_MIN_EXPIRIES = 2;
/** Per-job cells one call may emit, highest expiry counts first. */
export const SESSION_LEASE_JOB_MAX_ITEMS = 4;
/** The fleet's own repository label: session-pool evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded job ids are unbounded text; flatten, scrub and cap before prompt use. */
const FIELD_MAX = 120;
/** `ready:<job>:<attempt>` — the node-pool logical queue id shape ready-bridge assigns. */
const READY_JOB_ID = /^ready:(.+):(\d+)$/;

export interface SessionLeaseItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/jobs.jsonl; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Ledger override (default: <runsDir>/metrics/jobs.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default SESSION_LEASE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** One logical job's lease-expiry evidence inside the window. */
export interface SessionLeaseJobCell {
  /** Normalized logical job id (`ready:<job>:<attempt>` folds to `<job>`). */
  job: string;
  expiries: number;
  /** Sorted distinct UTC days the job lease-expired on. */
  days: string[];
}

/** What the bounded tail's session-pool rows recorded. */
export interface SessionLeaseFold {
  /** session_start rows — pool sessions opened in the window. */
  sessions: number;
  /** launch rows — tasks handed to an executor. */
  launches: number;
  /** finish rows of any outcome — the churn-share denominator. */
  finishes: number;
  /** finish rows with outcome 'lease-expiry' — sessions ending with a task unresolved. */
  expiries: number;
  /** Sorted distinct UTC days carrying a lease-expiry finish. */
  expiryDays: string[];
  /** Logical jobs with at least one lease-expiry finish, by normalized id. */
  jobs: SessionLeaseJobCell[];
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Journal-recorded ids are unbounded text; flatten, scrub and cap before prompt use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * The logical job a lease-expiry belongs to: `ready:<job>:<attempt>`
 * normalizes to `<job>` so repeated attempts of the same work pool into
 * one cell; any other recorded id stands as itself.
 */
export function sessionLeaseJobKey(jobId: string): string {
  const match = READY_JOB_ID.exec(jobId);
  return match ? match[1]! : jobId;
}

/**
 * Pure: fold jobs.jsonl text into the session-pool lease evidence.
 * Only `fleet.session-pool.v1` rows count; a row without a parseable ts
 * is skipped — evidence must be placeable inside the window, never
 * guessed — and a finish row's day comes from its own ts. A lease-expiry
 * finish without a string jobId still counts toward the fleet totals
 * but joins no job cell.
 */
export function foldSessionPoolEvents(text: string): SessionLeaseFold {
  let sessions = 0, launches = 0, finishes = 0, expiries = 0;
  const expiryDaySet = new Set<string>();
  const jobMap = new Map<string, { expiries: number; days: Set<string> }>();
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    if (row['schema'] !== SESSION_POOL_SCHEMA) continue;
    const atMs = isoMs(row['ts']);
    if (atMs === null) continue;
    const day = utcDayOf(atMs);
    const event = row['event'];
    if (event === 'session_start') sessions += 1;
    else if (event === 'launch') launches += 1;
    else if (event === 'finish') {
      finishes += 1;
      if (row['outcome'] !== 'lease-expiry') continue;
      expiries += 1;
      expiryDaySet.add(day);
      const jobId = row['jobId'];
      if (typeof jobId === 'string' && jobId.trim() !== '') {
        const key = sessionLeaseJobKey(jobId.trim());
        if (key !== '') {
          const cell = jobMap.get(key) ?? { expiries: 0, days: new Set<string>() };
          cell.expiries += 1;
          cell.days.add(day);
          jobMap.set(key, cell);
        }
      }
    }
  }
  const jobs = [...jobMap.entries()]
    .map(([job, cell]) => ({ job, expiries: cell.expiries, days: [...cell.days].sort() }))
    .sort((a, b) => b.expiries - a.expiries || a.job.localeCompare(b.job));
  return {
    sessions, launches, finishes, expiries,
    expiryDays: [...expiryDaySet].sort(),
    jobs,
  };
}

/** One cell that cleared its bars: the fleet pool or one logical job. */
export interface SessionLeaseCell {
  kind: 'pool' | 'job';
  /** Normalized job id for job cells; null for the pool cell. */
  job: string | null;
  expiries: number;
  days: string[];
  /** The fold's window totals, for prompt denominators. */
  finishes: number;
  sessions: number;
  launches: number;
  lowerBound: boolean;
}

/**
 * Pure: the cells of a fold that cleared the bars. The pool cell needs
 * the fleet bars plus the material share of recorded finishes; a job
 * cell needs its own recurrence bars. Sorted pool-first, then jobs by
 * expiry count.
 */
export function selectSessionLeaseCells(fold: SessionLeaseFold, lowerBound = false): SessionLeaseCell[] {
  const cells: SessionLeaseCell[] = [];
  const shareOk = fold.finishes > 0 && fold.expiries / fold.finishes >= SESSION_LEASE_MIN_EXPIRY_SHARE;
  if (fold.expiries >= SESSION_LEASE_MIN_EXPIRIES
    && fold.expiryDays.length >= SESSION_LEASE_MIN_DAYS
    && shareOk) {
    cells.push({
      kind: 'pool', job: null, expiries: fold.expiries, days: fold.expiryDays,
      finishes: fold.finishes, sessions: fold.sessions, launches: fold.launches, lowerBound,
    });
  }
  for (const job of fold.jobs) {
    if (job.expiries < SESSION_LEASE_JOB_MIN_EXPIRIES || job.days.length < SESSION_LEASE_MIN_DAYS) continue;
    cells.push({
      kind: 'job', job: job.job, expiries: job.expiries, days: job.days,
      finishes: fold.finishes, sessions: fold.sessions, launches: fold.launches, lowerBound,
    });
  }
  return cells;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const NO_CHANGE = 'If the window has rolled forward, lease-expiry finishes stopped recurring (host sleep and crashes settled, the pool policy or claim TTLs were retuned, sessions moved to healthier nodes, or the offending job was withdrawn), the bounded tail lost the evidence, or the cause is owner-side or pinned ops machinery — host power state, the Security-reviewed dispatcher/launcher files under contrib/mac and ~/.ashlr-runs/bin, node hardware or provider quota — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the write-only-telemetry gap is named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is the fleet.session-pool.v1 rows of metrics/jobs.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — session_start, session_rotate, launch, finish and session_stop events src/core/fleet/session-pool.ts emits through the host\'s append-only metrics fd (src/core/fleet/session-pool-host.ts `phm fleet session run --runner`), each finish carrying outcome \'completed\' or \'lease-expiry\'. A lease-expiry finish is recorded only when the pool ends with a task still in flight — abort or held() stop, a lost claim lease on renew, the task timeout, a refused completion, or an executor error — after which the claim requeues at expiry and the work can run twice. `phm fleet session <job> --json` follows one job\'s session events; until this feed the rows fed only slot-yield, lane-adapt and outcome-metrics folds — no fold turned recurring mid-task lease loss into work.';

/** What this repository owns for the pool cell: where the lease, timeout and completion paths live. */
const POOL_OWNS = 'the node-pool session machinery this repository owns: runSessionPool\'s policy and fencing in src/core/fleet/session-pool.ts (taskTimeoutMs, renewEveryMs, rotateAfterTasks/rotateAfterMs, the renew/complete/leave ports), the host wiring and node rpc verbs in src/core/fleet/session-pool-host.ts, the claim lease, expiry and completion fencing in src/core/drive/nodes/ (state.ts, index.ts), and the session runner openSessionRunner builds. A lease-expiry finish means one of those paths ended a task unresolved — find which: sessions aborted or held mid-task, claim leases lost on renew (a stalled heartbeat or an expired claim TTL), tasks outliving taskTimeoutMs, completions the authority refused (invalid result ref or a lost fencing race), or executors erroring. Check whether the recorded pattern concentrates on particular sessions, contexts or times of day before changing policy — and if the cause is host sleep, pinned ops machinery or node hardware only the owner can fix, report no-change and name the evidence.';

/** What this repository owns for a job cell: the poison-pill investigation. */
const JOB_OWNS = 'one logical queue job whose attempts keep ending in lease-expiry finishes — the task itself is the suspect. Find whether the job\'s spec outruns the pool policy (a taskTimeoutMs shorter than the work legitimately takes, requirements the session runner cannot satisfy, a result ref the authority refuses as invalid), whether its executor crashes or hangs on this job\'s shape specifically, or whether the job is simply too large for a single-slot session context and should be split at enqueue time. The queue spec and session-pool policy are this repository\'s; if the job is pinned ops work, owner-side, or was already withdrawn, report no-change and name the evidence.';

const daysText = (days: readonly string[]): string => days.slice().sort().join(', ');

function cellTitle(cell: SessionLeaseCell): string {
  return cell.kind === 'pool'
    ? 'Fleet session-pool tasks keep losing their claim lease mid-run'
    : `Session-pool job '${fieldText(cell.job ?? '')}' keeps losing its claim lease mid-run`;
}

function poolPrompt(cell: SessionLeaseCell): string {
  const share = cell.finishes > 0 ? `${Math.round((cell.expiries / cell.finishes) * 100)}%` : 'unknown';
  const bound = cell.lowerBound ? ' The jobs.jsonl tail was truncated, so every count here is a lower bound.' : '';
  return [
    `Phantom's node-pool sessions keep ending with a task unresolved — ${cell.expiries} lease-expiry finish(es) across ${cell.days.length} distinct UTC day(s) (${daysText(cell.days)}) out of ${cell.finishes} recorded session finish(es) (${share} of finishes), on ${cell.sessions} session(s) with ${cell.launches} recorded launch(es). Each expiry leaves the task's outcome ambiguous: the claim requeues at expiry and the work can run twice.`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: ${POOL_OWNS}${bound} If the window no longer reproduces the churn — ${NO_CHANGE}`,
  ].join('\n');
}

function jobPrompt(cell: SessionLeaseCell): string {
  const name = fieldText(cell.job ?? '');
  const bound = cell.lowerBound ? ' The jobs.jsonl tail was truncated, so every count here is a lower bound.' : '';
  return [
    `Phantom's session pool recorded ${cell.expiries} lease-expiry finish(es) for the same logical job — '${name}' — across ${cell.days.length} distinct UTC day(s) (${daysText(cell.days)}), inside a window of ${cell.finishes} session finish(es) on ${cell.sessions} session(s). Each expiry means an attempt ended with the claim unresolved and the work requeued; the same job failing this way repeatedly is a poison pill, not pool noise.`,
    '',
    EVIDENCE,
    '',
    `What this repository owns: ${JOB_OWNS}${bound} If the job has since completed, been withdrawn or split, or the window no longer reproduces the expiries — ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: SessionLeaseCell, repo: string): CloudBacklogItem {
  const key = cell.kind === 'pool' ? 'pool' : `job:${cell.job}`;
  const id = `fleet-sessionlease-${createHash('sha256').update(`session-lease:${key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cellTitle(cell).slice(0, MAX_TITLE_CHARS),
    prompt: cell.kind === 'pool' ? poolPrompt(cell) : jobPrompt(cell),
    area: 'session-pool',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** Backlog items for the jobs ledger's recurring session-pool lease loss. Total: any read or fold failure yields no items. */
export async function sessionLeaseBacklogItems(opts: SessionLeaseItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling jobs-ledger feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const path = opts.journalPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, ROUTER_OUTCOME_LEDGER_LIMIT);
    // A missing ledger is a clean empty source; an unreadable or non-file
    // read means evidence exists that cannot be trusted — fail closed. A
    // truncated tail still folds, lower-bound flagged.
    if (tail.state !== 'read') return [];
    const fold = foldSessionPoolEvents(tail.text);
    const cells = selectSessionLeaseCells(fold, tail.truncated === true);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SESSION_LEASE_BACKLOG_MAX_ITEMS, SESSION_LEASE_ITEM_HARD_MAX));
    const pool = cells.filter((c) => c.kind === 'pool').slice(0, 1);
    const jobs = cells.filter((c) => c.kind === 'job').slice(0, SESSION_LEASE_JOB_MAX_ITEMS);
    return [...pool, ...jobs].slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
