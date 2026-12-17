/**
 * jobs-ledger-dialect.ts — the lifecycle-row accessors cleanup readers share.
 *
 * metrics/jobs.jsonl is written by several producers in several dialects:
 * dispatchd rows use job/event/ts, the metrics-outcomes reconciler copies the
 * PUBLISHED row verbatim (jobId/prUrl/outcome/mergedAt + source) and may keep
 * a publish-shaped event while carrying a terminal phase, and eval/batcher
 * rows spell the same facts as type|kind, phase|state|outcome|status|
 * result|conclusion and timestamp|at|time|mergedAt|closedAt|recordedAt|
 * updatedAt. These helpers resolve one row's job id, lifecycle event,
 * timestamp and outcome state across that dialect so readers stop
 * re-implementing (and missing) the same folds. Field pickers come from
 * empty-cause.ts; the event/phase/url key sets are the canonical ones
 * metrics/loop, slot-yield and dispatchd `_vc_pick`/`_vc_event` accept.
 */
import { canonicalJson } from '../authority/canonical-json.js';
import { parseDispatchEventLine } from '../fabric/dispatch-events.js';
import { firstLedgerString, isPlainRecord, LEDGER_EVENT_KEYS, LEDGER_JOB_KEYS, LEDGER_LANE_KEYS, parseLedgerTs } from '../metrics/loop.js';
import { ledgerAtMs, ledgerEventName, ledgerPhase } from './empty-cause.js';
import { STRAY_ID_PATTERN } from './stray-slots.js';

/** Identity of a parsed Git-operation receipt, including any producer metadata. */
export function gitOperationReceiptKey(row: Record<string, unknown>, line: string): string {
  try {
    return canonicalJson(row);
  } catch {
    return line.trim();
  }
}

/** job|job_id|jobId|id — the same set empty-cause.ledgerRows folds on. */
const JOB_ID_KEYS = ['job', 'job_id', 'jobId', 'id'] as const;
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;

const pickString = (row: Record<string, unknown>, keys: readonly string[]): string | null => {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
};

/** Job id across job|job_id|jobId|id — first non-empty string. */
export function ledgerJobId(row: Record<string, unknown>): string | null {
  return pickString(row, JOB_ID_KEYS);
}

/**
 * Phases that prove a PR reached a verdict. dispatchd `_vc_event` infers an
 * 'outcome' event for eventless rows carrying one of these (and 'publish' for
 * PUBLISHED); OPEN is included so an eventless open claim still resolves.
 */
const RESOLVED_PHASES: ReadonlySet<string> = new Set(['MERGED', 'CLOSED', 'OPEN']);
/** Terminal verdicts a metrics-outcomes reconciler row may carry on a publish-shaped event. */
const TERMINAL_PHASES: ReadonlySet<string> = new Set(['MERGED', 'CLOSED']);
/** Named events whose phase is a resolved job outcome (slot-yield's set). */
const OUTCOME_EVENTS: ReadonlySet<string> = new Set(['outcome', 'result', 'resolved', 'resolution']);
/** Reconciler rows are the only publish-shaped rows allowed to carry outcome evidence. */
const RECONCILER_SOURCE = 'metrics-outcomes-reconciler';

/**
 * Lifecycle event for dialect readers: the named event|type|kind ('published'
 * folds to 'publish' via ledgerEventName), else inferred from the phase —
 * PUBLISHED reads as a publish claim and a resolved phase as a reconciled
 * outcome, the dispatchd _vc_event convention. Null for operational rows and
 * eventless rows with no phase.
 */
export function ledgerLifecycleEvent(row: Record<string, unknown>, phase: string | null): string | null {
  const named = ledgerEventName(row);
  if (named !== null) return named;
  if (phase === 'PUBLISHED') return 'publish';
  return phase !== null && RESOLVED_PHASES.has(phase) ? 'outcome' : null;
}

/**
 * First parseable stamp among ts|timestamp|at|time|mergedAt|closedAt|
 * recordedAt|updatedAt; a MERGED row prefers mergedAt and CLOSED closedAt —
 * the same terminal preference metrics/loop.eventTs applies.
 */
export function ledgerEventTs(row: Record<string, unknown>, phase: string | null): number | null {
  const preferred = phase === 'MERGED' ? 'mergedAt' : phase === 'CLOSED' ? 'closedAt' : null;
  const fields = preferred === null ? TS_KEYS : [preferred, ...TS_KEYS.filter(f => f !== preferred)];
  for (const field of fields) {
    const at = parseLedgerTs(row[field]);
    if (at !== null) return at;
  }
  return null;
}

