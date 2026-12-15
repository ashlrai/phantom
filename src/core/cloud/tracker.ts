/**
 * Delivery tracker (unit C1): for active and recently closed tasks, ask GitHub for a
 * PR whose repository, head and base match the task (`gh pr list --repo <repo>
 * --head <branch> --state all`), update
 * state/pr/report, and expire tasks with no PR after CLOUD_TASK_EXPIRY_MS.
 * A failed lookup hides a previously shown PR/report while retaining its pin;
 * an unknown lookup never expires a running task or throws into callers.
 *
 * Transitions:
 *   running  → pr-open | merged | closed   (a PR appeared on the branch)
 *   pr-open  → merged | closed             (and pr/report stay current while verified)
 *   pr-open  → pr-open without visible PR (verification unavailable or changed)
 *   running  → expired                     (no PR after CLOUD_TASK_EXPIRY_MS)
 *   expired  → pr-open | merged | closed   (a late PR, within EXPIRED_WATCH_MS)
 *   closed   → pr-open                      (the same verified PR reopened within the watch window)
 *   queued | launching → failed            (a launch interrupted by a restart)
 *
 * 3.13 — superseded tasks. When the standing-pass intake (fleet/cloud-intake.ts)
 * has closed the cloud PR in favour of the ashlr-fleet App PR, the task
 * records `supersededBy` and stays `pr-open`; from then on the tracker follows
 * THAT PR instead of the (closed) cloud PR:
 *   App PR open    → pr-open  ("superseded by fleet PR #N")
 *   App PR merged  → merged   (so the backlog item is done for good — a
 *                              `closed` task would be released for another
 *                              attempt after CLOUD_BACKLOG_RETRY_MS)
 *   App PR closed  → closed   (the gates or Mason did not land it)
 * The App PR must be in the task's repo, at its canonical URL, on a fleet
 * branch (`ashlr/fleet/…`); anything else is left unchanged.
 */
import { tmpdir } from 'node:os';

import { FLEET_BRANCH_PREFIX } from '../fleet/host-merge.js';
import { projectCloudBrainMerge, projectCloudBrainRejection } from '../knowledge/wiki/brain-cloud.js';
import { defaultGitRunner } from '../verse/git-ops.js';
import { parseCloudReport } from './delivery-contract.js';
import { listCloudTasks, readCloudTask, writeCloudTask } from './store.js';
import {
  CLOUD_LAUNCH_TIMEOUT_MS,
  CLOUD_SHA1_PATTERN,
  CLOUD_TASK_EXPIRY_MS,
  isCanonicalCloudPrUrl,
  isCloudRecord,
  sameCloudRepo,
  type CloudDeliveryPin,
  type CloudTaskOutcome,
  type CloudTaskPr,
  type CloudTaskState,
  type CloudTaskV1,
} from './types.js';

/**
 * One refresh pass's outcome tallies, delivered to `CloudTrackerDeps.onPass`
 * exactly once after the sweep — the evidence the cloud-refresh pass journal
 * (src/core/improve/cloud-refresh-pass-journal.ts) records. Every field is a
 * count the pass itself measured; a pass that cannot even list the store
 * reports nothing (onPass is not called — unknown stays unknown, never zeroed).
 */
export interface CloudRefreshPassStats {
  /** Task records the store listed this pass, before watched-cohort rotation. */
  tasks: number;
  /** Watched-cohort tasks the pass attempted (the result's `checked`). */
  checked: number;
  /** Tasks whose state the pass committed (the result's `updated`). */
  updated: number;
  /**
   * `gh pr list` lookups that produced no verifiable answer — the call threw,
   * exited non-zero or returned unparseable output (PR_LOOKUP_UNAVAILABLE
   * class). Recurring across passes means the gh channel itself is degraded
   * (auth, host, API) or specific task repos are unreadable.
   */
  lookupsUnavailable: number;
  /**
   * Deliveries whose evidence stayed unverifiable — an ambiguous PR list
   * (multiple matches, or results with no exact match) or a watched pr-open
   * task whose PR vanished from GitHub (PR_UNVERIFIED class).
   */
  unverified: number;
  /**
   * Delivery pins replaced because a DIFFERENT PR now matches the task's
   * branch (PR_REPLACEMENT class) — the recorded delivery was superseded by
   * something else on the same head.
   */
  replaced: number;
  /** Task-state commits that threw — the store refused a write mid-pass. */
  writeFailed: number;
}

