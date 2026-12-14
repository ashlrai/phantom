/**
 * Deterministic shadow learning from structured, chronological job metadata:
 * the draft rules above plus the jobs.jsonl fold and daemon sync that feed
 * them real fleet evidence. Candidates stay shadow records; nothing here
 * attests, promotes, or routes on them.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson } from '../authority/canonical-json.js';
import type { SkillCard } from '../types.js';
import type { MetricsJob } from './metrics-ingest.js';
import { ledgerEventName, ledgerPhase } from './empty-cause.js';
import {
  DISPATCH_EVENTS_LEDGER, isNodePoolLedgerRow, JOB_STOPS_LEDGER, ledgerEventTs,
  STUCK_JOBS_LEDGER, TERMINATION_ROW_EVENT, terminationOutcomeLedgerRows,
} from './jobs-ledger-dialect.js';
import { LEDGER_URL_KEYS } from '../metrics/loop.js';
import { readSkillCardCorpus, recordSkillCard, sanitizeSkillCard } from './skill-records.js';
import { hasRevertEvidence } from './slot-yield.js';
import {
  readLedgerTail, ROUTER_OUTCOME_LEDGER_RELATIVE, type LedgerReadState,
  type LedgerTailRead, type LedgerTailState,
} from '../router/outcomes.js';
import {
  MERGE_BISECT_TAIL_BYTES, redMasterBreakageKeys, RED_MASTER_JOURNAL_RELATIVE,
} from '../improve/merge-bisect-backlog.js';
import type { SkillNudgeSourceName, SkillNudgeSourceRead } from './skill-nudge-sources.js';

/** The source contract lives in skill-nudge-sources.ts — a leaf module so discovery feeds can name the sources without this module's graph; re-exported here for consumers. */
export { SKILL_NUDGE_SOURCE_NAMES } from './skill-nudge-sources.js';
export type { SkillNudgeSourceName, SkillNudgeSourceRead } from './skill-nudge-sources.js';

export type SkillNudgeJob = Pick<MetricsJob,
  'id' | 'lane' | 'outcome' | 'reverted' | 'retries' | 'recuts' | 'failureClass'> & {
  /**
   * Recorded red-master breakage on the standing merged verdict's PR —
   * the merge is journaled as having broken the default branch, the
   * post-merge failure mode the reverted flag cannot see (the same
   * `breakage` evidence outcome-learning counts). Absent unless proven;
   * a merged job can carry it beside `reverted` when the incident was
   * later undone too.
   */
  brokeMaster?: boolean;
};

const validId = (value: string): boolean => /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
const positiveCount = (value: number | undefined): boolean =>
  value !== undefined && Number.isSafeInteger(value) && value > 0;

/**
 * Input order is oldest first. Duplicate job ids count once; conflicting rows
 * are ignored. A recurring class needs three distinct failed jobs before
 * a successful recovery. Only merged, non-reverted, unbroken jobs seed
 * drafts — a merge the revert ledger or the red-master journal recorded
 * as not holding is not evidence the recovery worked.
 */
export function draftSkillNudges(jobs: readonly SkillNudgeJob[], ts: string): SkillCard[] {
  const byId = new Map<string, SkillNudgeJob>();
  const conflicts = new Set<string>();
  for (const job of jobs) {
    if (!validId(job.id) || !hasKnownLane(job.lane) ||
      (job.failureClass !== undefined && !validId(job.failureClass))) continue;
    const old = byId.get(job.id);
    if (old && JSON.stringify(old) !== JSON.stringify(job)) conflicts.add(job.id);
    else byId.set(job.id, job);
  }
  const seen = new Map<string, string[]>();
  const drafts = new Map<string, SkillCard>();
  for (const job of byId.values()) {
    if (conflicts.has(job.id) || !['merged', 'failed', 'empty', 'cancelled'].includes(job.outcome ?? '')) continue;
    const failureClass = job.failureClass?.toLowerCase() === 'unknown' ? undefined : job.failureClass;
    const key = JSON.stringify([job.lane, failureClass ?? null]);
    const sources = seen.get(key) ?? [];
    if (failureClass && job.outcome === 'failed') sources.push(job.id);
    seen.set(key, sources);
    if (job.outcome !== 'merged' || job.reverted === true || job.brokeMaster === true) continue;
    const retry = positiveCount(job.retries), recut = positiveCount(job.recuts);
    if (!retry && !recut && !(failureClass && sources.length >= 3)) continue;
    const trigger = failureClass
      ? `${job.lane}: recover from ${failureClass}`
      : `${job.lane}: recover after ${recut ? 'recut' : 'retry'}`;
    const steps = [
      `Inspect the structured failure classification for ${job.lane}.`,
      `Address ${failureClass ?? 'the failed attempt'} before retrying or recutting.`,
      'Run the affected verification and confirm a successful outcome before reuse.',
    ];
    const skillId = `skill.nudge.${createHash('sha256').update(JSON.stringify([trigger, steps])).digest('hex')}`;
    const old = drafts.get(skillId);
    // Keep the recovery that justified this draft even when failures fill the cap.
    const otherSources = new Set([...(old?.sourceJobIds ?? []), ...sources]);
    otherSources.delete(job.id);
    const sourceJobIds = [...[...otherSources].sort().slice(0, 15), job.id].sort();
    drafts.set(skillId, sanitizeSkillCard({
      schemaVersion: 1, skillId, revision: 1, ts,
      name: 'Draft recovery workflow', summary: trigger,
      status: 'candidate', source: 'imported', tags: ['skill-nudge', 'shadow'],
      trigger, steps,
      sourceJobIds,
      verification: { passed: false },
    }));
  }
  return [...drafts.values()].sort((a, b) => a.skillId.localeCompare(b.skillId));
}

