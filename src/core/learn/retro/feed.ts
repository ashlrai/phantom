/**
 * Local evidence feed for the nightly ONE-TEAM retro — the producer half of
 * the retro-input contract (docs/architecture/context-and-self-improvement.md).
 *
 * `runNightlyRetro` reads `~/.ashlr/learn/retro-input/jobs.jsonl` and
 * `review-blocks.jsonl` once per due night, inside the state lock. This module
 * is the local producer for BOTH files, folding every durable local outcome
 * source into contract rows:
 *
 *   - jobs.jsonl merges the fleet jobs ledger tail (`<runs>/metrics/jobs.jsonl`)
 *     — plus the synthesized `job_terminated` rows the runs directory's
 *     termination journals carry for jobs killed outside the dispatch
 *     pipeline (watchdog REAP kills, stray-stop kills, ghost closes),
 *     kept only for jobs the tail never resolved to a terminal verdict —
 *     with terminal cloud and Devin task records and the outside-PR outcome
 *     journal (`<runs>/metrics/outside-pr-outcomes.jsonl` — community
 *     contributions' own merge/close/revert verdicts), so priors and lessons
 *     cover every lane that reports a durable outcome, not only fleet
 *     dispatches.
 *   - review-blocks.jsonl is produced from recorded GitHub review verdicts:
 *     the cloud tracker stores reviewDecision / changesRequested on each
 *     task at its terminal transition, and the outside-PR journal stores
 *     gh's computed reviewDecision per community PR — recorded verdicts,
 *     never review prose, become review-block rows whose bodies are bounded
 *     factual summaries. An empty file is written when no local source
 *     recorded a review block, so the file's existence means "the producer
 *     looked", not "reviews are impossible". External producers can still
 *     merge rows in; nothing is clobbered.
 *
 * THE RULES, and why:
 *   - BEST-EFFORT, NEVER FATAL. ensureNightlyInputs() swallows every error;
 *     readNightlyInputs() still decides availability exactly as before. A
 *     missing or unreadable source leaves its file untouched; an unreadable
 *     task store counts as unknown — it suppresses task-derived rows and the
 *     review file, never the fleet-ledger jobs feed.
 *   - MERGE, NEVER CLOBBER. Existing input rows are re-validated and kept by
 *     latest `updatedAt` per (repo,id); a row an external producer supplied is
 *     never dropped. Conflicting same-version rows abort the feed so the run
 *     still fails closed.
 *   - TERMINAL EVIDENCE ONLY. Only explicit terminal outcomes become jobs:
 *     MERGED/succeeded states count as `succeeded`; FAILED/CLOSED-unmerged/
 *     reverted evidence counts as `failed`; CANCELLED states count as
 *     `cancelled`. The terminal phase reads the
 *     phase|state|outcome|status|result|conclusion dialect, with 'merged'/
 *     'closed' event names resolving the same verdicts when no phase field
 *     resolves. Revert evidence is the shared `hasRevertEvidence`
 *     vocabulary — a reverted flag, a revert event or state name, or a
 *     parseable reverted_at/revertedAt stamp — and it wins over merge or
 *     success fields on the same row. Ledger-recorded reverts never
 *     appear as row fields, though: the fleet's own revert record lives
 *     in the standing revert set (`improve/reverted.ts revertedPrKeys` —
 *     outcome-ledger, cloud-task, `phm fleet reverts --record`,
 *     post-merge-observation and authority-ledger detections), which
 *     jobs.jsonl rows never carry. When the caller
 *     supplies that set, a fleet merge verdict whose own unambiguous PR
 *     claim stands in it counts `failed` too — the same join the router
 *     outcome fold, reward feed and skill nudge apply — stamped at feed
 *     time so the correction wins the latest-observation merge over the
 *     stale `succeeded` row a same-timestamp rewrite would lose. A PR
 *     claim contested by another job, or one the set does not name,
 *     changes nothing — unknown stays unknown. A synthesized
 *     `job_terminated` row resolves `failed` on its TIMEOUT/FAILED state
 *     the same way, and only reaches the fold for a job the retained tail
 *     never resolved — recorded jobs.jsonl verdicts stay authoritative.
 *     Non-terminal rows
 *     (launch, publish,
 *     running) contribute identity fields but never a status. A
 *     `task_outcome` row's `outcome` is the batch member's session word
 *     (done/skipped/failed/deferred/unreported — 'failed' means the line
 *     went back to ready.tsv), never a lifecycle verdict.
 *     DONE-NOOP/EMPTY and unknown states stay unknown — they are not
 *     emitted. Cloud/devin tasks follow the same rule, and a
 *     merged-then-reverted task is `failed` like a reverted fleet merge.
 *     Tasks superseded by a fleet PR are skipped: the carrying PR
 *     reports its own outcome (the hourly sweep's scope rule).
 *     Outside PRs follow the journal's own standing verdict on the
 *     evidence clock: a kept merge is `succeeded`, a reverted one
 *     `failed`, an unknown standing emits nothing, and a
 *     closed-unmerged row is `failed` — the same CLOSED-unmerged rule.
 *   - ATTRIBUTION MUST BE REAL. A job is emitted only with a qualified
 *     `owner/repo` and a routing arm (fleet lane/pool/arm, `model:<model>`,
 *     `cloud:<seat>` or `devin:<mode>` for task lanes; outside PRs carry
 *     `agent:<product>` or `model:<model>` from the journal's recorded
 *     attribution). Rows that cannot prove
 *     either are skipped — unknown stays unknown, never fabricated.
 *   - BOUNDED. The ledger tail read, the task scan, the merged row counts and
 *     the output byte sizes all stay inside the nightly input bounds;
 *     exceeding them aborts that file's feed rather than silently dropping
 *     deduplication evidence.
 */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { listCloudTasks } from '../../cloud/store.js';