export interface CloudTrackerDeps {
  gh?: (args: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>;
  now?: () => Date;
  /** Monotonic clock for the GitHub sweep budget, independent of receipt dates. */
  monotonicNow?: () => number;
  /**
   * Called once per completed pass with its outcome tallies — evidence
   * capture for the pass journal, never a control path. A throwing callback
   * is swallowed: evidence must never break the sweep.
   */
  onPass?: (stats: CloudRefreshPassStats) => void;
}

const HOUR = 60 * 60 * 1000;
/**
 * `expired` only means Verse stopped waiting: the session keeps running on
 * claude.ai and may still open its PR. Expired tasks stay watched this long
 * after creation so a late delivery is not lost, then are left alone.
 */
export const EXPIRED_WATCH_MS = 48 * HOUR;
/** A verified unmerged PR can reopen; recheck it for one week after its last recorded change. */
export const CLOSED_REOPEN_WATCH_MS = 7 * 24 * HOUR;
/**
 * A task still `queued`/`launching` this long after creation was orphaned by
 * a server restart mid-launch (a live launch finishes within the checkout +
 * CLOUD_LAUNCH_TIMEOUT_MS). Left alone it would hold a concurrency slot forever.
 */
export const STALE_LAUNCH_MS = 10 * CLOUD_LAUNCH_TIMEOUT_MS;
/** Bound on gh calls per refresh; a cursor rotates through the watched tasks. */
const MAX_CHECKS_PER_REFRESH = 50;
const GH_TIMEOUT_MS = 30_000;
const GH_SWEEP_BUDGET_MS = 90_000;
// Each task may need both a PR lookup and a close-time outcome lookup.
const GH_TASK_RESERVE_MS = 2 * GH_TIMEOUT_MS;
/** A full page is uncertain: another matching PR might have been truncated. */
export const GH_PR_LIMIT = 100;

/** Production gh: argv only, bounded, never prompts (git-ops' runner and env). */
export async function defaultCloudGh(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const result = await defaultGitRunner('gh', args, { cwd: tmpdir(), timeoutMs: GH_TIMEOUT_MS, maxStdoutBytes: 2 * 1024 * 1024 });
  return { ok: result.code === 0 && !result.timedOut && !result.truncated, stdout: result.stdout, stderr: result.stderr };
}

/** 3.15: exported with the helpers below so the Devin tracker applies the SAME GitHub identity rules. */
export interface GhPr {
  number: number;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  isDraft: boolean;
  title: string;
  body: string | null;
  headRefName: string;
  baseRefName: string;
  headRepository: { name: string };
  headRepositoryOwner: { login: string };
  isCrossRepository: false;
  /** Present only when requested (`headRefOid` in --json); 40 hex or absent. */
  headRefOid?: string;
}

/** The `gh pr list --json` fields every lane's tracker requests. */
export const GH_PR_LIST_FIELDS = 'number,url,state,isDraft,title,body,headRefName,baseRefName,headRepository,headRepositoryOwner,isCrossRepository';
const GH_PR_STATES = ['OPEN', 'MERGED', 'CLOSED'] as const;

/** A malformed or full result is unknown, never evidence that a task has no PR. */
export function parseGhPrList(stdout: string): GhPr[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (!Array.isArray(value) || value.length >= GH_PR_LIMIT) return undefined;
  const parsed: GhPr[] = [];
  for (const item of value) {
    if (!isCloudRecord(item)) return undefined;
    const headRepository = item['headRepository'];
    const headRepositoryOwner = item['headRepositoryOwner'];
    if (!Number.isSafeInteger(item['number']) || (item['number'] as number) < 1
      || typeof item['url'] !== 'string'
      || !(GH_PR_STATES as readonly unknown[]).includes(item['state'])
      || typeof item['isDraft'] !== 'boolean'
      || typeof item['title'] !== 'string'
      || (item['body'] !== null && typeof item['body'] !== 'string')
      || typeof item['headRefName'] !== 'string'
      || typeof item['baseRefName'] !== 'string'
      || !isCloudRecord(headRepository) || typeof headRepository['name'] !== 'string'
      || !isCloudRecord(headRepositoryOwner) || typeof headRepositoryOwner['login'] !== 'string'
      || item['isCrossRepository'] !== false) return undefined;
    parsed.push(item as unknown as GhPr);
  }
  return parsed;
}

/** The URL and both refs must be the task's, even if gh's branch filter returned it. */
export function matchesTask(gh: GhPr, task: Pick<CloudTaskV1, 'repo' | 'branch' | 'baseBranch'>): boolean {
  const [owner, repo] = task.repo.split('/');
  return isCanonicalCloudPrUrl(gh.url, task.repo, gh.number)
    && gh.headRefName === task.branch
    && gh.baseRefName === task.baseBranch
    && gh.headRepositoryOwner.login.toLowerCase() === owner!.toLowerCase()
    && gh.headRepository.name.toLowerCase() === repo!.toLowerCase();
}

export function prFrom(gh: GhPr): CloudTaskPr {
  const state: CloudTaskPr['state'] = gh.state === 'OPEN' ? 'open' : gh.state === 'MERGED' ? 'merged' : 'closed';
  return { number: gh.number, url: gh.url, state, draft: gh.isDraft, title: gh.title.slice(0, 300) };
}

/** The `gh pr view --json` fields `parseOutcome` reads. */
const GH_PR_OUTCOME_FIELDS = 'headRefOid,mergeCommit,statusCheckRollup,reviewDecision,reviews';

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
const REVIEW_DECISIONS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED']);

/**
 * CI and review evidence from `gh pr view --json GH_PR_OUTCOME_FIELDS`.
 * Anything unreadable is null, never success: an absent rollup is 'none'
 * only when GitHub returned an empty list.
 */
export function parseOutcome(stdout: string, observedAt: string): CloudTaskOutcome | null {
  let v: unknown;
  try { v = JSON.parse(stdout); } catch { return null; }
  if (!isCloudRecord(v)) return null;
  const sha = (x: unknown) => (typeof x === 'string' && CLOUD_SHA1_PATTERN.test(x) ? x : null);
  const merge = isCloudRecord(v['mergeCommit']) ? v['mergeCommit']['oid'] : null;
  let ci: CloudTaskOutcome['ci'] = null;
  const failedChecks: string[] = [];
  const rollup = v['statusCheckRollup'];
  if (Array.isArray(rollup)) {
    let pending = false;
    for (const item of rollup) {
      if (!isCloudRecord(item)) continue;
      const name = String(item['name'] ?? item['context'] ?? '').slice(0, 120);
      const verdict = String(item['conclusion'] ?? item['state'] ?? '');
      if (FAILED.has(verdict)) { if (name && failedChecks.length < 20 && !failedChecks.includes(name)) failedChecks.push(name); continue; }
      if ((item['status'] !== undefined && item['status'] !== 'COMPLETED') || verdict === 'PENDING' || verdict === 'EXPECTED') pending = true;
    }
    ci = failedChecks.length > 0 ? 'failure' : pending ? 'pending' : rollup.length === 0 ? 'none' : 'success';
  }
  const decision = typeof v['reviewDecision'] === 'string' && REVIEW_DECISIONS.has(v['reviewDecision']) ? v['reviewDecision'] as CloudTaskOutcome['reviewDecision'] : null;
  const reviews = Array.isArray(v['reviews']) ? v['reviews'] : [];
  const changesRequested = reviews.filter((r) => isCloudRecord(r) && r['state'] === 'CHANGES_REQUESTED').length;
  return { observedAt, headSha: sha(v['headRefOid']), mergeSha: sha(merge), ci, failedChecks, reviewDecision: decision, changesRequested };
}

async function readOutcome(task: CloudTaskV1, number: number, gh: NonNullable<CloudTrackerDeps['gh']>, observedAt: string): Promise<CloudTaskOutcome | null> {
  try {
    const result = await gh(['pr', 'view', String(number), '--repo', task.repo, '--json', GH_PR_OUTCOME_FIELDS]);
    return result.ok ? parseOutcome(result.stdout, observedAt) : null;
  } catch {
    return null;
  }
}

export function stateFor(pr: CloudTaskPr): { state: CloudTaskState; reason: string } {
  if (pr.state === 'merged') return { state: 'merged', reason: `Pull request #${pr.number} was merged.` };
  if (pr.state === 'closed') return { state: 'closed', reason: `Pull request #${pr.number} was closed without merging.` };
  return { state: 'pr-open', reason: `${pr.draft ? 'Draft pull request' : 'Pull request'} #${pr.number} is open for review.` };
}

const watched = (task: CloudTaskV1, nowMs: number): boolean =>
  task.state === 'running' || task.state === 'pr-open'
  || (task.state === 'expired' && task.pr === null && nowMs - Date.parse(task.createdAt) < EXPIRED_WATCH_MS)
  || (task.state === 'closed' && task.pr?.state === 'closed' && deliveryPin(task) !== null
    && nowMs - Date.parse(task.updatedAt) < CLOSED_REOPEN_WATCH_MS);

/** Writes `next` only when the task on disk is still the one this refresh read (a launch or dismiss in between wins). */
function commit(before: CloudTaskV1, next: CloudTaskV1): boolean {
  const current = readCloudTask(before.id);
  if (!current || current.updatedAt !== before.updatedAt || current.state !== before.state) return false;
  writeCloudTask(next);
  return true;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const PR_UNVERIFIED_REASON = 'Previously recorded pull request could not be verified on GitHub.';
const PR_LOOKUP_UNAVAILABLE_REASON = 'Pull request verification is unavailable; the previously verified delivery is hidden.';
const PR_REPLACEMENT_REASON = 'A different pull request was found; the previously verified delivery is hidden.';

/** Old v1 records have no pin; carry their canonical previously shown PR forward. */
function deliveryPin(task: CloudTaskV1): CloudDeliveryPin | null {
  if (task.deliveryPin) return task.deliveryPin;
  const pr = task.pr;
  return pr && Number.isSafeInteger(pr.number) && pr.number > 0 && isCanonicalCloudPrUrl(pr.url, task.repo, pr.number)
    ? { number: pr.number, url: pr.url }
    : null;
}

/** Keep the task watched, but stop surfacing an unverified PR or its old report. */
function clearUnverifiedDelivery(task: CloudTaskV1, reason: string, onWriteFailed?: () => void): boolean {
  const pin = deliveryPin(task);
  if (task.state !== 'pr-open'
    || (task.pr === null && task.report === null && task.stateReason === reason && same(task.deliveryPin ?? null, pin))) return false;
  try {
    return commit(task, { ...task, pr: null, report: null, stateReason: reason, ...(pin ? { deliveryPin: pin } : {}) });
  } catch {
    onWriteFailed?.();
    return false;
  }
}

/** Where a superseded task stands, from the App PR's state (see the header). */
function supersededStateFor(number: number, state: 'OPEN' | 'MERGED' | 'CLOSED'): { state: CloudTaskState; reason: string } {
  if (state === 'MERGED') return { state: 'merged', reason: `Landed through the standing gates as fleet PR #${number}.` };
  if (state === 'CLOSED') return { state: 'closed', reason: `Fleet PR #${number} was closed without merging.` };
  return { state: 'pr-open', reason: `Superseded by fleet PR #${number}; it lands through the standing gates.` };
}

/**
 * Where a superseded task stands now, read from its fleet App PR — or null
 * when the answer is unreadable or foreign (the task then keeps its last
 * verified state). Shared with the Devin tracker (3.15).
 */
export async function readSupersedingState(
  task: Pick<CloudTaskV1, 'repo' | 'supersededBy'>,
  gh: NonNullable<CloudTrackerDeps['gh']>,
): Promise<{ state: CloudTaskState; reason: string } | null> {
  const by = task.supersededBy;
  if (!by) return null;
  let result: { ok: boolean; stdout: string };
  try {
    result = await gh(['pr', 'view', String(by.number), '--repo', by.repo, '--json', 'number,url,state,headRefName']);
  } catch {
    return null;
  }
  if (!result.ok) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  if (!isCloudRecord(raw)) return null;
  if (raw['number'] !== by.number
    || !sameCloudRepo(by.repo, task.repo)
    || typeof raw['url'] !== 'string' || !isCanonicalCloudPrUrl(raw['url'], task.repo, by.number)
    || typeof raw['headRefName'] !== 'string' || !raw['headRefName'].startsWith(FLEET_BRANCH_PREFIX)
    || !(GH_PR_STATES as readonly unknown[]).includes(raw['state'])) return null;
  return supersededStateFor(by.number, raw['state'] as 'OPEN' | 'MERGED' | 'CLOSED');
}

/**
 * Follow the fleet App PR that superseded the task's cloud PR. An unreadable
 * or foreign answer changes nothing (the task keeps its last verified state).
 *
 * The fleet PR's own merge/CI/review verdict is kept on `outcome` exactly as
 * the direct path keeps the cloud PR's — it describes the PR that actually
 * landed, which is what outcome consumers (improve observe-sync, retros)
 * read. The read runs on the transition into a terminal state and again
 * while a watched terminal task still has none, so a failed read retries on
 * the next refresh instead of staying unknown forever; `pr-open` clears a
 * stale verdict the same way the direct path does.
 */
async function followSupersedingPr(
  task: CloudTaskV1,
  gh: NonNullable<CloudTrackerDeps['gh']>,
  nowMs: number,
  onWriteFailed?: () => void,
): Promise<boolean> {
  const by = task.supersededBy;
  if (!by) return false;
  const next = await readSupersedingState(task, gh);
  if (!next) return false;
  const { state, reason } = next;
  const terminal = state === 'merged' || state === 'closed';
  const wantsOutcome = terminal && (state !== task.state || task.outcome === undefined);
  const outcome = wantsOutcome ? await readOutcome(task, by.number, gh, new Date(nowMs).toISOString()) : null;
  // `revertedBy` is written later by `phm improve observe`; keep it across
  // outcome refreshes rather than letting a re-read clobber the revert verdict.
  const priorRevertedBy = task.outcome?.revertedBy ?? null;
  let nextOutcome = task.outcome;
  if (outcome) nextOutcome = priorRevertedBy ? { ...outcome, revertedBy: priorRevertedBy } : outcome;
  else if (state === 'pr-open') nextOutcome = undefined;
  const changed = state !== task.state || reason !== task.stateReason
    || (nextOutcome !== undefined && !same(nextOutcome, task.outcome))
    || (nextOutcome === undefined && task.outcome !== undefined);
  if (!changed) return false;
  const patch: CloudTaskV1 = { ...task, state, stateReason: reason, failure: null };
  if (nextOutcome === undefined) delete patch.outcome;
  else patch.outcome = nextOutcome;
  try {
    return commit(task, patch);
  } catch {
    onWriteFailed?.();
    return false;
  }
}

/** A stable last-id cursor prevents the newest 50 persistent tasks from starving older tasks. */
let lastCheckedTaskId: string | null = null;
function watchedForRefresh(tasks: readonly CloudTaskV1[], nowMs: number): CloudTaskV1[] {
  const watchedTasks = tasks.filter((task) => watched(task, nowMs));
  if (watchedTasks.length === 0) return [];
  const prior = watchedTasks.findIndex((task) => task.id === lastCheckedTaskId);
  // After a process restart, the ten-minute scheduler slot selects a cohort;
  // subsequent manual refreshes advance from the last checked task.
  const start = prior >= 0 ? (prior + 1) % watchedTasks.length
    : watchedTasks.length <= MAX_CHECKS_PER_REFRESH ? 0
      : (Math.floor(nowMs / (10 * 60_000)) * MAX_CHECKS_PER_REFRESH) % watchedTasks.length;
  return Array.from({ length: Math.min(watchedTasks.length, MAX_CHECKS_PER_REFRESH) },
    (_, index) => watchedTasks[(start + index) % watchedTasks.length]!);
}

export async function refreshCloudTasks(deps: CloudTrackerDeps = {}): Promise<{ checked: number; updated: number }> {
  const gh = deps.gh ?? defaultCloudGh;
  const nowMs = (deps.now ?? (() => new Date()))().getTime();
  const monotonicNow = deps.monotonicNow ?? (() => performance.now());
  const sweepDeadline = monotonicNow() + GH_SWEEP_BUDGET_MS;
  let checked = 0;
  let updated = 0;
  let tasks: CloudTaskV1[];
  try {
    // The store already reads every task before applying its default 500-item
    // presentation cap. Rotate across the full watched set, not just that cap.
    tasks = listCloudTasks(Number.MAX_SAFE_INTEGER);
  } catch {
    // The pass measured nothing — onPass stays uncalled so the journal records
    // unknown tallies rather than a fabricated zero sweep.
    return { checked, updated };
  }

  // Per-pass outcome tallies for deps.onPass (the cloud-refresh pass journal's
  // evidence). Failure classes mirror the stateReason constants below: a
  // lookup that produced no verifiable answer, an ambiguous or vanished
  // delivery, a replaced pin, and a commit that threw.
  const stats: CloudRefreshPassStats = {
    tasks: tasks.length, checked: 0, updated: 0,
    lookupsUnavailable: 0, unverified: 0, replaced: 0, writeFailed: 0,
  };
  const noteWriteFailed = (): void => { stats.writeFailed += 1; };

  for (const task of tasks) {
    if ((task.state === 'queued' || task.state === 'launching') && nowMs - Date.parse(task.createdAt) > STALE_LAUNCH_MS) {
      try {
        if (commit(task, { ...task, state: 'failed', failure: 'unknown', stateReason: 'The launch was interrupted before a cloud session started.' })) updated += 1;
      } catch {
        stats.writeFailed += 1;
      }
    }
  }

  for (const task of watchedForRefresh(tasks, nowMs)) {
    // Deferral is not a lookup failure. Preserve the task untouched and resume
    // from the last attempted task, not the end of the preselected cohort.
    if (monotonicNow() + GH_TASK_RESERVE_MS > sweepDeadline) break;
    lastCheckedTaskId = task.id;
    checked += 1;
    if (task.supersededBy) {
      if (await followSupersedingPr(task, gh, nowMs, noteWriteFailed)) updated += 1;
      continue;
    }
    let result: { ok: boolean; stdout: string; stderr: string };
    try {
      result = await gh(['pr', 'list', '--repo', task.repo, '--head', task.branch, '--state', 'all',
        '--json', GH_PR_LIST_FIELDS,
        '--limit', String(GH_PR_LIMIT)]);
    } catch {
      stats.lookupsUnavailable += 1;
      if (clearUnverifiedDelivery(task, PR_LOOKUP_UNAVAILABLE_REASON, noteWriteFailed)) updated += 1;
      continue;
    }
    if (!result.ok) {
      stats.lookupsUnavailable += 1;
      if (clearUnverifiedDelivery(task, PR_LOOKUP_UNAVAILABLE_REASON, noteWriteFailed)) updated += 1;
      continue;
    }
    const results = parseGhPrList(result.stdout);
    if (results === undefined) {
      stats.lookupsUnavailable += 1;
      if (clearUnverifiedDelivery(task, PR_LOOKUP_UNAVAILABLE_REASON, noteWriteFailed)) updated += 1;
      continue;
    }
    const matches = results.filter((pr) => matchesTask(pr, task));
    // A non-empty result with no exact match is an ambiguous lookup, not
    // evidence that the cloud session failed to deliver a PR.
    if (matches.length > 1 || (results.length > 0 && matches.length === 0)) {
      stats.unverified += 1;
      if (clearUnverifiedDelivery(task, PR_UNVERIFIED_REASON, noteWriteFailed)) updated += 1;
      continue;
    }
    const ghPr = matches[0];

    let next: CloudTaskV1 | null = null;
    if (ghPr) {
      const pr = prFrom(ghPr);
      const pin = deliveryPin(task);
      if (pin && (pin.number !== pr.number || pin.url.toLowerCase() !== pr.url.toLowerCase())) {
        stats.replaced += 1;
        if (clearUnverifiedDelivery(task, PR_REPLACEMENT_REASON, noteWriteFailed)) updated += 1;
        continue;
      }
      const { state, reason } = stateFor(pr);
      // The report is a claim in the PR's current body. A removed or changed
      // body cannot keep an earlier self-report visible as current evidence.
      const report = parseCloudReport(ghPr.body);
      if (state !== task.state || !same(pr, task.pr) || !same(report, task.report) || reason !== task.stateReason) {
        next = { ...task, state, pr, report, deliveryPin: pin ?? { number: pr.number, url: pr.url }, stateReason: reason, failure: null };
        // The one moment the run's CI and review verdict is final: keep it as
        // evidence for retros and the lessons trial. A failed read leaves it absent.
        if ((state === 'merged' || state === 'closed') && state !== task.state) {
          const outcome = await readOutcome(task, pr.number, gh, new Date(nowMs).toISOString());
          if (outcome) next.outcome = outcome;
          else delete next.outcome;
        } else if (state === 'pr-open') {
          // Reopened: the close-time verdict no longer describes this PR.
          delete next.outcome;
        }
      } else if (!task.deliveryPin) {
        next = { ...task, deliveryPin: pin ?? { number: pr.number, url: pr.url } };
      }
    } else if (task.state === 'running' && nowMs - Date.parse(task.launchedAt ?? task.createdAt) > CLOUD_TASK_EXPIRY_MS) {
      next = { ...task, state: 'expired', stateReason: `No pull request arrived within ${Math.round(CLOUD_TASK_EXPIRY_MS / HOUR)} hours. The session link still works.` };
    } else if (task.state === 'pr-open') {
      stats.unverified += 1;
      if (clearUnverifiedDelivery(task, PR_UNVERIFIED_REASON, noteWriteFailed)) updated += 1;
      continue;
    }
    if (!next) continue;
    try {
      if (commit(task, next)) {
        updated += 1;
        const sha = next.outcome?.mergeSha;
        if (task.state !== 'merged' && next.state === 'merged' && ghPr && sha) {
          await projectCloudBrainMerge(task.repo, ghPr.number, sha).catch(() => undefined);
        }
        const head = next.outcome?.headSha;
        if (task.state !== 'closed' && next.state === 'closed' && ghPr && head) {
          await projectCloudBrainRejection(task.repo, ghPr.number, head, task.baseBranch, next.outcome?.failedChecks ?? [])
            .catch(() => undefined);
        }
      }
    } catch {
      stats.writeFailed += 1;
    }
  }
  stats.checked = checked;
  stats.updated = updated;
  try {
    deps.onPass?.(stats);
  } catch { /* evidence capture must never break the sweep */ }
  return { checked, updated };
}