/**
 * Node-pool producer schemas (src/core/fleet/session-pool.ts,
 * src/core/drive/nodes/runner.ts — CONTRACT.md RQ-CMP-ORG-RUNTIME-1).
 * Their rows are node-execution machinery in the jobs ledger, never the
 * dispatchd attempt dialect: `job` is the unique per-attempt id
 * (`<sessionId>:<n>` or `<jobId>:<token>`) and `jobId` the logical queue
 * id (`ready:<job>:<attempt>`), and no row carries the
 * repo/lane/model/tier assign fields outcome cells need. Attempt-dialect
 * readers must skip them rather than count them malformed — a
 * session-pool `launch` carries the dispatchd event name but none of the
 * assign fields. The router outcome fold is the exception: it consumes
 * them keyed on `jobId` (see src/core/router/outcomes.ts).
 */
export const SESSION_POOL_SCHEMA = 'fleet.session-pool.v1';
export const NODE_RUNNER_SCHEMA = 'phm-node-runner.v1';

/** True when the row was written by a node-pool producer, not dispatchd. */
export function isNodePoolLedgerRow(row: Record<string, unknown>): boolean {
  return row['schema'] === SESSION_POOL_SCHEMA || row['schema'] === NODE_RUNNER_SCHEMA;
}

/**
 * The precheck-decline receipt across the jobs-ledger event dialect. The
 * live dispatcher writes `skipped_empty` rows carrying the numeric gate
 * `code` for every precheck verdict it does not park (code 13 parks as
 * `precheck_parked` instead — a defer, never a decline); `precheck_skip`
 * is the spelling the staged candidate and pre-rename ledgers use for the
 * same declines. A `skipped_empty` row without a numeric `code` is the
 * empty gate's `reason` decline — a different signal the empty readers
 * already count — so it never joins here, and an `applied:false` dry-run
 * row records the job still launched (the same guard the skip-gate
 * readers in empty-finishes, slot-yield and router/outcomes apply).
 */
export function isPrecheckSkipRow(row: Record<string, unknown>): boolean {
  const event = ledgerEventName(row);
  if (event !== 'precheck_skip' && event !== 'skipped_empty') return false;
  if (event === 'skipped_empty' && (typeof row['code'] !== 'number' || !Number.isFinite(row['code']))) return false;
  return row['applied'] !== false;
}

/**
 * The job outcome a row resolves to, or null when it carries none. `merged:true`
 * and 'merged'/'closed' event names are verdicts on any row; outcome-bearing
 * events return their phase (an empty phase stays null so a phase-less row
 * never overwrites an earlier verdict). A resolved phase riding a
 * publish-shaped event counts only for metrics-outcomes reconciler rows —
 * batcher.project_row's convention — because a bare publish+phase row is a
 * publish claim, not lifecycle evidence.
 */
export function ledgerOutcomeState(row: Record<string, unknown>, event: string | null, phase: string | null): string | null {
  const ph = phase ?? '';
  if (row['merged'] === true || event === 'merged') return 'MERGED';
  if (event === 'closed') return ph !== '' ? ph : 'CLOSED';
  if (event !== null && OUTCOME_EVENTS.has(event)) return ph !== '' ? ph : null;
  if (event === 'publish' && row['source'] === RECONCILER_SOURCE && TERMINAL_PHASES.has(ph)) return ph;
  return null;
}

/**
 * Resolve a whole row's outcome, preferring a reconciler's terminal
 * `outcome`/`status` verdict over copied publish state (`phase`/`state`).
 * A plain publish-shaped row without the reconciler source stays null.
 */
export function ledgerRowOutcome(row: Record<string, unknown>): string | null {
  const reconciled = row['source'] === RECONCILER_SOURCE
    ? pickString(row, ['outcome', 'status'])?.toUpperCase() ?? null
    : null;
  if (reconciled !== null && TERMINAL_PHASES.has(reconciled)) return reconciled;
  const phase = reconciled ?? ledgerPhase(row);
  return ledgerOutcomeState(row, ledgerLifecycleEvent(row, phase), phase);
}