function hasKnownLane(lane: string): boolean {
  return validId(lane) && lane.toLowerCase() !== 'unknown';
}

/**
 * The newest recorded revision per skill id — the same recency rule
 * skill-list applies (higher revision wins, timestamp breaks ties). The
 * corpus read returns every retained revision as its own row.
 */
function newestCardRevisions(cards: readonly SkillCard[]): Map<string, SkillCard> {
  const latest = new Map<string, SkillCard>();
  for (const card of cards) {
    const old = latest.get(card.skillId);
    if (!old || (card.revision !== old.revision ? card.revision > old.revision : card.ts > old.ts)) {
      latest.set(card.skillId, card);
    }
  }
  return latest;
}

/**
 * A stored card this module may refresh: still the shadow candidate it wrote
 * — candidate status, imported source, the skill-nudge tag — and untouched by
 * verification, hashing or attestation. Anything else (verified, deprecated,
 * revoked, manual, foreign or already attested) is left alone.
 */
function isRefreshableNudgeCard(card: SkillCard): boolean {
  return card.status === 'candidate'
    && card.source === 'imported'
    && card.tags?.includes('skill-nudge') === true
    && card.verification?.passed !== true
    && card.contentHash === undefined
    && card.attestation === undefined;
}

function sameJobIdSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = new Set(a ?? []);
  const right = new Set(b ?? []);
  return left.size === right.size && [...left].every(id => right.has(id));
}

/**
 * Append candidates to the existing ledger; never attest or promote them.
 * A draft whose skill id already has a card is not new — but its recorded
 * evidence is not frozen either: draftSkillNudges re-derives sourceJobIds
 * from the whole retained job history on every pass, so when the stored
 * newest revision is still the shadow candidate this module wrote and the
 * job set moved, the moved set persists as the next revision instead of
 * being dropped. `phm skills list --jobs` folds the newest revision, so the
 * per-draft outcome check keeps covering the pattern's full evidence base
 * rather than only the first drafting cohort.
 */
export function nudgeSkillsFromJobs(jobs: readonly SkillNudgeJob[], ts = new Date().toISOString()): SkillCard[] {
  const corpus = readSkillCardCorpus();
  if (corpus.sourceState === 'degraded') return [];
  const latest = newestCardRevisions(corpus.cards);
  const writes: SkillCard[] = [];
  for (const draft of draftSkillNudges(jobs, ts)) {
    const stored = latest.get(draft.skillId);
    if (stored === undefined) {
      writes.push(draft);
    } else if (isRefreshableNudgeCard(stored) && !sameJobIdSet(stored.sourceJobIds, draft.sourceJobIds)) {
      writes.push({ ...draft, revision: stored.revision + 1 });
    }
  }
  if (writes.length === 0) return [];
  recordSkillCard(writes);
  // The writer is best-effort: report only candidates actually persisted.
  const persisted = new Set(readSkillCardCorpus().cards.map(card => `${card.skillId}#${card.revision}`));
  return writes.filter(card => persisted.has(`${card.skillId}#${card.revision}`));
}