import type { CloudTaskOutcome, CloudTaskV1 } from '../../cloud/types.js';
import { listDevinTasks } from '../../devin/store.js';
import type { DevinTaskV1 } from '../../devin/types.js';
import {
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  outsidePrStandingVerdict,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrOutcomeJournalRow,
} from '../../fleet/outside-pr-outcome-ledger.js';
import { hasRevertEvidence } from '../../fleet/slot-yield.js';
import { revertedPrKeys as resolveRevertedPrKeys } from '../../improve/reverted.js';
import { parseLedgerTs } from '../../metrics/loop.js';
import { readLedgerTail, readTerminationOutcomeRows, ROUTER_OUTCOME_LEDGER_RELATIVE } from '../../router/outcomes.js';
import { writePrivateFileAtomicallyAsync } from '../../util/private-file-write.js';
import { isRecord } from '../../util/is-record.js';
import { extractNightlyJob, extractNightlyReview } from './extract.js';
import type { NightlyJob, NightlyReview } from './nightly-types.js';
import {
  inspectNightlyDirectory,
  learnHome,
  NIGHTLY_MAX_BYTES,
  NIGHTLY_MAX_RECORDS,
  readNightlyFile,
  RETRO_ID_PATTERN,
  RETRO_REPO_PATTERN,
} from './store.js';
import { envRunsDir } from '../../fleet/dispatch-events-path.js';

const JOB_ID_KEYS = ['job', 'job_id', 'jobId', 'id'] as const;
const STATE_KEYS = ['phase', 'state', 'outcome', 'status', 'result', 'conclusion'] as const;
const EVENT_KEYS = ['event', 'type', 'kind'] as const;
/**
 * jobs.jsonl timestamp dialect: ts|timestamp|at|time|mergedAt|closedAt|
 * recordedAt|updatedAt — the same field set and order dispatchd `_vc_pick`
 * and metrics/loop accept.
 */
const TS_KEYS = ['ts', 'timestamp', 'at', 'time', 'mergedAt', 'closedAt', 'recordedAt', 'updatedAt'] as const;
const LANE_KEYS = ['lane', 'pool', 'arm'] as const;
const PLAYBOOK_KEYS = ['playbook', 'work_class'] as const;
const URL_KEYS = ['url', 'pr_url', 'prUrl', 'pr'] as const;

const PR_URL_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+\/?$/;

/**
 * The standing revert set's key shape — `owner/repo#n`, all lowercase —
 * identical to the pullRequestKey helpers outcome-learning, reward-feed,
 * skill-nudge, context-pack and pick-grade-sync each declare for the same
 * join. Kept local for the same reason: feed.ts never imports the router
 * fold's private helpers.
 */
const GITHUB_PULL_URL = /^https:\/\/github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([1-9]\d*)\/?$/i;

/** `owner/repo#n` (lowercase) for a pull URL; null when the URL is not that shape. */
function pullRequestKey(url: string): string | null {
  const match = GITHUB_PULL_URL.exec(url);
  return match ? `${match[1]}/${match[2]}#${match[3]}`.toLowerCase() : null;
}

const SUCCEEDED_STATES = new Set(['MERGED', 'SUCCEEDED', 'SUCCESS', 'PASSED']);
const FAILED_STATES = new Set(['FAILED', 'FAILURE', 'ERROR', 'CLOSED', 'TIMED_OUT', 'TIMEOUT', 'REVERTED', 'REVERT']);
const CANCELLED_STATES = new Set(['CANCELLED', 'CANCELED']);