// ---------------------------------------------------------------------------
// Termination journals → outcome rows
// ---------------------------------------------------------------------------
//
// jobs.jsonl never gets a terminal row for a job the fleet kills outside
// the dispatch pipeline: dispatchd's job_watchdog reaps a job past its
// lane's runtime limit (its finish row records only `exit_code:124`, no
// state field, and the retained tail can age it out), and the stray-stop
// reaper's stopJob/closeGhost audit the kill in queue/job-stops.jsonl and
// queue/stuck-jobs.jsonl — neither writer appends to the jobs ledger. The
// folds below turn those journals into the same outcome-row dialect
// jobs.jsonl carries, so every ledger consumer sees the same evidence:
// learn/propose.ts's failure clusters fold them beside the jobs tail,
// the learned-skills consumers (fleet/skill-nudge.ts,
// fleet/skill-jobs-evidence.ts) prepend them ahead of it, every
// learnFleetOutcomes caller prepends them through
// router/outcomes.ts readTerminationOutcomeRows (or this module's
// helper synchronously, on the learned-seat path) so the fold's
// job_terminated post-pass can close the attempt the kill ended, and
// readRouterOutcomes joins the same rows ahead of its jobs tail so the
// router outcome fold's own post-pass resolves the kill as the
// recorded non-merge for jobs no verdict source resolved.
//
// Synthesized rows are marked `event:'job_terminated'` — a name no
// producer writes — so a consumer can always tell termination evidence
// the fleet recorded in a side journal from a verdict the job itself
// reached in the jobs ledger. Recorded jobs.jsonl rows stay
// authoritative: consumers place the synthesized rows ahead of the jobs
// tail so a real terminal row for the same job supersedes them.

/** The event name every synthesized termination row carries; no producer writes it. */
export const TERMINATION_ROW_EVENT = 'job_terminated';
/** The runs-ROOT dispatch-events.log — the job-verdict stream dispatchd/restock ev() appends to; never queue/dispatch-events.log, the planner's separate stream. */
export const DISPATCH_EVENTS_LEDGER = 'dispatch-events.log';
/** The stray-stop reaper's audit ledgers under <runsDir>/queue/ — fleet/job-stop.ts's JOB_STOPS_FILE and fleet/running-stuck.ts's STUCK_LEDGER file names. */
export const JOB_STOPS_LEDGER = 'queue/job-stops.jsonl';
export const STUCK_JOBS_LEDGER = 'queue/stuck-jobs.jsonl';
/** Batch session wrappers carry aggregate telemetry; members keep their own job ids. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** Job-id / lane shapes the sibling dispatch-events.log folds apply to this journal. */
const EVENT_JOB_ID = /^[A-Za-z0-9._-]{1,128}$/;
const EVENT_LANE = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;
/** The watchdog's kill verdict body: `TIMEOUT <job> lane=<lane> age=<n>s limit=<n>s` (kind REAP). */
const REAP_KILL = /^TIMEOUT (\S+) lane=(\S+) age=\d+s limit=\d+s$/;
/** The 'by' value actOnStuckJobs passes to stopJob — reaper kills, never operator stops (improve/stuck-job-backlog.ts's REAPER_STOP_BY twin). */
const REAPER_STOP_BY = 'stuck-jobs';
const TIER_KEYS = ['tier', 'size'] as const;

/**
 * Job-outcome rows the runs-root dispatch event log carries that jobs.jsonl
 * cannot: dispatchd's job_watchdog kills a job past its lane's runtime limit,
 * and the kill's finish row records only `exit_code:124` — no state field.
 * The finish receipt itself reaches outcome folds as a timeout failure on
 * its own recorded evidence, but a kill whose diff was not empty can still
 * age out of the retained tail — and a killed job cannot merge (no RESULT,
 * no publish). The `REAP TIMEOUT <job> lane=<lane> age=<age>s limit=<limit>s`
 * verdict line is the fleet's own terminal record of that failure; each
 * becomes one synthetic ledger row (`event:'job_terminated'`,
 * `state:'TIMEOUT'`, `reason:'reap_timeout'` → the timeout theme, `lane` →
 * engine, no tier → 'unknown') and flows through the same window,
 * newest-wins, merge-final and revert rules as a jobs.jsonl row.
 *
 * Every other kind stays out on purpose: DONE-NOOP and the SKIP_* verdicts
 * are admission and skip receipts — the launched:false exclusion's text twin
 * — and LAUNCH_GAVE_UP is a dispatch-infrastructure death no harness patch
 * can fix. The kill's SIGTERM/SIGKILL/escalation lines are the same decision's
 * sub-steps, not new jobs, and fail the verdict-body contract. Rows without a
 * parseable stamp or a contract-shaped job/lane are skipped.
 */