// ---------------------------------------------------------------------------
// jobs.jsonl fold (plus synthesized termination rows)
// ---------------------------------------------------------------------------
//
// One SkillNudgeJob is emitted per job id, sorted by the ledger position of
// its latest terminal outcome (or its last row while unresolved). The sync
// prepends the termination journals' synthesized rows
// (fleet/jobs-ledger-dialect.ts — watchdog reap kills and the
// stray-stop reaper's kill/ghost-close audit records, which jobs.jsonl
// never gets) ahead of the jobs tail, so a recorded jobs.jsonl verdict
// stays authoritative over synthesized evidence.
//
// Field provenance, all real ledger evidence:
//   - id/lane: job plus the last execution-side lane (queue hints and receipts
//     explicitly marked launched: false never set the lane).
//   - outcome: the latest terminal lifecycle phase on any row — the phase
//     fields (phase|state|outcome|status|result|conclusion via the shared
//     ledgerPhase accessor) are the producer convention (dispatchd
//     _vc_phase, metrics-outcomes reconciler rows inherit the published
//     row's event name, so the phase field decides, not the event). When no
//     phase field resolves, the event name itself can carry the verdict —
//     'merged'/'closed' outcome events and 'revert'/'reverted' names map the
//     same way job-outcomes reads them. With neither present, the dispatchd
//     terminal receipts resolve it the way the sibling outcome folds count
//     them: a finish row resolves failed on failure evidence (nonzero exit
//     or a recorded cause label), an empty:true finish resolves empty only
//     on the proven no_diff verdict (error/unknown stay failed), a
//     launch_failed give_up receipt resolves failed, and a publish
//     receipt resolves failed only on the station's refusal classes
//     (denied, abort_*). MERGED->merged,
//     CLOSED/FAILED/ERROR->failed, DONE-NOOP and empty-family->empty,
//     CANCELLED->cancelled, REVERT/REVERTED->merged with reverted evidence.
//     Synthesized `job_terminated` rows resolve failed the same way —
//     FAILED on the phase field, TIMEOUT through the event name — since
//     the kill/ghost-close is the job's terminal record when the jobs
//     ledger never got one.
//     PUBLISHED/OPEN, retry launch receipts and task-level words
//     (done/skipped/deferred) never resolve a job outcome.
//   - reverted: sticky per PR for named receipts and job-wide for
//     unscoped receipts. When the caller supplies the
//     standing revert keys (`revertedPrKeys`: outcome-ledger, cloud-task,
//     `fleet reverts --record`, post-merge-observation and
//     authority-ledger detections), a merged job whose standing
//     verdict row's pull URL is claimed by exactly that job and whose
//     `owner/repo#n` key stands in the set, the unambiguous-claim join
//     outcome-learning applies.
//   - brokeMaster: the parallel join on the caller's red-master breakage
//     keys (`breakagePrKeys`: the merge-bisect pipeline's recorded
//     culprit_pr set from metrics/red-master.jsonl, folded by
//     redMasterBreakageKeys). The same unambiguous claim marks the
//     standing merged verdict `brokeMaster` — the merge is recorded as
//     having broken the default branch whether it was later reverted or
//     fixed forward, the post-merge failure mode `reverted` cannot see.
//     Both flags discount the draft seed; they stay distinct evidence.
//   - retries: dispatch attempts beyond the first (launch, batch_claim, and
//     claim rows not flagged launch_dedupe — dedupe claims pair with their
//     launch and are one attempt) plus launch_failed rows whose action is
//     'retry' (bounded launch-retry receipts for attempts that never spawned).
//   - recuts: dispatch attempts preceded by an unconsumed ready recut
//     decision. Polling the admission gate does not count as execution.
//   - failureClass: the last identifier-safe classification a finish row
//     carries (failure_class, then failure_reason, then pool_error) or a
//     launch_failed/launch_terminal/termination reason, a publish
//     receipt's refusal class (denied, abort_*), reset when the known
//     lane changes. Prose reasons never qualify.
// Anything unresolved stays absent: no outcome means draftSkillNudges skips
// the row, exactly like an MetricsJob without a terminal outcome.

const LEDGER_JOB_KEYS = ['job', 'job_id', 'jobId', 'id'] as const;
const LEDGER_LANE_KEYS = ['lane', 'pool', 'arm'] as const;
const LEDGER_ACTION_KEYS = ['action'] as const;
/** A github.com pull URL in the canonical shape dispatchd and the fleet writers emit. */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;
/** Batch session ids are infrastructure and never claim a PR — the rule the sibling outcome folds apply. */
const BATCH_SESSION_PREFIX = 'RQ-BATCH-';
/** Same identifier alphabet draftSkillNudges accepts for id, lane and failureClass. */
const LEDGER_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const QUEUE_HINT_EVENTS: ReadonlySet<string> = new Set(['enqueue', 'enqueued', 'queued']);
const ATTEMPT_EVENTS: ReadonlySet<string> = new Set(['launch', 'batch_claim']);
const MERGED_PHASES: ReadonlySet<string> = new Set(['MERGED']);
const FAILED_PHASES: ReadonlySet<string> = new Set(['CLOSED', 'FAILED', 'ERROR']);
const EMPTY_PHASES: ReadonlySet<string> = new Set(['DONE-NOOP', 'EMPTY', 'EMPTY_DONE', 'SKIPPED-EMPTY', 'NOOP']);
const CANCELLED_PHASES: ReadonlySet<string> = new Set(['CANCELLED', 'CANCELED']);
const REVERT_PHASES: ReadonlySet<string> = new Set(['REVERT', 'REVERTED']);

/** The resolved outcomes draftSkillNudges consumes; queued/running stay unresolved. */
type NudgeOutcome = 'merged' | 'failed' | 'empty' | 'cancelled';

interface NudgeRecoveryEvidence {
  lane: string | null;
  attempts: number;
  retryReceipts: number;
  recuts: number;
  failureClass: string | null;
}

interface NudgeJobAccum {
  evidence: NudgeRecoveryEvidence;
  verdictEvidence: NudgeRecoveryEvidence | null;
  outcome: NudgeOutcome | undefined;
  /** Canonical PR key on the standing verdict row, when available. */
  verdictPrKey: string | null;
  reverted: boolean;
  revertedPrKeys: Set<string>;
  recutReady: boolean;
  lastLine: number;
  outcomeLine: number | null;
}