function firstString(row: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** jobs.jsonl stamps arrive as ISO (with or without offset colon) or epoch-ms numbers. */
function ledgerTs(row: Record<string, unknown>): number | null {
  for (const key of TS_KEYS) {
    const value = row[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
    const parsed = parseLedgerTs(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

function stateOf(row: Record<string, unknown>): string {
  return (firstString(row, STATE_KEYS) ?? '').toUpperCase();
}

/**
 * Event names that carry a terminal merge verdict when no phase field
 * resolves — the 'merged'/'closed' convention job-outcomes, the router
 * outcome fold, the reward feed and the fleet yield readers share. A
 * resolved phase stays authoritative over the event name; every other
 * spelling stays unknown.
 */
const OUTCOME_EVENT_STATES: Readonly<Record<string, string>> = { merged: 'MERGED', closed: 'CLOSED' };

/** Terminal phase across the state dialect, or the event-name verdict when no phase field resolves. */
function outcomeStateOf(row: Record<string, unknown>): string {
  const state = stateOf(row);
  if (state !== '') return state;
  const event = firstString(row, EVENT_KEYS);
  return event === null ? '' : OUTCOME_EVENT_STATES[event.toLowerCase()] ?? '';
}

/**
 * The job's terminal outcome as one nightly status, or null while the job is
 * still in flight or its end state is not explicit evidence. A recorded revert
 * is a failure: the merge did not hold, so revert evidence wins over any merge
 * or success state on the same row — the shared sticky rule the router outcome
 * fold and the yield readers apply (`hasRevertEvidence`: a reverted flag, a
 * revert event/state name, or a parseable reverted_at/revertedAt stamp).
 */
function terminalStatus(row: Record<string, unknown>): NightlyJob['status'] | null {
  // task_outcome rows are batch-session bookkeeping, not lifecycle evidence:
  // their `outcome` field is the member's BRIDGE_NOTES word (done/skipped/
  // failed/deferred/unreported), where 'failed' means the line was requeued
  // to ready.tsv alone. The member's real outcome arrives on its own
  // publish/reconciler rows, so the session word never mints a job status.
  if (firstString(row, EVENT_KEYS)?.toLowerCase() === 'task_outcome') return null;
  const state = outcomeStateOf(row);
  if (hasRevertEvidence(row)) return 'failed';
  if (row['merged'] === true || SUCCEEDED_STATES.has(state)) return 'succeeded';
  if (FAILED_STATES.has(state) || row['merged'] === false || row['failed'] === true) return 'failed';
  if (CANCELLED_STATES.has(state)) return 'cancelled';
  return null;
}

/** owner/repo from the row's repo field, or proven by its GitHub PR URL. */
function repoOf(row: Record<string, unknown>): string | null {
  const repo = firstString(row, ['repo']);
  if (repo && RETRO_REPO_PATTERN.test(repo)) return repo;
  const url = firstString(row, URL_KEYS);
  const match = url ? PR_URL_PATTERN.exec(url.replace(/\/+$/, '')) : null;
  if (!match) return null;
  const derived = `${match[1]}/${match[2]}`;
  return RETRO_REPO_PATTERN.test(derived) ? derived : null;
}

/** The routing arm: lane/pool/arm first, then the model as `model:<name>` so namespaces never conflate. */
function armOf(row: Record<string, unknown>): string | null {
  for (const key of LANE_KEYS) {
    const value = firstString(row, [key]);
    if (value && RETRO_ID_PATTERN.test(value)) return value;
  }
  const model = firstString(row, ['model']);
  if (model) {
    const arm = `model:${model}`;
    if (RETRO_ID_PATTERN.test(arm)) return arm;
  }
  return null;
}

function playbookOf(row: Record<string, unknown>): string | null {
  const value = firstString(row, PLAYBOOK_KEYS);
  return value && RETRO_ID_PATTERN.test(value) ? value : null;
}

interface JobAccum {
  repo: string | null;
  arm: string | null;
  playbook: string | null;
  status: NightlyJob['status'] | null;
  at: number;
  updatedAt: string;
  /** First non-empty PR URL field on the row that set the current terminal status; null when it named none. */
  verdictUrl: string | null;
}

/**
 * Fold jobs.jsonl text into one contract row per job: the latest terminal
 * observation wins, identity fields fill from any row, and rows that cannot
 * prove repo + arm + a canonical timestamp are dropped. Pure; never throws.
 *
 * `revertedPrKeys` is the optional standing revert set (`owner/repo#n`,
 * improve/reverted.ts revertedPrKeys). When supplied, a `succeeded` job
 * whose terminal verdict row names a PR URL claimed by exactly that job
 * and standing in the set reclassifies `failed` — the merge did not hold.
 * The reclassified row is stamped at `nowMs`: the stored succeeded row
 * carries the merge row's own timestamp, and mergeLatestObservations keeps
 * the existing row on a tie, so reusing it would lose the correction
 * forever. Contested claims (a URL another job also names) and URLs the
 * set does not cover resolve nothing — the same unambiguous-claim rule
 * outcome-learning and reward-feed apply.
 */
export function foldFleetJobs(
  text: string, nowMs: number, revertedPrKeys?: ReadonlySet<string>,
): NightlyJob[] {
  const jobs = new Map<string, JobAccum>();
  const prClaims = new Map<string, Set<string>>();
  const joinReverts = revertedPrKeys !== undefined && revertedPrKeys.size > 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      row = parsed;
    } catch { continue; }
    const id = firstString(row, JOB_ID_KEYS);
    if (!id || !RETRO_ID_PATTERN.test(id)) continue;
    const at = ledgerTs(row);
    if (at === null || at > nowMs) continue;
    const claimUrl = firstString(row, URL_KEYS);
    if (claimUrl !== null) {
      const claimants = prClaims.get(claimUrl) ?? new Set<string>();
      claimants.add(id);
      prClaims.set(claimUrl, claimants);
    }
    let acc = jobs.get(id);
    if (!acc) {
      acc = { repo: null, arm: null, playbook: null, status: null, at: 0, updatedAt: '', verdictUrl: null };
      jobs.set(id, acc);
    }
    acc.repo ??= repoOf(row);
    acc.arm ??= armOf(row);
    acc.playbook ??= playbookOf(row);
    const status = terminalStatus(row);
    if (status !== null && at >= acc.at) {
      acc.status = status;
      acc.at = at;
      acc.updatedAt = new Date(at).toISOString();
      acc.verdictUrl = claimUrl;
    }
  }
  // PR URL → its single claiming job, kept only for unambiguous claims —
  // the same rule prUrlClaims in routing/outcome-learning applies, built
  // only when the caller supplied standing revert keys.
  const soleClaimant = new Map<string, string>();
  if (joinReverts) {
    for (const [url, claimants] of prClaims) {
      if (claimants.size === 1) soleClaimant.set(url, [...claimants][0]!);
    }
  }
  const out: NightlyJob[] = [];
  for (const [id, acc] of jobs) {
    if (acc.status === null || acc.repo === null || acc.arm === null || !acc.updatedAt) continue;
    let status = acc.status;
    let updatedAt = acc.updatedAt;
    if (status === 'succeeded' && acc.verdictUrl !== null && revertedPrKeys !== undefined
        && Number.isFinite(nowMs)) {
      const key = pullRequestKey(acc.verdictUrl);
      if (key !== null && revertedPrKeys.has(key) && soleClaimant.get(acc.verdictUrl) === id) {
        status = 'failed';
        updatedAt = new Date(nowMs).toISOString();
      }
    }
    out.push({ v: 1, id, repo: acc.repo, arm: acc.arm, playbook: acc.playbook, status, updatedAt });
  }
  return out.sort(byId);
}

// ---------------------------------------------------------------------------
// Cloud / Devin task stores — the second durable local outcome source.
// ---------------------------------------------------------------------------

/**
 * Wire row of `retro-input/review-blocks.jsonl` before extraction: the
 * persisted NightlyReview swaps `body` for a classified `cause`, so the feed
 * must write the input shape, never the state shape.
 */
export interface NightlyReviewInput {
  v: 1;
  id: string;
  jobId: string;
  repo: string;
  kind: 'review-block';
  updatedAt: string;
  body: string;
}

const TASK_TERMINAL_STATES = new Set(['merged', 'closed', 'failed', 'expired']);
const REVIEW_BODY_MAX = 16_384;

/** Task-store timestamps normalize to canonical ISO; unparseable or future stamps drop the row. */
function taskTimestamp(raw: unknown, nowMs: number): string | null {
  if (typeof raw !== 'string') return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms) || ms > nowMs) return null;
  return new Date(ms).toISOString();
}

function taskPlaybook(ref: { id: string } | null | undefined): string | null {
  const id = ref?.id;
  return typeof id === 'string' && RETRO_ID_PATTERN.test(id) ? id : null;
}

function byId<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The review-block body is a bounded factual summary of the recorded GitHub
 * verdict — the tracker stores the decision and counts, never review prose.
 * The wording avoids every extract.ts trigger keyword so the row classifies
 * as cause 'review', which is what a changes-requested verdict is.
 */
function reviewBlockBody(repo: string, prNumber: number | null, outcome: CloudTaskOutcome): string {
  const requests = outcome.changesRequested > 0
    ? ` with ${outcome.changesRequested} recorded change request${outcome.changesRequested === 1 ? '' : 's'}`
    : '';
  const where = prNumber !== null ? ` on ${repo}#${prNumber}` : ` on ${repo}`;
  const head = outcome.headSha ? ` at head ${outcome.headSha.slice(0, 12)}` : '';
  return `Recorded GitHub review verdict${requests}${where}${head}.`.slice(0, REVIEW_BODY_MAX);
}

/**
 * Terminal cloud tasks as nightly jobs, plus one review-block row per task
 * whose recorded outcome shows a reviewer asked for changes (the same
 * predicate the hourly retro uses). A merged-then-reverted task counts as
 * `failed`: the merge did not hold. Superseded tasks are skipped — the fleet
 * PR carrying the change reports its own outcome.
 */
export function foldCloudTasks(
  tasks: readonly CloudTaskV1[],
  nowMs: number,
): { jobs: NightlyJob[]; reviews: NightlyReviewInput[] } {
  const jobs: NightlyJob[] = [];
  const reviews: NightlyReviewInput[] = [];
  for (const task of tasks) {
    if (task.supersededBy) continue;
    if (!RETRO_ID_PATTERN.test(task.id) || !RETRO_REPO_PATTERN.test(task.repo)) continue;
    const outcome = task.outcome ?? null;
    if (TASK_TERMINAL_STATES.has(task.state)) {
      const updatedAt = taskTimestamp(task.updatedAt, nowMs);
      if (updatedAt !== null) {
        const status: NightlyJob['status'] = task.state === 'merged' && !outcome?.revertedBy ? 'succeeded' : 'failed';
        const seat = task.seat.trim();
        const arm = seat !== '' && RETRO_ID_PATTERN.test(seat) ? `cloud:${seat}` : 'cloud';
        jobs.push({ v: 1, id: task.id, repo: task.repo, arm, playbook: taskPlaybook(task.playbookRef), status, updatedAt });
      }
    }
    if (outcome !== null && (outcome.reviewDecision === 'CHANGES_REQUESTED' || outcome.changesRequested > 0)) {
      const observedAt = taskTimestamp(outcome.observedAt, nowMs);
      if (observedAt !== null) {
        reviews.push({
          v: 1, id: `cloud-review:${task.id}`, jobId: task.id, repo: task.repo,
          kind: 'review-block', updatedAt: observedAt,
          body: reviewBlockBody(task.repo, task.pr?.number ?? null, outcome),
        });
      }
    }
  }
  return { jobs: jobs.sort(byId), reviews: reviews.sort(byId) };
}

/**
 * Terminal Devin tasks as nightly jobs. Devin stores no GitHub outcome, so
 * there is no review evidence to fold — and no revert signal, so a merged
 * task stays `succeeded` (unknown stays as recorded). Devin chat sessions
 * without a PR are conversations, not deliveries, and are skipped (the
 * hourly sweep's rule).
 */
export function foldDevinTasks(tasks: readonly DevinTaskV1[], nowMs: number): NightlyJob[] {
  const jobs: NightlyJob[] = [];
  for (const task of tasks) {
    if (!TASK_TERMINAL_STATES.has(task.state) || task.supersededBy) continue;
    if (task.origin === 'chat' && !task.pr) continue;
    if (!RETRO_ID_PATTERN.test(task.id) || !RETRO_REPO_PATTERN.test(task.repo)) continue;
    const updatedAt = taskTimestamp(task.updatedAt, nowMs);
    if (updatedAt === null) continue;
    const arm = RETRO_ID_PATTERN.test(task.devinMode) ? `devin:${task.devinMode}` : 'devin';
    jobs.push({
      v: 1, id: task.id, repo: task.repo, arm,
      playbook: taskPlaybook(task.playbookRef),
      status: task.state === 'merged' ? 'succeeded' : 'failed', updatedAt,
    });
  }
  return jobs.sort(byId);
}

// ---------------------------------------------------------------------------
// Outside-PR outcome journal — community contributions' durable outcomes.
// ---------------------------------------------------------------------------

type OutsidePrReviewEvidenceT = OutsidePrOutcomeJournalRow['reviews'];

/** The latest recorded evidence for one outside PR, resolved across both journal kinds. */
interface OutsidePrEvidence {
  repo: string;
  number: number;
  agent: string | null;
  model: string | null;
  reviews: OutsidePrReviewEvidenceT;
  /** Terminal nightly status; null when a merged row's standing verdict is unknown — never guessed. */
  status: NightlyJob['status'] | null;
  atMs: number;
  iso: string;
}

/**
 * The routing arm an outside PR can prove: the recorded agent product as
 * `agent:<slug>` first — the journal's strongest attribution, matching the
 * per-agent community tallies — then the declared model label as
 * `model:<model>` when no product was recorded. Both stay inside namespaced
 * prefixes so they never conflate with fleet lane/pool/arm values; a PR
 * with neither recorded contributes no arm and is skipped.
 */
function outsidePrArm(agent: string | null, model: string | null): string | null {
  if (agent !== null) {
    const arm = `agent:${agent}`;
    if (RETRO_ID_PATTERN.test(arm)) return arm;
  }
  if (model !== null) {
    const arm = `model:${model}`;
    if (RETRO_ID_PATTERN.test(arm)) return arm;
  }
  return null;
}

/**
 * The review-block body for a recorded outside-PR changes-requested verdict —
 * a bounded factual summary of the journaled fields, worded to classify as
 * the `review` cause (no trigger vocabulary). `latest` counts the reviewers
 * whose latest review stands; it is not a change-request count.
 */
function outsidePrReviewBody(repo: string, number: number, latest: number): string {
  const reviews = latest === 1 ? '1 standing review' : `${latest} standing reviews`;
  return `Recorded GitHub review verdict CHANGES_REQUESTED on ${repo}#${number} with ${reviews}.`.slice(0, REVIEW_BODY_MAX);
}

/**
 * The outside-PR outcome journal's newest row per PR, folded into nightly
 * jobs plus one review-block per recorded changes-requested verdict — the
 * same terminal-evidence and attribution rules the task folds apply, on the
 * community contributions' own recorded verdicts.
 *
 * Resolution is per `repo#number` across BOTH kinds on the evidence clock
 * (gh's `mergedAt`/`closedAt`, never the sync's `at` receipt): a
 * close→reopen→merge lifecycle resolves to the merge, and an outcome row
 * whose standing revert verdict is 'unknown' suppresses an older closure's
 * 'failed' rather than falling back to it — the merge is the latest
 * recorded fact and its durability is honestly unproven, so no job is
 * emitted. A merged row maps through the journal's own
 * `outsidePrStandingVerdict`: 'reverted' → `failed`, 'kept' → `succeeded`,
 * 'unknown' → no job. A closed-unmerged row is `failed`, the same
 * CLOSED-unmerged verdict the fleet fold applies. Rows with unparseable or
 * future evidence stamps, an unqualified repo, or no recorded agent/model
 * are skipped — unknown stays unknown.
 *
 * A review row is emitted only alongside its job (jobId `outside-pr:<n>`
 * joins on the same [repo,id] key every other review uses), so every
 * emitted review can join; a suppressed job suppresses its review too.
 */
export function foldOutsidePrOutcomes(
  outcomes: readonly OutsidePrOutcomeJournalRow[],
  closures: readonly OutsidePrClosedJournalRow[],
  nowMs: number,
): { jobs: NightlyJob[]; reviews: NightlyReviewInput[] } {
  const evidence = new Map<string, OutsidePrEvidence>();
  const consider = (key: string, candidate: OutsidePrEvidence): void => {
    const prior = evidence.get(key);
    if (prior === undefined || candidate.atMs >= prior.atMs) evidence.set(key, candidate);
  };
  // Closures first so a same-instant merge wins the tie (`>=` keeps the later consider).
  for (const row of closures) {
    const atMs = Date.parse(row.closedAt);
    if (!Number.isFinite(atMs) || atMs > nowMs) continue;
    consider(outsidePrJournalKey(row.repo, row.number), {
      repo: row.repo, number: row.number, agent: row.agent, model: row.model,
      reviews: row.reviews, status: 'failed', atMs, iso: new Date(atMs).toISOString(),
    });
  }
  for (const row of outcomes) {
    const atMs = Date.parse(row.mergedAt);
    if (!Number.isFinite(atMs) || atMs > nowMs) continue;
    const standing = outsidePrStandingVerdict(row);
    consider(outsidePrJournalKey(row.repo, row.number), {
      repo: row.repo, number: row.number, agent: row.agent, model: row.model,
      reviews: row.reviews,
      status: standing === 'reverted' ? 'failed' : standing === 'kept' ? 'succeeded' : null,
      atMs, iso: new Date(atMs).toISOString(),
    });
  }
  const jobs: NightlyJob[] = [];
  const reviews: NightlyReviewInput[] = [];
  for (const ev of evidence.values()) {
    if (ev.status === null || !RETRO_REPO_PATTERN.test(ev.repo)) continue;
    const arm = outsidePrArm(ev.agent, ev.model);
    if (arm === null) continue;
    const id = `outside-pr:${ev.number}`;
    if (!RETRO_ID_PATTERN.test(id)) continue;
    jobs.push({ v: 1, id, repo: ev.repo, arm, playbook: null, status: ev.status, updatedAt: ev.iso });
    if (ev.reviews?.decision === 'CHANGES_REQUESTED') {
      reviews.push({
        v: 1, id: `outside-pr-review:${ev.number}`, jobId: id, repo: ev.repo,
        kind: 'review-block', updatedAt: ev.iso,
        body: outsidePrReviewBody(ev.repo, ev.number, ev.reviews.latest),
      });
    }
  }
  return { jobs: jobs.sort(byId), reviews: reviews.sort(byId) };
}

type NightlyObservation = { repo: string; id: string; updatedAt: string };

/** Latest observation per (repo,id); ties keep the existing row so inputs stay stable. */
function mergeLatestObservations<T extends NightlyObservation>(
  existing: readonly T[], incoming: readonly T[],
): T[] {
  const byKey = new Map<string, T>();
  for (const row of [...existing, ...incoming]) {
    const key = JSON.stringify([row.repo, row.id]);
    const prior = byKey.get(key);
    if (!prior || row.updatedAt > prior.updatedAt) byKey.set(key, row);
  }
  return [...byKey.values()].sort((a, b) =>
    JSON.stringify([a.repo, a.id]).localeCompare(JSON.stringify([b.repo, b.id])));
}

/**
 * True when the merge changed nothing: identical canonical rows in identical
 * order. Skipping the write preserves externally supplied file bytes and
 * avoids a pointless atomic replace every due night.
 */
function unchangedObservations<T extends NightlyObservation>(
  merged: readonly T[], existing: readonly T[],
): boolean {
  const sortedExisting = mergeLatestObservations(existing, []);
  return merged.length === sortedExisting.length &&
    merged.every((row, index) => JSON.stringify(row) === JSON.stringify(sortedExisting[index]));
}

/**
 * Read an existing nightly input JSONL file as validated rows. `existed`
 * distinguishes an absent file (the feed must create it, even when it merges
 * to zero rows) from a present one; null means unsafe/unparseable/conflicting
 * — the feed then leaves the file alone so the nightly run fails closed.
 */
async function readExistingNightlyRows<T extends NightlyObservation>(
  path: string,
  parseRow: (parsed: unknown) => T | null,
): Promise<{ rows: T[]; existed: boolean } | null> {
  let raw: string;
  try {
    raw = await readNightlyFile(path, true);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { rows: [], existed: false } : null;
  }
  const rows: T[] = [];
  const versions = new Map<string, string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let row: T | null;
    try {
      row = parseRow(JSON.parse(line) as unknown);
    } catch {
      return null;
    }
    if (row === null) return null;
    const version = JSON.stringify([[row.repo, row.id], row.updatedAt]);
    const bytes = JSON.stringify(row);
    if (versions.has(version) && versions.get(version) !== bytes) return null;
    versions.set(version, bytes);
    rows.push(row);
  }
  return { rows, existed: true };
}