export function dispatchEventOutcomeRows(
  text: string | null,
  jobsText?: string | null,
  nowMs?: number,
): string | null {
  if (text === null) return null;
  const kills: { at: string; job: string; lane: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseDispatchEventLine(line);
    if (!parsed.ok || parsed.event.kind !== 'REAP') continue;
    const kill = REAP_KILL.exec(parsed.event.message);
    if (kill === null) continue;
    const job = kill[1]!;
    const lane = kill[2]!;
    if (!EVENT_JOB_ID.test(job) || (lane !== '?' && !EVENT_LANE.test(lane))) continue;
    kills.push({ at: parsed.event.at, job, lane });
  }
  if (kills.length === 0) return null;
  const evidence = jobsText == null ? null : terminationJobEvidence(jobsText, nowMs ?? Number.POSITIVE_INFINITY);
  const rows = kills.map((k) => {
    const ev = evidence?.get(k.job);
    const row: Record<string, unknown> = {
      ts: k.at,
      job: k.job,
      lane: k.lane !== '?' ? k.lane : (ev?.lane ?? k.lane),
      event: TERMINATION_ROW_EVENT,
      state: 'TIMEOUT',
      reason: 'reap_timeout',
    };
    if (ev?.tier != null) row['tier'] = ev.tier;
    return JSON.stringify(row);
  });
  return rows.join('\n');
}

/**
 * Lane/tier attribution for the termination journals: neither reaper
 * ledger records a lane, so the job's newest stamped jobs.jsonl row
 * supplies both — the same join improve/stuck-job-backlog.ts makes
 * through jobTimelines, kept local so tier survives too. The exclusions
 * outcome folds apply (declined launches, node-pool/session-pool
 * dialect rows, RQ-BATCH wrappers, task_outcome bookkeeping) never
 * attribute, a row without a parseable stamp cannot be ordered, and a
 * stamp after `nowMs` is skew the fold itself ignores. A
 * missing or clipped jobs ledger degrades attribution to absent —
 * engine null, tier 'unknown' — and never blocks the termination
 * evidence itself.
 */
function terminationJobEvidence(text: string | null, nowMs: number): Map<string, { lane: string | null; tier: string | null }> {
  const evidence = new Map<string, { lane: string | null; tier: string | null; at: number }>();
  for (const line of (text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(raw)) continue;
    if (raw['launched'] === false) continue;
    const id = firstLedgerString(raw, LEDGER_JOB_KEYS);
    if (id === null || id.startsWith(BATCH_SESSION_PREFIX) || isNodePoolLedgerRow(raw)) continue;
    const event = (firstLedgerString(raw, LEDGER_EVENT_KEYS) ?? '').toLowerCase();
    if (event === 'task_outcome') continue;
    const at = ledgerAtMs(raw);
    if (at === null || at > nowMs) continue;
    const prev = evidence.get(id);
    if (prev !== undefined && prev.at > at) continue;
    evidence.set(id, {
      at,
      lane: firstLedgerString(raw, LEDGER_LANE_KEYS) ?? prev?.lane ?? null,
      tier: firstLedgerString(raw, TIER_KEYS) ?? prev?.tier ?? null,
    });
  }
  const out = new Map<string, { lane: string | null; tier: string | null }>();
  for (const [id, e] of evidence) out.set(id, { lane: e.lane, tier: e.tier });
  return out;
}