function firstString(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function rowPrKeys(row: Record<string, unknown>): Set<string> {
  const keys = new Set<string>();
  for (const field of LEDGER_URL_KEYS) {
    const url = row[field];
    const match = typeof url === 'string' ? GITHUB_PULL_URL.exec(url.trim()) : null;
    if (match !== null) keys.add(`${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${match[3]}`);
  }
  return keys;
}

/**
 * The standing key-set join: a merged job whose standing verdict row's
 * pull URL is claimed by exactly that job and whose `owner/repo#n` key
 * stands in the supplied set matches — the same unambiguous-claim rule
 * outcome-learning applies to its revert and breakage joins. The revert
 * set discounts the draft; the red-master breakage set marks the merge
 * `brokeMaster` — git-history reverts and recorded default-branch
 * breakage the jobs ledger never spelled are both evidence the merge
 * did not hold. Absent, empty or unmatched keys change nothing, and a
 * contested or foreign claim never resolves.
 */
function standingKeyJoin(
  id: string,
  acc: NudgeJobAccum,
  claims: ReadonlyMap<string, ReadonlySet<string>> | null,
  keys: ReadonlySet<string> | null | undefined,
): boolean {
  if (claims === null || keys === null || keys === undefined
    || acc.outcome !== 'merged' || acc.verdictPrKey === null) return false;
  const claimants = claims.get(acc.verdictPrKey);
  return claimants?.size === 1 && claimants.has(id) && keys.has(acc.verdictPrKey);
}

/** Event names (post-normalization, lowercase) that carry a terminal verdict with no phase field. */
const EVENT_OUTCOMES: ReadonlyMap<string, NudgeOutcome> = new Map([
  ['merged', 'merged'],
  ['closed', 'failed'],
  ['revert', 'merged'],
  ['reverted', 'merged'],
  // Synthesized termination rows (fleet/jobs-ledger-dialect.ts): the
  // watchdog reap kill and the stray-stop reaper's kill/ghost-close are
  // the job's terminal record when jobs.jsonl never got one. TIMEOUT rows
  // reach here because no phase set claims that spelling; FAILED rows
  // resolve on the phase field before the event is consulted.
  [TERMINATION_ROW_EVENT, 'failed'],
]);

/**
 * Receipt-carried terminal evidence the phase fields and event names never
 * spell — the same dispatchd verdicts the sibling outcome folds count
 * (learn/propose.ts foldOutcomes, queue/job-outcomes.ts). A solo job's only
 * terminal record when no PR publishes is its finish receipt; a launch the
 * bounded retry budget gave up on and a publish-station refusal are terminal
 * the same way. `launch_terminal` rows stay out: they fire on deferrals,
 * skips and spawn failures beside the classified receipt — queue machinery,
 * not a verdict.
 */
const FINISH_EXIT_KEYS = ['exit_code', 'exitCode'] as const;
/** Cause labels dispatchd writes only for classified failures — a recorded value is failure evidence. */
const FINISH_CAUSE_KEYS = ['failure_reason', 'failureReason', 'pool_error', 'poolError', 'failure_class', 'failureClass'] as const;
/** dispatchd's classify_empty closed vocabulary on the finish row's empty_class field. */
const EMPTY_CLASS_KEYS = ['empty_class', 'emptyClass'] as const;
const EMPTY_CLASSES: ReadonlySet<string> = new Set(['no_diff', 'error', 'unknown']);
const EMPTY_POOL_KEYS = ['pool_error', 'poolError'] as const;
/** reap-one.sh's RESULT-line fold emits this closed lowercase label shape for publish receipts. */
const PUBLISH_CLASS = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Finish-receipt failure evidence on a dispatchd `event:'finish'` row — a
 * nonzero exit status (signal kills record negative exits) or a recorded
 * classified cause. Without this check a failed_with_work finish folds to
 * nothing and the job reads pending forever, exactly the gap the sibling
 * folds already closed.
 */
function finishReceiptFailed(row: Record<string, unknown>): boolean {
  if (FINISH_EXIT_KEYS.some((key) => {
    const v = row[key];
    return typeof v === 'number' && Number.isSafeInteger(v) && v !== 0;
  })) return true;
  return firstString(row, FINISH_CAUSE_KEYS) !== null;
}

/**
 * The finish row's empty-diff verdict, mirroring dispatchd's classify_empty
 * and the sibling folds' emptyClass readers: the recorded `empty_class`
 * wins when it carries the closed vocabulary; rows written before the
 * field existed re-derive it from the row's own exit_code/pool_error
 * evidence — a pool error or nonzero exit is `error`, a clean zero exit
 * the healthy `no_diff` no-op, anything else `unknown`. Null when `empty`
 * is not the explicit true.
 */
function emptyFinishClass(row: Record<string, unknown>): 'no_diff' | 'error' | 'unknown' | null {
  if (row['empty'] !== true) return null;
  const recorded = firstString(row, EMPTY_CLASS_KEYS);
  if (recorded !== null && EMPTY_CLASSES.has(recorded)) return recorded as 'no_diff' | 'error' | 'unknown';
  let exitCode: number | null = null;
  for (const key of FINISH_EXIT_KEYS) {
    const v = row[key];
    if (typeof v === 'number' && Number.isFinite(v)) { exitCode = v; break; }
  }
  const exitIsInt = exitCode !== null && Number.isInteger(exitCode);
  if (EMPTY_POOL_KEYS.some((key) => Boolean(row[key])) || (exitIsInt && exitCode !== 0)) return 'error';
  if (exitIsInt && exitCode === 0) return 'no_diff';
  return 'unknown';
}

/**
 * Whether the row's `empty:true` flag is failure evidence: every empty
 * finish counts except the `no_diff` verdict — dispatchd's classify_empty
 * calls a clean exit-0 finish with no pool error "a legitimate no-op,
 * never a failure". The exemption lifts only the bare flag — a nonzero
 * exit or a classified cause on the same row still fails through the
 * other terms, so contradictory evidence never hides behind a no_diff
 * label.
 */
function emptyIsFailure(row: Record<string, unknown>): boolean {
  return row['empty'] === true && emptyFinishClass(row) !== 'no_diff';
}

/** The publish station's recorded refusal verdicts — `denied` and `abort_*`. */
function publishRefused(cls: string): boolean {
  return cls === 'denied' || cls.startsWith('abort_');
}

/**
 * The job's terminal outcome carried by a receipt row rather than a phase
 * field or verdict event name — checked only after both of those miss, so
 * recorded phases stay authoritative. Mirrors the sibling folds' terminal
 * set: a finish receipt resolves failed on failure evidence and empty on
 * the proven no-diff verdict; a launch_failed give_up receipt resolves
 * failed (retry receipts are transient backoff, never a verdict); a
 * publish receipt resolves failed only on the station's refusal classes —
 * `pr`/`archived`/`empty`/`unknown` stay non-outcome.
 */
function receiptOutcome(row: Record<string, unknown>, event: string): NudgeOutcome | undefined {
  if (event === 'finish') {
    if (finishReceiptFailed(row) || emptyIsFailure(row)) return 'failed';
    return row['empty'] === true ? 'empty' : undefined;
  }
  if (event === 'launch_failed') {
    return firstString(row, LEDGER_ACTION_KEYS)?.toLowerCase() === 'give_up' ? 'failed' : undefined;
  }
  if (event === 'publish') {
    const cls = row['class'];
    return typeof cls === 'string' && PUBLISH_CLASS.test(cls) && publishRefused(cls) ? 'failed' : undefined;
  }
  return undefined;
}

/**
 * The job's terminal outcome on one row: the phase fields decide first (the
 * authoritative outcome signal); when none of them names a known phase the
 * event name itself may carry the verdict, the same merged/closed mapping
 * job-outcomes applies. Revert names resolve like their phase spellings —
 * merged evidence the reverted flag then discounts. With neither present,
 * the dispatchd terminal receipts — finish failure/empty verdicts,
 * launch_failed give_up and publish-station refusals — resolve the outcome
 * the sibling folds already count.
 */
function outcomeOf(row: Record<string, unknown>): NudgeOutcome | undefined {
  const phase = ledgerPhase(row);
  if (phase !== null) {
    if (MERGED_PHASES.has(phase) || REVERT_PHASES.has(phase)) return 'merged';
    if (FAILED_PHASES.has(phase)) return 'failed';
    if (EMPTY_PHASES.has(phase)) return 'empty';
    if (CANCELLED_PHASES.has(phase)) return 'cancelled';
  }
  const event = ledgerEventName(row);
  if (event === null) return undefined;
  return EVENT_OUTCOMES.get(event) ?? receiptOutcome(row, event);
}

/** Fixed-label failure classifications only; anything else stays unknown. */
function failureClassOf(row: Record<string, unknown>, event: string | null): string | null {
  let keys: readonly string[];
  if (event === 'finish') {
    keys = ['failure_class', 'failureClass', 'failure_reason', 'failureReason', 'pool_error', 'poolError'];
  } else if (event === 'launch_failed' || event === 'launch_terminal') {
    keys = ['reason', 'class'];
  } else if (event === TERMINATION_ROW_EVENT) {
    // The synthesized termination rows' reason is the watchdog/reaper's
    // fixed classification label (reap_timeout, stuck-kill, ghost-closed) —
    // the same bounded-label rule the launch receipts apply.
    keys = ['reason', 'class'];
  } else if (event === 'publish') {
    // The publish station's refusal class is the recorded classification a
    // denied/abort receipt carries — bounded labels only, never 'pr' et al.
    const cls = row['class'];
    return typeof cls === 'string' && PUBLISH_CLASS.test(cls) && publishRefused(cls) ? cls : null;
  } else {
    return null;
  }
  for (const key of keys) {
    const value = row[key];
    if (typeof value !== 'string') continue;
    const raw = value.trim();
    if (validId(raw) && raw.toLowerCase() !== 'unknown') return raw;
  }
  return null;
}

/**
 * Fold jobs-ledger text — the jobs.jsonl tail with any synthesized
 * termination rows ahead of it — into one SkillNudgeJob per job id,
 * ordered by each job's latest terminal outcome position (last ledger
 * position for unresolved jobs). Pure; never throws; malformed lines and
 * rows without a usable job id are ignored.
 *
 * `revertedPrKeys` is the caller's standing revert set (`owner/repo#n`
 * keys, the same shape revertedPrKeys() and redMasterBreakageKeys()
 * produce): a merged job whose standing verdict PR is claimed by exactly
 * that job and stands in the set folds `reverted: true`. `breakagePrKeys`
 * is the parallel red-master breakage set: the same unambiguous claim
 * folds `brokeMaster: true` — the merge is recorded as having broken the
 * default branch, evidence the revert set cannot see. Both joins are
 * merged-verdict-only and absent, empty or unmatched keys change
 * nothing.
 */
export function skillNudgeJobsFromLedger(
  text: string, revertedPrKeys?: ReadonlySet<string> | null, nowMs = Date.now(),
  breakagePrKeys?: ReadonlySet<string> | null,
): SkillNudgeJob[] {
  const jobs = new Map<string, NudgeJobAccum>();
  const recoveryReceipts = new Set<string>();
  // PR key -> claiming job ids, collected only when the caller supplied
  // either standing key set — the same unambiguous-claim evidence pass
  // outcome-learning runs, so a contested or foreign PR never resolves.
  const claims = [revertedPrKeys, breakagePrKeys]
    .some((keys) => keys !== undefined && keys !== null && keys.size > 0)
    ? new Map<string, Set<string>>() : null;
  let lineNo = 0;
  for (const line of text.split('\n')) {
    lineNo += 1;
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      row = parsed as Record<string, unknown>;
    } catch { continue; }
    const id = firstString(row, LEDGER_JOB_KEYS);
    // Batch members have their own rows. The session wrapper and node-pool
    // attempt telemetry do not supply job-level recovery evidence.
    if (id === null || id.startsWith(BATCH_SESSION_PREFIX) || isNodePoolLedgerRow(row)) continue;
    const outcome = outcomeOf(row);
    const rowAt = ledgerEventTs(row, null);
    const terminalPhase = outcome === 'merged' ? 'MERGED' : outcome === 'failed' ? 'CLOSED' : null;
    const terminalAt = terminalPhase === null ? null : ledgerEventTs(row, terminalPhase);
    if ((rowAt !== null && rowAt > nowMs) || (terminalAt !== null && terminalAt > nowMs)) continue;
    const event = ledgerEventName(row);
    const revertAt = [row['revertedAt'], row['reverted_at']]
      .map(value => typeof value === 'string' ? Date.parse(value) : NaN)
      .find(Number.isFinite);
    const futureRevert = revertAt !== undefined && revertAt > nowMs;
    const phase = ledgerPhase(row);
    const standaloneRevert = (phase !== null && REVERT_PHASES.has(phase))
      || (outcome === 'merged' && phase !== 'MERGED' && (event === 'revert' || event === 'reverted'));
    if (futureRevert && standaloneRevert) continue;
    const executionEvidence = row['launched'] !== false;
    const dispatched = executionEvidence && ((event !== null && ATTEMPT_EVENTS.has(event))
      || (event === 'claim' && row['launch_dedupe'] !== true));
    // A replay must not move a verdict past later failures or capture
    // execution evidence recorded after the original verdict.
    const datedVerdict = outcome !== undefined && (rowAt !== null || terminalAt !== null);
    // A launch-dedupe claim is only a reservation, but its lane can still
    // contextualize a subsequent launch failure that has no lane of its own.
    const claimReservation = executionEvidence && event === 'claim' && row['launch_dedupe'] === true;
    const datedRecovery = rowAt !== null && (dispatched || claimReservation || event === 'recut_admission'
      || event === 'launch_failed' || event === 'launch_terminal' || event === 'finish');
    if (datedVerdict || datedRecovery) {
      let receipt = line.trim();
      try {
        receipt = canonicalJson(row);
      } catch {
        // Preserve exact-text deduplication for rows that cannot be canonicalized.
      }
      if (recoveryReceipts.has(receipt)) continue;
      recoveryReceipts.add(receipt);
    }
    const keys = rowPrKeys(row);
    const prKey = keys.size === 1 ? keys.values().next().value ?? null : null;
    if (claims !== null) {
      for (const key of keys) {
        const set = claims.get(key) ?? new Set<string>();
        set.add(id);
        claims.set(key, set);
      }
    }
    if (!LEDGER_ID_PATTERN.test(id)) continue;
    let acc = jobs.get(id);
    if (acc === undefined) {
      acc = {
        evidence: { lane: null, attempts: 0, retryReceipts: 0, recuts: 0, failureClass: null },
        verdictEvidence: null, outcome: undefined, verdictPrKey: null, reverted: false,
        revertedPrKeys: new Set(), recutReady: false,
        lastLine: lineNo, outcomeLine: null,
      };
      jobs.set(id, acc);
    }
    acc.lastLine = lineNo;
    if (!futureRevert && hasRevertEvidence(row)) {
      if (keys.size === 0) acc.reverted = true;
      if (prKey !== null) acc.revertedPrKeys.add(prKey);
    }
    // Once a verdict identifies a PR, a named standalone revert only adds
    // revert evidence. It does not take a new snapshot of execution evidence.
    if (standaloneRevert && (keys.size > 1
      || (prKey !== null && acc.verdictPrKey !== null))) continue;
    const evidence = acc.evidence;
    if (executionEvidence && (event === null ? outcome !== undefined : !QUEUE_HINT_EVENTS.has(event))) {
      for (const key of LEDGER_LANE_KEYS) {
        const value = row[key];
        if (typeof value !== 'string' || !hasKnownLane(value.trim())) continue;
        const lane = value.trim();
        if (evidence.lane !== null && evidence.lane !== lane) evidence.failureClass = null;
        evidence.lane = lane;
        break;
      }
    }
    if (dispatched) {
      evidence.attempts += 1;
      if (acc.recutReady) evidence.recuts += 1;
      acc.recutReady = false;
    }
    if (executionEvidence && event === 'launch_failed'
      && firstString(row, LEDGER_ACTION_KEYS)?.toLowerCase() === 'retry') {
      evidence.retryReceipts += 1;
    }
    if (event === 'recut_admission') {
      acc.recutReady = firstString(row, LEDGER_ACTION_KEYS)?.toLowerCase() === 'ready';
    }
    const failureClass = executionEvidence ? failureClassOf(row, event) : null;
    if (failureClass !== null) evidence.failureClass = failureClass;
    if (outcome !== undefined) {
      acc.recutReady = false;
      acc.verdictEvidence = { ...evidence };
      acc.outcome = outcome;
      acc.outcomeLine = lineNo;
      // The standing verdict row's own PR key is what the revert-set join
      // binds to — a later verdict of a different PR is a fresh merge era.
      acc.verdictPrKey = prKey;
    }
  }
  return [...jobs.entries()]
    .sort((a, b) => (a[1].outcomeLine ?? a[1].lastLine) - (b[1].outcomeLine ?? b[1].lastLine))
    .map(([id, acc]) => {
      const evidence = acc.verdictEvidence ?? acc.evidence;
      const retries = Math.max(0, evidence.attempts - 1) + evidence.retryReceipts;
      const reverted = acc.reverted
        || (acc.verdictPrKey !== null && acc.revertedPrKeys.has(acc.verdictPrKey))
        || standingKeyJoin(id, acc, claims, revertedPrKeys);
      const brokeMaster = standingKeyJoin(id, acc, claims, breakagePrKeys);
      return {
        id,
        lane: evidence.lane ?? 'unknown',
        ...(acc.outcome !== undefined ? { outcome: acc.outcome } : {}),
        ...(reverted ? { reverted: true } : {}),
        ...(brokeMaster ? { brokeMaster: true } : {}),
        ...(retries > 0 ? { retries } : {}),
        ...(evidence.recuts > 0 ? { recuts: evidence.recuts } : {}),
        ...(evidence.failureClass !== null ? { failureClass: evidence.failureClass } : {}),
      };
    });
}