function parseExistingReviewInput(parsed: unknown): NightlyReviewInput | null {
  const review: NightlyReview = extractNightlyReview(parsed);
  const body = (parsed as Record<string, unknown>)['body'];
  if (typeof body !== 'string' || body.length > REVIEW_BODY_MAX) return null;
  return {
    v: 1, id: review.id, jobId: review.jobId, repo: review.repo,
    kind: 'review-block', updatedAt: review.updatedAt, body,
  };
}

/** Merge incoming rows into an existing nightly input file and publish atomically when changed. */
async function writeMergedNightlyInput<T extends NightlyObservation>(
  path: string,
  incoming: readonly T[],
  parseRow: (parsed: unknown) => T | null,
  label: string,
): Promise<void> {
  const existing = await readExistingNightlyRows(path, parseRow);
  if (existing === null) return;
  const merged = mergeLatestObservations(existing.rows, incoming);
  if (merged.length > NIGHTLY_MAX_RECORDS || (existing.existed && unchangedObservations(merged, existing.rows))) return;
  const text = merged.length ? `${merged.map((row) => JSON.stringify(row)).join('\n')}\n` : '';
  if (Buffer.byteLength(text) > NIGHTLY_MAX_BYTES) return;
  // The nightly state lock is already held by updateNightlyState; the fence is a no-op here.
  await writePrivateFileAtomicallyAsync(
    `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    path,
    text,
    { anchorPath: homedir(), label, beforePublish: () => undefined },
  );
}

export interface NightlyFeedOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as router outcomes). */
  runsDir?: string;
  nowMs?: number;
  /** Task-store readers; default to the real cloud/devin stores. Injectable for tests. */
  cloudTasks?: () => readonly CloudTaskV1[];
  devinTasks?: () => readonly DevinTaskV1[];
  /**
   * Standing reverted-PR keys for the fleet-jobs fold — the same set
   * `improve/reverted.ts revertedPrKeys` resolves (outcome ledger, cloud
   * task `revertedBy`, `phm fleet reverts --record`, post-merge
   * observation and authority-ledger detections). Defaults
   * to that resolver; injectable for tests. A throwing or absent resolver
   * means no join — unknown stays unknown and merge rows keep their
   * recorded verdict.
   */
  revertedPrKeys?: () => ReadonlySet<string>;
}

/**
 * Task-store evidence as feed rows, or null when either store cannot be
 * read — unknown stays unknown: the caller then writes no task-derived rows
 * and leaves review-blocks.jsonl untouched rather than asserting "none".
 */
function collectTaskEvidence(
  opts: NightlyFeedOptions, nowMs: number,
): { jobs: NightlyJob[]; reviews: NightlyReviewInput[] } | null {
  try {
    const cloud = (opts.cloudTasks ?? (() => listCloudTasks()))();
    const devin = (opts.devinTasks ?? (() => listDevinTasks()))();
    const folded = foldCloudTasks(cloud, nowMs);
    return { jobs: [...folded.jobs, ...foldDevinTasks(devin, nowMs)], reviews: folded.reviews };
  } catch {
    return null;
  }
}

/**
 * The standing revert set for the fleet-jobs fold, or undefined when the
 * evidence cannot be resolved — the same fail-closed rule
 * collectTaskEvidence applies: unknown stays unknown and the fold leaves
 * merge rows at their recorded verdict rather than asserting "not
 * reverted".
 */
function collectRevertedPrKeys(opts: NightlyFeedOptions): ReadonlySet<string> | undefined {
  try {
    return (opts.revertedPrKeys ?? resolveRevertedPrKeys)();
  } catch {
    return undefined;
  }
}

/**
 * The outside-PR outcome journal as feed rows. `looked` is true only when
 * the journal tail read 'read' — a missing file means the outside-PR sync
 * never recorded evidence (not "no outcomes"), and any other state is
 * unknown, so neither counts as the producer having looked. Jobs join the
 * same jobs.jsonl feed as the fleet ledger and task stores; reviews join
 * review-blocks.jsonl under the same looked-rule the task half applies.
 * Never throws.
 */
async function collectOutsidePrEvidence(
  runsDir: string, nowMs: number,
): Promise<{ looked: boolean; jobs: NightlyJob[]; reviews: NightlyReviewInput[] }> {
  const empty = { looked: false, jobs: [] as NightlyJob[], reviews: [] as NightlyReviewInput[] };
  try {
    const tail = await readLedgerTail(outsidePrOutcomeJournalPath(runsDir), NIGHTLY_MAX_BYTES);
    if (tail.state !== 'read') return empty;
    const parsed = parseOutsidePrOutcomeJournal(tail.text, nowMs);
    const folded = foldOutsidePrOutcomes(parsed.outcomes, parsed.closures, nowMs);
    return { looked: true, jobs: folded.jobs, reviews: folded.reviews };
  } catch {
    return empty;
  }
}

/**
 * Job ids the retained jobs-ledger tail already resolves to a terminal
 * verdict — the same row gate foldFleetJobs applies (contract id shape,
 * parseable stamp at or before `nowMs`) over the same terminalStatus
 * dialect. The termination-row join uses it to keep recorded jobs.jsonl
 * outcomes authoritative: a synthesized `job_terminated` row may close a
 * job the tail left unresolved, never supersede one it resolved.
 */
function recordedVerdictJobIds(text: string, nowMs: number): Set<string> {
  const ids = new Set<string>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      row = parsed;
    } catch { continue; }
    const id = firstString(row, JOB_ID_KEYS);
    if (id === null || !RETRO_ID_PATTERN.test(id)) continue;
    const at = ledgerTs(row);
    if (at === null || at > nowMs) continue;
    if (terminalStatus(row) !== null) ids.add(id);
  }
  return ids;
}

/**
 * The jobs-ledger text the nightly fold reads: the retained tail plus the
 * synthesized `job_terminated` rows the runs directory's termination
 * journals carry — the watchdog's REAP kills, the stray-stop reaper's
 * kills and ghost closes, deaths that never reach a terminal jobs.jsonl
 * row. Every sibling outcome consumer joins the same evidence; this
 * fold's newest-stamp rule has no merge-final protection, so synthesized
 * rows are kept only for jobs the tail never resolved to a terminal
 * verdict — a recorded jobs.jsonl outcome stays authoritative, the same
 * never-override rule learnFleetOutcomes' post-pass applies. The tail
 * passes through unchanged when no journal produced a row.
 */
async function withTerminationRows(runsDir: string, jobsText: string, nowMs: number): Promise<string> {
  const synthesized = await readTerminationOutcomeRows(runsDir, jobsText, nowMs);
  if (synthesized === null) return jobsText;
  const resolved = recordedVerdictJobIds(jobsText, nowMs);
  const kept = synthesized.split('\n').filter((line) => {
    if (!line.trim()) return false;
    try {
      const row: unknown = JSON.parse(line);
      if (!isRecord(row)) return false;
      const id = firstString(row, JOB_ID_KEYS);
      return id !== null && !resolved.has(id);
    } catch {
      return false;
    }
  });
  return kept.length === 0 ? jobsText : `${kept.join('\n')}\n${jobsText}`;
}

/** Refresh retro-input/jobs.jsonl. Runs inside the nightly state lock, once per due night. */
async function feedJobsInput(
  dir: string, runsDir: string, taskJobs: readonly NightlyJob[], nowMs: number,
  revertedKeys?: ReadonlySet<string>,
): Promise<void> {
  const tail = await readLedgerTail(join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE), NIGHTLY_MAX_BYTES);
  if (tail.state !== 'read') return;
  const jobsText = await withTerminationRows(runsDir, tail.text, nowMs);
  const incoming = [...foldFleetJobs(jobsText, nowMs, revertedKeys), ...taskJobs];
  await writeMergedNightlyInput(join(dir, 'jobs.jsonl'), incoming, extractNightlyJob, 'nightly job feed');
}

/**
 * Refresh retro-input/review-blocks.jsonl from recorded task outcomes. The
 * file is written even when it merges to zero rows: its existence means the
 * local producer ran and found no recorded review blocks, which is what lets
 * a due night complete instead of staying unavailable forever.
 */
async function feedReviewsInput(
  dir: string, taskReviews: readonly NightlyReviewInput[] | null,
): Promise<void> {
  if (taskReviews === null) return;
  await writeMergedNightlyInput(join(dir, 'review-blocks.jsonl'), taskReviews, parseExistingReviewInput, 'nightly review feed');
}

/**
 * Refresh both retro-input files from local evidence. Runs inside the
 * nightly state lock, once per due night. Never throws; each file's feed is
 * independent so one bad source cannot suppress the other.
 */
export async function ensureNightlyInputs(opts: NightlyFeedOptions = {}): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now();
  const tasks = collectTaskEvidence(opts, nowMs);
  const dir = join(learnHome(), 'retro-input');
  const runsDir = opts.runsDir ?? envRunsDir();
  const revertedKeys = collectRevertedPrKeys(opts);
  const outside = await collectOutsidePrEvidence(runsDir, nowMs);
  try {
    await inspectNightlyDirectory(true, true);
    await feedJobsInput(dir, runsDir, [...(tasks?.jobs ?? []), ...outside.jobs], nowMs, revertedKeys);
  } catch {
    // Best-effort producer: readNightlyInputs() remains the availability gate.
  }
  try {
    await inspectNightlyDirectory(true, true);
    // The review file is written when at least one source proved its
    // evidence set: readable task stores or a read outside-PR journal.
    const reviews = tasks === null && !outside.looked ? null
      : [...(tasks?.reviews ?? []), ...outside.reviews];
    await feedReviewsInput(dir, reviews);
  } catch {
    // Same: an unwritable review file leaves the run unavailable, never fatal.
  }
}