/**
 * Job-outcome rows the fleet's termination journals carry that jobs.jsonl
 * cannot: a job the stray-stop reaper kills or ghost-closes never reaches
 * a terminal jobs.jsonl row — stopJob audits queue/job-stops.jsonl and
 * closeGhost audits queue/stuck-jobs.jsonl plus a run-marker .fin, and
 * neither writer appends to the jobs ledger. Without this fold a job
 * SIGKILLed past the stuck bar, or a process that died before writing
 * finish evidence, leaves no failure for outcome consumers to see.
 *
 * Only the reaper's own rows count — the same predicate
 * improve/stuck-job-backlog.ts applies: job-stops rows with
 * by:'stuck-jobs' and outcome:'stopped' (operator, mobile and desktop
 * stops are deliberate acts, not reaper evidence; refused and
 * not-running calls stopped nothing) become TIMEOUT failures — the
 * reaper's stuck bar is a hang diagnosis, so reason 'stuck-kill' themes
 * timeout like the REAP verdict's 'reap_timeout'. stuck-jobs rows with
 * action:'ghost-closed' — the pid was already gone and the run marker
 * lied until the reaper closed it — become FAILED rows reasoned
 * 'ghost-closed' (theme 'other': the journal records that the job died
 * silently, never why).
 *
 * A job appears once: the newest stamp wins inside each journal, and a
 * recorded kill stands over the ghost close that bookkeeping-follows
 * every kill for the same job — the kill is the hang diagnosis, the
 * ghost row only says the marker was cleaned up. Lane and tier join
 * from the job's newest stamped jobs.jsonl row (terminationJobEvidence);
 * unlisted jobs attribute nothing — engine null, tier 'unknown'. Rows
 * without a contract-shaped id or a parseable stamp at or before
 * `nowMs` are skipped; the window, newest-wins, merge-final and
 * revert rules stay each consumer fold's own.
 */
export function terminationOutcomeRows(
  stopsText: string | null,
  ghostsText: string | null,
  jobsText: string | null,
  nowMs: number,
): string | null {
  const kills = new Map<string, number>();
  const ghosts = new Map<string, number>();
  const note = (map: Map<string, number>, job: unknown, at: unknown): void => {
    if (typeof job !== 'string' || !STRAY_ID_PATTERN.test(job)) return;
    const atMs = parseLedgerTs(at);
    if (atMs === null || atMs > nowMs) return;
    const prev = map.get(job);
    if (prev === undefined || atMs >= prev) map.set(job, atMs);
  };
  for (const line of (stopsText ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(raw)) continue;
    if (raw['by'] !== REAPER_STOP_BY || raw['outcome'] !== 'stopped') continue;
    note(kills, raw['id'], raw['at']);
  }
  for (const line of (ghostsText ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { continue; }
    if (!isPlainRecord(raw)) continue;
    if (raw['action'] !== 'ghost-closed') continue;
    note(ghosts, raw['job'], raw['at']);
  }
  const terms = new Map<string, { atMs: number; state: string; reason: string }>();
  for (const [job, atMs] of kills) terms.set(job, { atMs, state: 'TIMEOUT', reason: 'stuck-kill' });
  for (const [job, atMs] of ghosts) {
    // A kill already standing for this job is the hang diagnosis; the
    // ghost close that follows it is the same death's marker cleanup.
    if (!kills.has(job)) terms.set(job, { atMs, state: 'FAILED', reason: 'ghost-closed' });
  }
  if (terms.size === 0) return null;
  const evidence = terminationJobEvidence(jobsText, nowMs);
  const rows = [...terms.entries()]
    .sort((a, b) => a[1].atMs - b[1].atMs || a[0].localeCompare(b[0]))
    .map(([job, term]) => {
      const ev = evidence.get(job);
      const row: Record<string, unknown> = { ts: new Date(term.atMs).toISOString(), job, event: TERMINATION_ROW_EVENT, state: term.state, reason: term.reason };
      if (ev?.lane != null) row['lane'] = ev.lane;
      if (ev?.tier != null) row['tier'] = ev.tier;
      return JSON.stringify(row);
    });
  return rows.join('\n');
}

/**
 * Every termination-journal outcome row as one jobs-ledger JSONL text —
 * the dispatch-event reap kills first, then the reaper termination rows
 * (which win same-job ties in ledger order, matching the order
 * learn/propose folds them). Null when neither journal produced a row,
 * so a caller can prepend it to the jobs.jsonl tail unchanged and real
 * ledger rows stay authoritative over synthesized evidence.
 */
export function terminationOutcomeLedgerRows(
  jobsText: string | null,
  eventsText: string | null,
  stopsText: string | null,
  ghostsText: string | null,
  nowMs: number,
): string | null {
  const parts = [
    dispatchEventOutcomeRows(eventsText, jobsText, nowMs),
    terminationOutcomeRows(stopsText, ghostsText, jobsText, nowMs),
  ].filter((text): text is string => text !== null);
  return parts.length === 0 ? null : parts.join('\n');
}