export interface SkillNudgeSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as reward-feed). */
  runsDir?: string;
  /** Injected jobs-ledger tail text; skips the jobs.jsonl read when set. */
  jobsText?: string;
  /** Runs-root dispatch-events.log text override (tests); absent = read <runsDir>/dispatch-events.log. */
  eventsText?: string | null;
  /** Runs-queue job-stops.jsonl text override (tests); absent = read <runsDir>/queue/job-stops.jsonl. */
  stopsText?: string | null;
  /** Runs-queue stuck-jobs.jsonl text override (tests); absent = read <runsDir>/queue/stuck-jobs.jsonl. */
  ghostsText?: string | null;
  /**
   * Standing revert keys (`owner/repo#n`) the caller resolved from the
   * outcome ledger, cloud tasks, the revert-outcomes scan ledger,
   * post-merge observations and the authority ledger's revert:landed
   * evidence — the same set outcome-learning consumes. A merged job
   * whose standing verdict row's pull URL is claimed by exactly that job
   * and whose key
   * stands in the set folds as reverted; absent or unmatched keys change
   * nothing.
   */
  revertedPrKeys?: ReadonlySet<string> | null;
  /**
   * Standing red-master breakage keys (`owner/repo#n` culprit PRs from
   * <runsDir>/metrics/red-master.jsonl, the same set
   * redMasterBreakageKeys folds and learned-seat-evidence consumes). A
   * merged job whose standing verdict row's pull URL is claimed by
   * exactly that job and whose key stands in the set folds
   * `brokeMaster: true` — recorded default-branch breakage the revert
   * set cannot see, so the merge stops seeding drafts and the jobs
   * tally stops counting it held. Unset reads the journal's bounded
   * tail (MERGE_BISECT_TAIL_BYTES, the same bound the canonical fold
   * applies); an explicit set uses it verbatim; explicit null or an
   * unreadable/missing journal contributes nothing — recorded culprits
   * are never guessed.
   */
  breakagePrKeys?: ReadonlySet<string> | null;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface SkillNudgeSyncResult {
  /** Health of the jobs-ledger tail; only 'read' can fold rows. */
  state: LedgerReadState | 'error';
  jobsPath: string;
  /** True when the tail dropped older bytes — early job evidence may be out of window. */
  truncated: boolean;
  /** SkillNudgeJob rows the ledger fold produced (jobs.jsonl plus synthesized termination rows). */
  folded: number;
  /** Candidate cards nudgeSkillsFromJobs actually persisted this pass. */
  candidates: number;
  /**
   * Per-ledger read states — which of the four evidence sources the
   * fold read and what each reported (SKILL_NUDGE_SOURCE_NAMES order).
   * Present on every pass that reached a source read; absent on the
   * error path, where a pass that threw measured nothing — unknown
   * stays unknown, never a guessed 'read'.
   */
  sources?: Partial<Record<SkillNudgeSourceName, SkillNudgeSourceRead>>;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

type SourceRead =
  | { state: 'read'; truncated: boolean; text: string }
  | { state: Exclude<LedgerTailState, 'read'>; truncated: boolean; text: null };

/**
 * Read one evidence ledger for the fold. A supplied *Text override
 * reports 'read' — the evidence reached the fold by injection; an
 * explicit null override reports 'missing' — the caller asserted no
 * evidence, the same answer an absent file gives. Real reads go
 * through readLedgerTail — the shared bounded no-follow tail every
 * outcome consumer uses — so missing, unreadable and not-file stay
 * distinct instead of collapsing into the private tailText's single
 * null.
 */
async function readSource(
  supplied: string | null | undefined,
  read: () => Promise<LedgerTailRead>,
): Promise<SourceRead> {
  if (supplied !== undefined) {
    return supplied === null
      ? { state: 'missing', truncated: false, text: null }
      : { state: 'read', truncated: false, text: supplied };
  }
  const tail = await read();
  if (tail.state !== 'read') return { state: tail.state, truncated: false, text: null };
  return { state: 'read', truncated: tail.truncated, text: tail.text };
}

/**
 * Refresh shadow skill-nudge candidates from the fleet jobs ledger. Runs
 * inside the daemon's skill-nudge off-tick job on the self-improvement
 * cadence; safe to call any time. Never throws: ledger problems come back as
 * `state`, write problems as `state: 'error'`.
 */
export async function syncSkillNudgesFromJobsLedger(
  opts: SkillNudgeSyncOptions = {},
): Promise<SkillNudgeSyncResult> {
  const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  const jobsPath = join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);
  const empty = { jobsPath, truncated: false, folded: 0, candidates: 0 };
  try {
    const now = (opts.now ?? (() => new Date()))();
    const jobs = await readSource(opts.jobsText, () => readLedgerTail(jobsPath));
    const jobsSource: SkillNudgeSourceRead = { state: jobs.state, truncated: jobs.truncated };
    if (jobs.state !== 'read') return { state: jobs.state, ...empty, sources: { jobs: jobsSource } };
    if (opts.signal?.aborted) {
      return { state: 'read', ...empty, truncated: jobs.truncated, sources: { jobs: jobsSource } };
    }
    const nowMs = now.getTime();
    // Termination evidence jobs.jsonl never gets — the watchdog's reap
    // kills and the stray-stop reaper's kill/ghost-close audit rows —
    // synthesized into the same outcome-row dialect learn-propose folds.
    // They precede the jobs tail so a recorded jobs.jsonl verdict stays
    // authoritative: the fold is last-outcome-row-wins. Each read now
    // reports its own state — a dark termination journal used to fold
    // as the same null a healthy empty one gave.
    const [eventsRead, stopsRead, ghostsRead] = await Promise.all([
      readSource(opts.eventsText, () => readLedgerTail(join(runsDir, DISPATCH_EVENTS_LEDGER))),
      readSource(opts.stopsText, () => readLedgerTail(join(runsDir, JOB_STOPS_LEDGER))),
      readSource(opts.ghostsText, () => readLedgerTail(join(runsDir, STUCK_JOBS_LEDGER))),
    ]);
    // The red-master breakage join reads its own journal — the merge-bisect
    // pipeline's recorded post-merge incidents — under the same bounded
    // tail the canonical fold applies. Auxiliary join evidence like the
    // standing revert keys: a dark journal contributes nothing, never a
    // guessed set, and the read never fails the pass.
    let breakageKeys = opts.breakagePrKeys;
    if (breakageKeys === undefined) {
      try {
        const read = await readLedgerTail(join(runsDir, RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES);
        breakageKeys = read.state === 'read' ? redMasterBreakageKeys(read.text) : null;
      } catch {
        breakageKeys = null;
      }
    }
    const synthesized = terminationOutcomeLedgerRows(jobs.text, eventsRead.text, stopsRead.text, ghostsRead.text, nowMs);
    const folded = skillNudgeJobsFromLedger(
      synthesized === null ? jobs.text : `${synthesized}\n${jobs.text}`,
      opts.revertedPrKeys,
      nowMs,
      breakageKeys,
    );
    const candidates = nudgeSkillsFromJobs(folded, now.toISOString());
    return {
      state: 'read', jobsPath, truncated: jobs.truncated,
      folded: folded.length, candidates: candidates.length,
      sources: {
        jobs: jobsSource,
        dispatchEvents: { state: eventsRead.state, truncated: eventsRead.truncated },
        jobStops: { state: stopsRead.state, truncated: stopsRead.truncated },
        stuckJobs: { state: ghostsRead.state, truncated: ghostsRead.truncated },
      },
    };
  } catch (err) {
    return { state: 'error', ...empty, error: err instanceof Error ? err.message : String(err) };
  }
}
