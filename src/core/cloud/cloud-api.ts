/**
 * Cloud lane HTTP module (3.11, unit C2) — mounted as 'cloud' in verse-api.ts.
 *
 *   GET  /api/verse/cloud                     → CloudOverviewResponse
 *   POST /api/verse/cloud/launch              CloudLaunchRequest → CloudLaunchResponse
 *                                              (200 launched; 409 refused or failed, same body)
 *   POST /api/verse/cloud/budget              CloudBudgetUpdate → CloudBudgetView
 *   POST /api/verse/cloud/refresh             {} → { checked, updated }
 *   POST /api/verse/cloud/improve             CloudImproveRequest → CloudImproveResponse
 *   POST /api/verse/cloud/tasks/<id>/dismiss  {} → { ok: true, task }
 *   GET  /api/verse/cloud/previews            → CloudPrPreviewsResponse (pr-preview.ts)
 *   POST /api/verse/cloud/tasks/<id>/land           { headSha } → { ok: true, task, message }
 *   POST /api/verse/cloud/tasks/<id>/close          { headSha, reason? } → { ok: true, task, message }
 *   POST /api/verse/cloud/tasks/<id>/update-branch  { headSha } → { ok: true, task, message }
 *                                              (409 refused / moved, 502 GitHub unreachable; body { error })
 *
 * Posture matches every Verse module (budget-api.ts): GETs sit behind the
 * read-session boundary in server.ts; every POST is 404 unless the server
 * allows dispatch, then the constant-time mutation token + JSON Content-Type
 * gate, then a bounded body. Bodies and queries are STRICT — an unknown key
 * is a 400 with a plain sentence, never ignored. Every response goes through
 * sendJson() → sanitizePublicJson() (home → `~`, secret-shaped text
 * scrubbed); errors from the service are never forwarded verbatim, because
 * their messages can carry checkout paths.
 *
 * NOTHING HERE MERGES ON ITS OWN. Dismiss only marks the local task record
 * `closed`, and refresh is the tracker's read-only `gh pr list`. The three
 * triage routes (3.13) act on GitHub only when the operator asks, with the
 * mutation token, on the exact head SHA they saw (pr-actions.ts).
 *
 * Also owned here (spec C2):
 *   - the BACKGROUND SCHEDULER, started on this module's first load (never
 *     under a test runner; ASHLR_CLOUD_AUTO=0 turns it off): refresh every
 *     10 min, self-improvement 2 min after start and then hourly — each
 *     improve tick first registers unclosed metric-bearing backlog PRs into
 *     the outcome ledger (improve/backlog-sync.ts) so leverage ranking sees them;
 *   - the Needs-you producer `needsYouItems()` that activity-api.ts merges:
 *     PR-open tasks ("ready for review") and launches that failed in the last
 *     24 h. Pure and served from a cache refreshed off the caller's stack. A
 *     PR-open item carries the gates' preview of its PR (pr-preview.ts) and,
 *     once previewed, Land / Close / Update branch.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { ApiModule } from '../verse/api-modules.js';
import type { VerseApiContext } from '../verse/verse-api.js';
import { passesMutationGate, readBody, sendJson } from '../web/api-http-helpers.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  isNeedsYouItem,
  NEEDS_YOU_DETAIL_MAX,
  NEEDS_YOU_TITLE_MAX,
  type NeedsYouAction,
  type NeedsYouItem,
} from '../verse/workbench-types.js';
import { cloudBudgetView } from './budget.js';
import { cloudOverview, launchCloudTask, runSelfImprove } from './service.js';
import { listCloudTasks, readCloudTask, updateCloudBudget, writeCloudTask } from './store.js';
import { refreshCloudTasks, type CloudRefreshPassStats } from './tracker.js';
import {
  cachedCloudPrPreviews,
  closeCloudPr,
  cloudPrPreviewsStale,
  HEAD_SHA_PATTERN,
  landCloudPr,
  normalizeCloseReason,
  refreshCloudPrPreviews,
  updateCloudPrBranch,
  type CloudPrActionDeps,
  type CloudPrActionResult,
} from './pr-actions.js';
import { VERSE_CLOUD_PREVIEWS_PATH, type CloudPrPreview, type CloudPrPreviewsResponse } from './pr-preview.js';
import {
  CLOUD_IMPROVE_MAX_COUNT,
  CLOUD_REPO_PATTERN,
  CLOUD_TASK_ID_PATTERN,
  VERSE_CLOUD_BUDGET_PATH,
  VERSE_CLOUD_IMPROVE_PATH,
  VERSE_CLOUD_LAUNCH_PATH,
  VERSE_CLOUD_PATH,
  VERSE_CLOUD_REFRESH_PATH,
  VERSE_CLOUD_TASKS_PATH,
  clipCloudText,
  flattenControlWhitespace,
  isCloudRecord,
  isValidIsoTimestamp,
  type CloudBudgetUpdate,
  type CloudBudgetV1,
  type CloudImproveResponse,
  type CloudLaunchRequest,
  type CloudTaskV1,
} from './types.js';
import {
  appendMeasurementSyncPass,
  appendObservationSyncPass,
  appendOutcomeSyncPassError,
  appendRegistrationSyncPass,
} from '../improve/outcome-sync-pass-journal.js';
import {
  appendBetScoreSyncPass,
  appendCiMetricsSyncPass,
  appendLoopReportSyncPass,
  appendProposalPrSyncPass,
  appendScheduledSyncPassError,
} from '../improve/scheduled-sync-pass-journal.js';
import {
  appendImproveLaunchPass,
  appendImproveLaunchPassError,
} from '../improve/improve-launch-pass-journal.js';
import {
  appendRevertSyncPass,
  appendRevertSyncPassError,
} from '../improve/revert-sync-pass-journal.js';
import {
  appendOutsidePrSyncPass,
  appendOutsidePrSyncPassError,
} from '../improve/outside-pr-sync-pass-journal.js';

// ---------------------------------------------------------------------------
// Input validation (pure, exported for tests)
// ---------------------------------------------------------------------------

/**
 * A conservative git branch name: what `git check-ref-format --branch`
 * accepts minus the exotic parts. The session clones this branch, so a
 * typo'd or hostile name must stop at the door, not in a PTY.
 */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** Launch bodies carry a prompt of up to CLOUD_PROMPT_MAX_CHARS (20 000) chars — up to 80 KB of UTF-8. */
const LAUNCH_BODY_MAX_BYTES = 128 * 1024;
const SMALL_BODY_MAX_BYTES = 4 * 1024;
const TITLE_MAX = 200;
/** Budget figures above this are typos, not budgets ($1M of credits, a million sessions). */
const BUDGET_NUMBER_MAX = 1_000_000;

const LAUNCH_KEYS: ReadonlySet<string> = new Set(['repo', 'baseBranch', 'title', 'prompt', 'origin']);
const LAUNCH_ORIGINS: readonly CloudLaunchRequest['origin'][] = ['chat', 'operator', 'cli'];
const BUDGET_NUMBER_KEYS = ['creditsTotalUsd', 'creditsSpentAdjustmentUsd', 'estimatedCostPerSessionUsd'] as const;
const BUDGET_COUNT_KEYS = ['maxConcurrent', 'maxSessionsPerDay'] as const;
const BUDGET_KEYS: ReadonlySet<string> = new Set([...BUDGET_NUMBER_KEYS, ...BUDGET_COUNT_KEYS, 'selfImprove']);
const SELF_IMPROVE_KEYS: ReadonlySet<string> = new Set(['enabled', 'repo', 'maxPerDay', 'reserveUsd', 'maxOpenPrs']);

export class CloudInputError extends Error {}

export function rejectUnknownKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>, where = ''): void {
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new CloudInputError(`Unknown field ${where}${key}.`);
  }
}

export function isValidCloudRepo(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && CLOUD_REPO_PATTERN.test(value);
}

export function isValidBranchName(value: unknown): value is string {
  return typeof value === 'string'
    && BRANCH_RE.test(value)
    && !value.includes('..')
    && !value.includes('//')
    && !value.endsWith('/')
    && !value.endsWith('.')
    && !value.endsWith('.lock');
}

/** Strict parse of a launch body; throws CloudInputError with a plain sentence. `origin` defaults to operator. */
function parseCloudLaunchBody(body: Record<string, unknown>): CloudLaunchRequest {
  rejectUnknownKeys(body, LAUNCH_KEYS);
  const { repo, baseBranch, title, prompt, origin } = body;
  if (!isValidCloudRepo(repo)) throw new CloudInputError('Repo must look like owner/name.');
  if (typeof prompt !== 'string' || prompt.trim().length === 0) throw new CloudInputError('Describe the task to run.');
  const out: CloudLaunchRequest = { repo, prompt, origin: 'operator' };
  if (baseBranch !== undefined) {
    if (!isValidBranchName(baseBranch)) throw new CloudInputError('Base branch is not a valid branch name.');
    out.baseBranch = baseBranch;
  }
  if (title !== undefined) {
    if (typeof title !== 'string' || title.length > TITLE_MAX) {
      throw new CloudInputError(`Title must be text of at most ${TITLE_MAX} characters.`);
    }
    if (title.trim().length > 0) out.title = title.trim();
  }
  if (origin !== undefined) {
    if (!(LAUNCH_ORIGINS as readonly unknown[]).includes(origin)) {
      throw new CloudInputError(`Origin must be one of: ${LAUNCH_ORIGINS.join(', ')}.`);
    }
    out.origin = origin as CloudLaunchRequest['origin'];
  }
  return out;
}

function budgetNumber(key: string, value: unknown, whole: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new CloudInputError(`${key} must be a number.`);
  if (value < 0) throw new CloudInputError(`${key} can't be negative.`);
  if (value > BUDGET_NUMBER_MAX) throw new CloudInputError(`${key} is too large.`);
  if (whole && !Number.isInteger(value)) throw new CloudInputError(`${key} must be a whole number.`);
  return value;
}

/**
 * Strict parse of a budget update: types and signs only. Clamping to sane
 * maxima is the store's job (updateCloudBudget), so the two never disagree
 * about what "sane" means.
 */
export function parseCloudBudgetBody(body: Record<string, unknown>): CloudBudgetUpdate {
  rejectUnknownKeys(body, BUDGET_KEYS);
  const out: CloudBudgetUpdate = {};
  for (const key of BUDGET_NUMBER_KEYS) {
    if (body[key] !== undefined) out[key] = budgetNumber(key, body[key], false);
  }
  for (const key of BUDGET_COUNT_KEYS) {
    if (body[key] !== undefined) out[key] = budgetNumber(key, body[key], true);
  }
  if (body['selfImprove'] !== undefined) {
    const raw = body['selfImprove'];
    if (!isCloudRecord(raw)) throw new CloudInputError('selfImprove must be an object.');
    rejectUnknownKeys(raw, SELF_IMPROVE_KEYS, 'selfImprove.');
    const self: Partial<CloudBudgetV1['selfImprove']> = {};
    if (raw['enabled'] !== undefined) {
      if (typeof raw['enabled'] !== 'boolean') throw new CloudInputError('selfImprove.enabled must be true or false.');
      self.enabled = raw['enabled'];
    }
    if (raw['repo'] !== undefined) {
      if (!isValidCloudRepo(raw['repo'])) throw new CloudInputError('selfImprove.repo must look like owner/name.');
      self.repo = raw['repo'];
    }
    if (raw['maxPerDay'] !== undefined) self.maxPerDay = budgetNumber('selfImprove.maxPerDay', raw['maxPerDay'], true);
    if (raw['reserveUsd'] !== undefined) self.reserveUsd = budgetNumber('selfImprove.reserveUsd', raw['reserveUsd'], false);
    if (raw['maxOpenPrs'] !== undefined) self.maxOpenPrs = budgetNumber('selfImprove.maxOpenPrs', raw['maxOpenPrs'], true);
    if (Object.keys(self).length > 0) out.selfImprove = self;
  }
  if (Object.keys(out).length === 0) throw new CloudInputError('Nothing to update.');
  return out;
}

function parseCloudImproveBody(body: Record<string, unknown>): { count: number } {
  rejectUnknownKeys(body, new Set(['count']));
  const count = body['count'];
  if (count === undefined) return { count: 1 };
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > CLOUD_IMPROVE_MAX_COUNT) {
    throw new CloudInputError(`Count must be a whole number from 1 to ${CLOUD_IMPROVE_MAX_COUNT}.`);
  }
  return { count };
}

/** Strict body of land / close / update-branch: exactly the head commit the operator saw. */
export function parseCloudPrActionBody(body: Record<string, unknown>): { headSha: string } {
  rejectUnknownKeys(body, new Set(['headSha']));
  const headSha = body['headSha'];
  if (typeof headSha !== 'string' || !HEAD_SHA_PATTERN.test(headSha)) {
    throw new CloudInputError('headSha must be the full 40-character head commit you reviewed.');
  }
  return { headSha };
}

/**
 * Strict body of close (3.15): the head commit plus Mason's OPTIONAL one-line
 * reason — the only triage body that may carry one (land / update-branch
 * still refuse any key but headSha). A non-string or over-long reason is a
 * 400, never silently cut; blank means "no reason". The reason is normalised
 * and secret-scrubbed here (normalizeCloseReason) and again by closeCloudPr.
 */
export function parseCloudPrCloseBody(body: Record<string, unknown>): { headSha: string; reason: string | null } {
  rejectUnknownKeys(body, new Set(['headSha', 'reason']));
  const { headSha } = parseCloudPrActionBody({ headSha: body['headSha'] });
  let reason: string | null;
  try {
    reason = normalizeCloseReason(body['reason']);
  } catch (error) {
    throw new CloudInputError(error instanceof Error ? error.message : 'The close reason is not valid.');
  }
  return { headSha, reason };
}

// ---------------------------------------------------------------------------
// Dismiss (local record only — never GitHub)
// ---------------------------------------------------------------------------

const CLOUD_DISMISS_REASON = 'Dismissed in Phantom.';

export type CloudDismissResult =
  | { ok: true; task: CloudTaskV1 }
  | { ok: false; status: 404 | 409; error: string };

/**
 * Mark a task `closed` with "Dismissed in Phantom." — idempotent for a task
 * already closed. Refused for a MERGED task (closing it would rewrite what
 * happened) and while a launch is still in flight (the service would then
 * overwrite the dismissal with `running`).
 */
export function dismissCloudTask(id: string, now: Date = new Date()): CloudDismissResult {
  const task = readCloudTask(id);
  if (!task) return { ok: false, status: 404, error: 'No cloud task with that id.' };
  if (task.state === 'closed') return { ok: true, task };
  if (task.state === 'merged') return { ok: false, status: 409, error: 'This task was merged; there is nothing to dismiss.' };
  if (task.state === 'queued' || task.state === 'launching') {
    return { ok: false, status: 409, error: 'This task is still launching. Try again in a minute.' };
  }
  const next: CloudTaskV1 = { ...task, state: 'closed', stateReason: CLOUD_DISMISS_REASON, updatedAt: now.toISOString() };
  writeCloudTask(next);
  return { ok: true, task: next };
}

// ---------------------------------------------------------------------------
// Needs-you producer
// ---------------------------------------------------------------------------

/** Failed launches stay in Needs-you this long (spec C2). */
export const CLOUD_FAILED_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The cache behind needsYouItems() is rebuilt, off the caller's stack, when older than this. */
const NEEDS_YOU_CACHE_MS = 15_000;
/** Newest tasks considered for Needs-you — PR-open and fresh failures are always among recent ones. */
const NEEDS_YOU_TASK_SCAN = 200;

function clip(text: string, max: number): string {
  return clipCloudText(flattenControlWhitespace(text), max);
}

function taskTitle(task: CloudTaskV1): string {
  const t = clip(task.title ?? '', 80);
  return t.length > 0 ? t : 'Untitled cloud task';
}

/** 3.15: `tasksPath` lets the Devin lane reuse the same actions under /api/verse/devin/tasks. */
export function dismissAction(task: Pick<CloudTaskV1, 'id'>, confirmFirst: boolean, tasksPath: string = VERSE_CLOUD_TASKS_PATH, noun = 'cloud task'): NeedsYouAction {
  return {
    kind: 'done',
    label: 'Dismiss',
    request: { method: 'POST', path: `${tasksPath}/${task.id}/dismiss`, body: {} },
    confirm: confirmFirst
      ? {
        title: `Stop tracking this ${noun}?`,
        body: 'Phantom marks it closed. The pull request on GitHub is not touched.',
        confirmLabel: 'Dismiss',
      }
      : null,
    destructive: false,
  };
}

function taskRoute(task: Pick<CloudTaskV1, 'id'>, verb: 'land' | 'close' | 'update-branch', headSha: string, tasksPath: string): NeedsYouAction['request'] {
  return { method: 'POST', path: `${tasksPath}/${task.id}/${verb}`, body: { headSha } };
}

/** Land / Close / Update branch for a previewed PR, pinned to the previewed head. */
export function triageActions(task: Pick<CloudTaskV1, 'id'>, preview: CloudPrPreview, tasksPath: string = VERSE_CLOUD_TASKS_PATH): NeedsYouAction[] {
  const n = preview.prNumber;
  const sha7 = preview.headSha.slice(0, 7);
  const out: NeedsYouAction[] = [];
  if (preview.landable.ok) {
    out.push({
      kind: 'approve',
      label: 'Land',
      request: taskRoute(task, 'land', preview.headSha, tasksPath),
      confirm: {
        title: `Land #${n} on ${preview.baseBranch}?`,
        body: clip(`${preview.reason} Squash-merges exactly ${sha7}; GitHub refuses if the branch has moved.`, NEEDS_YOU_DETAIL_MAX),
        confirmLabel: 'Land',
      },
      destructive: false,
    });
  }
  out.push({
    kind: 'reject',
    label: 'Close',
    request: taskRoute(task, 'close', preview.headSha, tasksPath),
    confirm: {
      title: `Close #${n} without landing?`,
      body: 'Closes the pull request on GitHub with a short comment. The branch is kept.',
      confirmLabel: 'Close PR',
    },
    destructive: true,
  });
  if (preview.behind) {
    out.push({
      kind: 'fix',
      label: 'Update branch',
      request: taskRoute(task, 'update-branch', preview.headSha, tasksPath),
      confirm: null,
      destructive: false,
    });
  }
  return out;
}

function isoOr(value: string | null | undefined, fallback: string): string {
  return isValidIsoTimestamp(value) ? new Date(value).toISOString() : fallback;
}

/**
 * PURE: the Needs-you items for `tasks` at `now`.
 *
 * WHY THESE SOURCES AND KINDS: the Needs-you contract (workbench-types.ts
 * §2) has a closed set of sources and kinds, and the web drawer and the
 * desktop shell switch on both exhaustively, so a new one is not additive.
 * A cloud PR is exactly an `owner-lane-pr` — a PR that is never merged
 * automatically and waits for Mason — filed under `fleet`, the source the
 * drawer already reads for that kind. A failed launch is a failed piece of
 * work the operator started (often from a chat's "Run in cloud"), so it is a
 * `chats` / `chat-failed` item with no session to open.
 *
 * TRIAGE (3.13) maps onto the kinds the drawer already knows, so the
 * contract does not change: approve = Land, reject = Close, fix = Update
 * branch, done = Dismiss. They appear only once the PR has a preview (it
 * carries the head SHA every action is pinned to); Land only when the
 * preview says Land would not be refused; Update branch only when behind.
 */
export function cloudNeedsYouItems(
  tasks: readonly CloudTaskV1[],
  now: Date,
  previews: ReadonlyMap<string, CloudPrPreview> = new Map(),
): NeedsYouItem[] {
  const nowIso = now.toISOString();
  const out: NeedsYouItem[] = [];
  for (const task of tasks) {
    let item: NeedsYouItem | null = null;
    if (task.state === 'pr-open' && task.pr) {
      const report = task.report;
      const summary = report ? `Cloud session reports (unverified): ${scrubSecrets(report.summary)}` : 'No report yet: the pull request has no ashlr-cloud-report block.';
      const status = report && report.status !== 'done' ? ` (${report.status})` : '';
      // Only a preview of THIS pull request counts: its number is the task's pinned one.
      const cached = previews.get(task.id);
      const preview = cached && cached.prNumber === task.pr.number && cached.open ? cached : null;
      item = {
        id: `fleet:owner-lane-pr:cloud-${task.id}`,
        source: 'fleet',
        kind: 'owner-lane-pr',
        severity: 'info',
        title: clip(`Cloud task ready for review: ${taskTitle(task)}`, NEEDS_YOU_TITLE_MAX),
        detail: clip(preview ? `${preview.reason} ${summary}${status}` : `${summary}${status}`, NEEDS_YOU_DETAIL_MAX) || null,
        since: isoOr(task.updatedAt, nowIso),
        expiresAt: null,
        subject: { repo: task.repo, pr: task.pr.number, seatId: null, sessionId: null, engine: 'claude' },
        target: { kind: 'url', url: task.pr.url },
        actions: preview ? [...triageActions(task, preview), dismissAction(task, true)] : [dismissAction(task, true)],
      };
    } else if (task.state === 'failed') {
      const at = Date.parse(task.updatedAt);
      if (Number.isNaN(at) || now.getTime() - at > CLOUD_FAILED_WINDOW_MS) continue;
      const reason = task.stateReason ? scrubSecrets(task.stateReason) : 'The cloud session could not be started.';
      item = {
        id: `chats:chat-failed:cloud-${task.id}`,
        source: 'chats',
        kind: 'chat-failed',
        severity: 'warn',
        title: clip(`Cloud launch failed: ${taskTitle(task)}`, NEEDS_YOU_TITLE_MAX),
        detail: clip(reason, NEEDS_YOU_DETAIL_MAX) || null,
        since: isoOr(task.updatedAt, nowIso),
        expiresAt: new Date(at + CLOUD_FAILED_WINDOW_MS).toISOString(),
        subject: { repo: task.repo, pr: null, seatId: null, sessionId: null, engine: 'claude' },
        target: { kind: 'section', section: 'command', anchor: 'cloud' },
        actions: [dismissAction(task, false)],
      };
    }
    // The same boundary activity applies to Track B producers: a task record
    // with a non-https PR url or a malformed time never reaches the drawer.
    if (item && isNeedsYouItem(item)) out.push(item);
  }
  return out;
}

let needsYouCache: { at: number; items: NeedsYouItem[] } | null = null;
let needsYouPending = false;
let needsYouReadTasks: () => readonly CloudTaskV1[] = () => listCloudTasks(NEEDS_YOU_TASK_SCAN);

/** Injected `gh` / policy for the triage routes and previews (tests); {} = production. */
let prActionDeps: CloudPrActionDeps = {};
/**
 * Previews read GitHub (`gh`, read-only) off the request path. Never from a
 * test process unless a test injected its own `gh` — the same rule as the
 * scheduler, for the same reason.
 */
let autoPreview = !(process.env['VITEST'] || process.env['NODE_ENV'] === 'test');
/** A preview sweep starts at most this often, so an unreachable GitHub is not hammered on every rebuild. */
const PREVIEW_RETRY_MS = 60_000;
let lastPreviewStartedAt = Number.NEGATIVE_INFINITY;

function maybeRefreshPreviews(tasks: readonly CloudTaskV1[]): void {
  if (!autoPreview) return;
  const now = Date.now();
  if (now - lastPreviewStartedAt < PREVIEW_RETRY_MS || !cloudPrPreviewsStale(tasks, now)) return;
  lastPreviewStartedAt = now;
  void guarded('preview', () => refreshCloudPrPreviews(tasks, prActionDeps)).catch(() => undefined);
}

function rebuildNeedsYou(): void {
  try {
    const tasks = needsYouReadTasks();
    needsYouCache = { at: Date.now(), items: cloudNeedsYouItems(tasks, new Date(), cachedCloudPrPreviews()) };
    maybeRefreshPreviews(tasks);
  } catch {
    // Keep the last good answer: a transient store error must not flash an
    // empty drawer. Stamp it so the next rebuild waits a cache period.
    needsYouCache = { at: Date.now(), items: needsYouCache?.items ?? [] };
  }
}

function scheduleNeedsYouRebuild(): void {
  if (needsYouPending) return;
  needsYouPending = true;
  setImmediate(() => {
    needsYouPending = false;
    rebuildNeedsYou();
  });
}

/**
 * Needs-you producer (activity-api.ts calls it on every poll). Returns the
 * cached items in O(1) and, when the cache is stale, rebuilds it on a later
 * tick — the task store is file I/O and never runs on the poll's stack. The
 * first call answers [] (cloud items are additive to sources that vouch for
 * themselves) and has the real answer ready for the next poll.
 */
export function needsYouItems(): NeedsYouItem[] {
  if (!needsYouCache || Date.now() - needsYouCache.at >= NEEDS_YOU_CACHE_MS) scheduleNeedsYouRebuild();
  return needsYouCache ? [...needsYouCache.items] : [];
}

/** After a mutation: the next poll should see it without waiting out the cache. */
function invalidateNeedsYou(): void {
  if (needsYouCache) needsYouCache = { ...needsYouCache, at: 0 };
  scheduleNeedsYouRebuild();
}

/** Test seam: replace the task reader (null restores) and drop the cache. */
export function setCloudNeedsYouReaderForTest(read: (() => readonly CloudTaskV1[]) | null): void {
  needsYouReadTasks = read ?? (() => listCloudTasks(NEEDS_YOU_TASK_SCAN));
  needsYouCache = null;
  needsYouPending = false;
}

/** Test seam: the triage routes' and previews' `gh` / policy (null restores production and turns auto-preview off). */
export function setCloudPrActionDepsForTest(deps: CloudPrActionDeps | null, opts: { autoPreview?: boolean } = {}): void {
  prActionDeps = deps ?? {};
  autoPreview = deps !== null && opts.autoPreview === true;
  lastPreviewStartedAt = Number.NEGATIVE_INFINITY;
}

/** Run one preview sweep now (tests; the drawer's rebuild does it on its own). */
export function refreshCloudPrPreviewsGuarded(): Promise<{ checked: number; updated: number }> {
  return guarded('preview', () => refreshCloudPrPreviews(needsYouReadTasks(), prActionDeps));
}

// ---------------------------------------------------------------------------
// Guarded jobs (shared by the scheduler and the POST routes)
// ---------------------------------------------------------------------------

type JobName = 'refresh' | 'improve' | 'preview' | 'measure' | 'bets' | 'loop' | 'ciMetrics';
const inFlight: Partial<Record<JobName, Promise<unknown>>> = {};

/**
 * One run of `name` at a time across the scheduler AND the routes: a POST
 * /refresh during a scheduled refresh joins it instead of racing a second
 * `gh` sweep over the same task files.
 */
function guarded<T>(name: JobName, run: () => Promise<T>): Promise<T> {
  const current = inFlight[name];
  if (current) return current as Promise<T>;
  const next = run().finally(() => {
    delete inFlight[name];
    invalidateNeedsYou();
  });
  inFlight[name] = next;
  return next;
}

/**
 * The refresh pass's {checked, updated} result plus the per-pass tallies
 * refreshCloudTasks reports through CloudTrackerDeps.onPass journal one row
 * to metrics/improve-cloud-refresh.jsonl so cloud-refresh-backlog folds
 * recurring adverse signals and stalls — until now the result was returned
 * to the tick wrapper and dropped, and the tracker is a total function that
 * never throws, so a pass whose gh lookups, delivery evidence, pins or
 * commits kept failing looked identical to a healthy one with nothing new
 * to record. Best-effort like the improve job's journals: a journal problem
 * never blocks the refresh, and a thrown pass still journals its
 * 'pass-error' row before the tick logs the failure.
 */
async function journaledCloudRefresh(): Promise<{ checked: number; updated: number }> {
  let stats: CloudRefreshPassStats | undefined;
  try {
    const result = await refreshCloudTasks({ onPass: (s) => { stats = s; } });
    try {
      const { appendCloudRefreshPass } = await import('../improve/cloud-refresh-pass-journal.js');
      appendCloudRefreshPass({ ...result, ...stats });
    } catch { /* journal best-effort */ }
    return result;
  } catch (err) {
    try {
      const { appendCloudRefreshPassError } = await import('../improve/cloud-refresh-pass-journal.js');
      appendCloudRefreshPassError(errorText(err));
    } catch { /* journal best-effort */ }
    throw err;
  }
}

function refreshCloudTasksGuarded(): Promise<{ checked: number; updated: number }> {
  return guarded('refresh', journaledCloudRefresh);
}

/**
 * The operator's "Improve Verse" must not be answered with the scheduler's
 * auto run (different gate, different count), so it waits for a run in
 * flight to settle and then starts its own — still one at a time.
 */
async function improveGuarded(opts: { count: number; auto: boolean }): Promise<CloudImproveResponse> {
  const current = inFlight.improve;
  if (current) await current.catch(() => undefined);
  return guarded('improve', () => runSelfImprove(opts));
}

// ---------------------------------------------------------------------------
// Background scheduler
// ---------------------------------------------------------------------------

export const CLOUD_REFRESH_EVERY_MS = 10 * 60 * 1000;
export const CLOUD_IMPROVE_EVERY_MS = 60 * 60 * 1000;
export const CLOUD_MEASURE_EVERY_MS = 60 * 60 * 1000;
export const CLOUD_BETS_EVERY_MS = 60 * 60 * 1000;
export const CLOUD_LOOP_EVERY_MS = 60 * 60 * 1000;
export const CLOUD_CI_METRICS_EVERY_MS = 60 * 60 * 1000;
export const CLOUD_IMPROVE_FIRST_DELAY_MS = 2 * 60 * 1000;

/** Why this process must not run the scheduler; null when it may. */
export function cloudSchedulerRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  // Never from a test run: a timer that outlives a test could launch a real
  // (paid) cloud session or write under whatever HOME the next test set.
  if (env['VITEST'] || env['NODE_ENV'] === 'test') return 'test process';
  if (env['ASHLR_CLOUD_AUTO'] === '0') return 'disabled by ASHLR_CLOUD_AUTO=0';
  return null;
}

/** Why unattended self-improvement must not run now (Stop or Pause), or null. Unreadable Stop state holds. */
async function unattendedHold(): Promise<string | null> {
  try {
    const [{ killSwitchOn }, { isPaused }] = await Promise.all([import('../sandbox/policy.js'), import('../comms/pause.js')]);
    if (killSwitchOn()) return 'the autonomy kill switch is on';
    if (isPaused()) return 'Phantom is paused';
    return null;
  } catch (err) {
    return `stop state unreadable (${errorText(err)})`;
  }
}

export interface CloudSchedulerDeps {
  refresh?: () => Promise<unknown>;
  improve?: () => Promise<unknown>;
  measure?: () => Promise<unknown>;
  bets?: () => Promise<unknown>;
  loop?: () => Promise<unknown>;
  ciMetrics?: () => Promise<unknown>;
  log?: (message: string) => void;
}

interface SchedulerState {
  timers: Array<ReturnType<typeof setInterval>>;
  running: Partial<Record<JobName, boolean>>;
  lastError: Partial<Record<JobName, string>>;
}

let scheduler: SchedulerState | null = null;

function errorText(err: unknown): string {
  // Scrubbed: the log line may be read by anyone who can read the server's
  // stderr, and a gh / git error can quote a token-bearing URL.
  return scrubSecrets(err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Start the process-wide scheduler once (idempotent, never throws). True when
 * it runs. Jobs are guarded against overlapping runs — a tick that finds its
 * previous run still going is skipped, not queued — and a failure is logged
 * once per DISTINCT error, then stays quiet until it changes or clears.
 */
export function startCloudScheduler(env: NodeJS.ProcessEnv = process.env, deps: CloudSchedulerDeps = {}): boolean {
  if (scheduler) return true;
  if (cloudSchedulerRefusal(env) !== null) return false;
  const refresh = deps.refresh ?? (() => refreshCloudTasksGuarded());
  const log = deps.log ?? ((message: string) => { console.warn(`[ashlr] ${message}`); });
  // Refill the backlog from evidence (red default branch, labelled issues)
  // before each scheduled launch, so the loop never runs dry on a stale
  // hand-kept list. Discovery failing never stops the launch. Stop (KILL) and
  // Pause hold the whole unattended job: no GitHub reads, no backlog writes,
  // no launch. The operator's own "Improve" route is not this path.
  const improve = deps.improve ?? (async () => {
    const held = await unattendedHold();
    if (held) { try { log(`cloud improve skipped: ${held}`); } catch { /* never throws */ } return null; }
    // Journal git-history reverts into improve/revert-outcomes.jsonl BEFORE
    // the outside-PR outcomes read and discovery — the standing revert set
    // they consult was fed only by the manual `phm fleet reverts --record`
    // verb, so fleet and community merges reverted in git history reached
    // no consumer on a schedule. The sync scans each present fleet mirror's
    // fresh base-branch history (mirrors reset to origin/<base> every
    // daemon tick) against gh's windowed merged-PR export plus the ledger's
    // own recorded PRs; best-effort like the syncs below, and a second pass
    // on unchanged evidence appends nothing.
    try {
      const { syncRevertOutcomes } = await import('../improve/revert-sync.js');
      const reverted = await syncRevertOutcomes();
      // Every completed pass journals one row to
      // metrics/improve-revert-syncs.jsonl so revert-sync-backlog
      // folds recurring adverse signals and stalls — until now the
      // pass's whole degraded verdict was logged once and dropped,
      // and a thrown pass left no trace at all. The journal is
      // best-effort and never blocks the pass.
      try { appendRevertSyncPass(reverted); } catch { /* journal best-effort */ }
      if (reverted.appended > 0) try { log(`cloud improve: recorded ${reverted.appended} git-history revert(s) across ${reverted.scanned} mirror(s)`) } catch { /* never throws */ }
      else if (reverted.state !== 'ok' || reverted.reason !== undefined) try { log(`cloud improve: revert scan degraded (${reverted.state}${reverted.reason ? `/${reverted.reason}` : ''})`) } catch { /* never throws */ }
    } catch (err) {
      try { appendRevertSyncPassError(errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud improve: revert scan failed (${errorText(err)})`) } catch { /* never throws */ }
    }
    // Journal merged outside-PR outcomes — community contributions the
    // fleet's own ledgers never see — into
    // metrics/outside-pr-outcomes.jsonl BEFORE discovery, so this same
    // tick's autoDiscover can fold recurring reverts into backlog items.
    // Best-effort like the syncs below; a failure never blocks discovery
    // and an unchanged pass appends only its scan receipt.
    try {
      const { syncOutsidePrOutcomes } = await import('../fleet/outside-outcome-sync.js');
      const synced = await syncOutsidePrOutcomes();
      // Every completed pass journals one row to
      // metrics/improve-outside-pr-syncs.jsonl so
      // outside-pr-sync-pass-backlog folds recurring adverse
      // signals and stalls — until now the pass's whole degraded
      // verdict (an unreadable outcome journal, an absent gh, a
      // truncated dedup tail, a failed append) was computed then
      // dropped, and a thrown pass left no trace at all. The
      // journal is best-effort and never blocks the pass.
      try { appendOutsidePrSyncPass(synced); } catch { /* journal best-effort */ }
      if (synced.appended > 0) try { log(`cloud improve: recorded ${synced.appended} outside-PR outcome(s)`) } catch { /* never throws */ }
    } catch (err) {
      try { appendOutsidePrSyncPassError(errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud improve: outside-PR outcome sync failed (${errorText(err)})`) } catch { /* never throws */ }
    }
    // Resolve opened proposal PRs' GitHub lifecycle states into
    // improve/proposal-pr-states.jsonl — the draft-proposal loop's only
    // outcome signal. proposal-prs.jsonl records what `phm improve
    // propose --open-pr` opened but never learns the verdict: a merged
    // proposal doc is an accepted proposal, closed-unmerged a rejection,
    // and until this pass nothing persisted either. Bounded gh reads,
    // appends only on state change, and every completed pass journals
    // one row to metrics/improve-scheduled-syncs.jsonl like the
    // standalone syncs so recurring adverse signals and stalls fold
    // into discovery. Best-effort like the sibling syncs; runs before
    // discovery on the same tick.
    try {
      const { syncProposalPrStates } = await import('../improve/proposal-pr-sync.js');
      const synced = await syncProposalPrStates();
      try { appendProposalPrSyncPass(synced); } catch { /* journal best-effort */ }
      if (synced.appended > 0) try { log(`cloud improve: recorded ${synced.appended} proposal PR state change(s)`) } catch { /* never throws */ }
    } catch (err) {
      try { appendScheduledSyncPassError('proposal-prs', errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud improve: proposal PR state sync failed (${errorText(err)})`) } catch { /* never throws */ }
    }
    // Discovery is best-effort evidence gathering and must never stop the
    // launch: a pass that throws before autoDiscover's own never-throws
    // catch can run — a failed module import or any future contract break —
    // used to reject the whole job here, so the registration, observation
    // and launch-pick syncs behind it never ran and no journal recorded
    // why. Journal the failed pass under the same 'autoDiscover' source
    // the pass-level catch uses (added stays null — unknowable), log the
    // degraded line like the sibling syncs, and continue; the
    // discovery-errors feed folds recurring cells like any other source.
    let found: { ran: boolean; added: number; errors: string[] } | null = null;
    try {
      const { autoDiscover } = await import('../improve/discover.js');
      found = await autoDiscover();
    } catch (err) {
      try {
        const { appendDiscoveryPass } = await import('../improve/discovery-pass-journal.js');
        appendDiscoveryPass([`autoDiscover: ${errorText(err)}`], null);
      } catch { /* journal best-effort */ }
      try { log(`cloud improve: discovery pass failed (${errorText(err)})`) } catch { /* never throws */ }
    }
    if (found !== null) {
      if (found.added) try { log(`cloud backlog: ${found.added} new item(s) discovered`); } catch { /* never throws */ }
      // autoDiscover never throws — a degraded pass (feed errors, or the
      // pass-level catch's own failure) arrives as found.errors, which the
      // pass journal already records; surface the count on the tick log
      // like the sibling syncs' degraded lines so an operator tailing the
      // scheduler sees discovery is not fully healthy.
      if (found.errors.length > 0) try { log(`cloud improve: discovery pass recorded ${found.errors.length} error(s)`) } catch { /* never throws */ }
    }
    // Register unclosed backlog PRs into the outcome ledger before the launch
    // pick, so measured leverage (cloud/backlog.ts areaLeverage) keeps
    // ranking on fresh evidence instead of starving until someone runs
    // `phm improve sync-backlog` by hand. Best-effort: a sync failure never
    // blocks the launch, and a second pass appends nothing. Every completed
    // pass journals one row to metrics/improve-outcome-syncs.jsonl so
    // outcome-sync-backlog folds recurring adverse signals and stalls.
    try {
      const { syncCloudBacklogOutcomes } = await import('../improve/backlog-sync.js');
      const synced = syncCloudBacklogOutcomes();
      try { appendRegistrationSyncPass(synced); } catch { /* journal best-effort */ }
      if (synced.registered > 0) try { log(`cloud improve: registered ${synced.registered} backlog PR(s) into the outcome ledger`); } catch { /* never throws */ }
    } catch (err) {
      try { appendOutcomeSyncPassError('registration', errorText(err)); } catch { /* journal best-effort */ }
    }
    // Record post-merge observations (merged/reverted) into the same ledger
    // from evidence that needs no checkout — merged task outcomes and the
    // revert-outcomes journal — so standing reverts discount the proposals
    // that caused them without anyone running `phm improve observe` by hand.
    // Best-effort like the registration pass above; a second run appends
    // nothing on unchanged evidence, and every completed pass journals one
    // row to the same outcome-sync pass journal.
    try {
      const { syncCloudOutcomeObservations } = await import('../improve/observe-sync.js');
      const observed = syncCloudOutcomeObservations();
      try { appendObservationSyncPass(observed); } catch { /* journal best-effort */ }
      if (observed.appended > 0) try { log(`cloud improve: recorded ${observed.appended} outcome observation(s)`) } catch { /* never throws */ }
    } catch (err) {
      try { appendOutcomeSyncPassError('observation', errorText(err)); } catch { /* journal best-effort */ }
    }
    // The launch pick's {launched, skipped} result journals one row to
    // metrics/improve-launch-passes.jsonl so improve-launch-backlog
    // folds recurring refusals and stalls — until now the pick's
    // result was returned to the tick wrapper and dropped, so a
    // permanently-refused or starved lane looked identical to a
    // healthy idle one. Best-effort like the syncs above: a journal
    // problem never blocks the pick, and a thrown pick still journals
    // its 'pass-error' row before the tick logs the failure.
    try {
      const picked = await improveGuarded({ count: 1, auto: true });
      try { appendImproveLaunchPass(picked); } catch { /* journal best-effort */ }
      return picked;
    } catch (err) {
      try { appendImproveLaunchPassError(errorText(err)); } catch { /* journal best-effort */ }
      throw err;
    }
  });
  // Measure registered proposals' declared metrics on the fleet mirrors and
  // append 'measured' events — the third outcome-ledger sync, so
  // scoreOutcomes/kindLeverage stop starving for evidence now that
  // registration and observation are automated. Its own job on its own
  // cadence: a slow `npm ci` inside measureAt must never delay the launch
  // pick, and Stop/Pause hold it exactly like the improve job because it
  // runs agent-written code. Best-effort: a failure is logged once per
  // distinct error and the next tick retries; every completed pass also
  // journals one row to metrics/improve-outcome-syncs.jsonl.
  const measure = deps.measure ?? (async () => {
    const held = await unattendedHold();
    if (held) { try { log(`cloud measure skipped: ${held}`); } catch { /* never throws */ } return null; }
    try {
      const { syncImproveMeasurements } = await import('../improve/measure-sync.js');
      const res = await syncImproveMeasurements();
      try { appendMeasurementSyncPass(res); } catch { /* journal best-effort */ }
      if (res.measured > 0) try { log(`cloud measure: ${res.appended} measurement(s) for ${res.measured} proposal(s)`) } catch { /* never throws */ }
      return res;
    } catch (err) {
      try { appendOutcomeSyncPassError('measurement', errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud measure failed (${errorText(err)})`) } catch { /* never throws */ }
      return null;
    }
  });
  // Score launched bets on the kill-fast cycle — the bets lane's missing
  // scheduled leg: `phm bets score` stayed a manual verb, so launched bets
  // never reached kept/killed and the bet-outcome feeds starved for
  // decisions. Its own job on the hourly cadence like measure: the gate is
  // one bounded bets.jsonl tail and collectLoop (gh reads, Info.plist,
  // node and teammate sources) runs only while a bet is actually
  // launched. Stop/Pause hold it like the other unattended jobs; a
  // degraded pass is logged so a persistent failure is not silent.
  const bets = deps.bets ?? (async () => {
    const held = await unattendedHold();
    if (held) { try { log(`cloud bets skipped: ${held}`); } catch { /* never throws */ } return null; }
    try {
      const { syncBetScoring } = await import('../metrics/bets-score-sync.js');
      const res = await syncBetScoring();
      // Every completed pass journals one row to
      // metrics/improve-scheduled-syncs.jsonl so scheduled-sync-backlog
      // folds recurring adverse signals and stalls; the journal is
      // best-effort and never blocks the pass.
      try { appendBetScoreSyncPass(res); } catch { /* journal best-effort */ }
      if (res.appended > 0) try { log(`cloud bets: ${res.appended} score event(s) across ${res.decisions} decision(s)`) } catch { /* never throws */ }
      else if (res.reason !== undefined && res.reason !== 'no-launched-bets') try { log(`cloud bets degraded (${res.reason})`) } catch { /* never throws */ }
      return res;
    } catch (err) {
      try { appendScheduledSyncPassError('bets-score', errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud bets failed (${errorText(err)})`) } catch { /* never throws */ }
      return null;
    }
  });
  // Refresh the self-awareness loop report — the report's missing scheduled
  // leg: `phm metrics loop` stayed a manual verb, so metrics/loop-<day>.json,
  // selection-hints.json, bets-share.json and the morning loop fields went
  // stale past the 72h bound loop-hints-backlog.ts and bottleneck-ideas.ts
  // enforce and both feeds starved. syncLoopReport gates on the hints stamp
  // itself, so the hourly tick costs one small file read while the report is
  // fresh and the full collectLoop (gh reads, Info.plist, node and teammate
  // sources) runs about once a day. Stop/Pause hold it like the other
  // unattended jobs; a degraded pass is logged once per distinct error.
  const loop = deps.loop ?? (async () => {
    const held = await unattendedHold();
    if (held) { try { log(`cloud loop skipped: ${held}`); } catch { /* never throws */ } return null; }
    try {
      const { syncLoopReport } = await import('../metrics/loop-sync.js');
      const res = await syncLoopReport();
      // Every completed pass journals one row to
      // metrics/improve-scheduled-syncs.jsonl — best-effort, never
      // blocking the pass.
      try { appendLoopReportSyncPass(res); } catch { /* journal best-effort */ }
      if (res.wrote) try { log(`cloud loop: wrote self-awareness report (${res.at ?? 'unknown time'})`) } catch { /* never throws */ }
      else if (res.reason !== undefined) try { log(`cloud loop degraded (${res.reason})`) } catch { /* never throws */ }
      return res;
    } catch (err) {
      try { appendScheduledSyncPassError('loop-report', errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud loop failed (${errorText(err)})`) } catch { /* never throws */ }
      return null;
    }
  });
  // Refresh ci-metrics.json — the file's missing scheduled leg: `phm
  // ci-metrics` stayed a manual verb, so the world model's ci.repos /
  // ci.medianDailyTtgSeconds fields read stale or missing evidence between
  // operator runs. syncCiMetrics gates on the saved generatedAt stamp
  // itself, so the hourly tick costs one small file read while the metrics
  // are fresh and the full gh sweep runs about once a day. Stop/Pause hold
  // it like the other unattended jobs; a degraded pass is logged once per
  // distinct error.
  const ciMetrics = deps.ciMetrics ?? (async () => {
    const held = await unattendedHold();
    if (held) { try { log(`cloud ci-metrics skipped: ${held}`); } catch { /* never throws */ } return null; }
    try {
      const { syncCiMetrics } = await import('../ci-metrics.js');
      const res = await syncCiMetrics();
      // Every completed pass journals one row to
      // metrics/improve-scheduled-syncs.jsonl — best-effort, never
      // blocking the pass.
      try { appendCiMetricsSyncPass(res); } catch { /* journal best-effort */ }
      if (res.wrote) try { log(`cloud ci-metrics: refreshed ${res.repos ?? 'unknown'} repo row(s)`) } catch { /* never throws */ }
      else if (res.reason !== undefined) try { log(`cloud ci-metrics degraded (${res.reason})`) } catch { /* never throws */ }
      return res;
    } catch (err) {
      try { appendScheduledSyncPassError('ci-metrics', errorText(err)); } catch { /* journal best-effort */ }
      try { log(`cloud ci-metrics failed (${errorText(err)})`) } catch { /* never throws */ }
      return null;
    }
  });
  const state: SchedulerState = { timers: [], running: {}, lastError: {} };

  const tick = (name: JobName, job: () => Promise<unknown>): void => {
    if (state.running[name]) return;
    state.running[name] = true;
    let promise: Promise<unknown>;
    try {
      promise = job();
    } catch (err) {
      promise = Promise.reject(err);
    }
    void promise
      .then(() => { delete state.lastError[name]; })
      .catch((err: unknown) => {
        const text = errorText(err);
        if (state.lastError[name] !== text) {
          state.lastError[name] = text;
          try { log(`cloud ${name} failed (${text}); retrying on the next tick`); } catch { /* never throws */ }
        }
      })
      .finally(() => { state.running[name] = false; });
  };

  try {
    const every = (ms: number, fn: () => void): void => {
      const t = setInterval(fn, ms);
      t.unref?.();
      state.timers.push(t);
    };
    every(CLOUD_REFRESH_EVERY_MS, () => tick('refresh', refresh));
    every(CLOUD_IMPROVE_EVERY_MS, () => tick('improve', improve));
    every(CLOUD_MEASURE_EVERY_MS, () => tick('measure', measure));
    every(CLOUD_BETS_EVERY_MS, () => tick('bets', bets));
    every(CLOUD_LOOP_EVERY_MS, () => tick('loop', loop));
    every(CLOUD_CI_METRICS_EVERY_MS, () => tick('ciMetrics', ciMetrics));
    const first = setTimeout(() => tick('improve', improve), CLOUD_IMPROVE_FIRST_DELAY_MS);
    first.unref?.();
    state.timers.push(first);
    const firstMeasure = setTimeout(() => tick('measure', measure), CLOUD_IMPROVE_FIRST_DELAY_MS);
    firstMeasure.unref?.();
    state.timers.push(firstMeasure);
    const firstBets = setTimeout(() => tick('bets', bets), CLOUD_IMPROVE_FIRST_DELAY_MS);
    firstBets.unref?.();
    state.timers.push(firstBets);
    const firstLoop = setTimeout(() => tick('loop', loop), CLOUD_IMPROVE_FIRST_DELAY_MS);
    firstLoop.unref?.();
    state.timers.push(firstLoop);
    const firstCiMetrics = setTimeout(() => tick('ciMetrics', ciMetrics), CLOUD_IMPROVE_FIRST_DELAY_MS);
    firstCiMetrics.unref?.();
    state.timers.push(firstCiMetrics);
  } catch {
    for (const t of state.timers) clearInterval(t);
    return false;
  }
  scheduler = state;
  return true;
}

/** Stop the scheduler (tests, shutdown). Safe to call when it never started. */
export function stopCloudScheduler(): void {
  if (!scheduler) return;
  // clearInterval clears a setTimeout handle too (one timer id space).
  for (const t of scheduler.timers) clearInterval(t);
  scheduler = null;
}

export function cloudSchedulerRunning(): boolean {
  return scheduler !== null;
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

export function sendInvalid(res: ServerResponse, message: string): void {
  sendJson(res, 400, { code: 'VERSE_INVALID', error: message });
}

export function rejectQuery(req: IncomingMessage, res: ServerResponse): boolean {
  let params: URLSearchParams;
  try {
    params = new URL(req.url ?? '/', 'http://localhost').searchParams;
  } catch {
    sendInvalid(res, 'Invalid query string.');
    return true;
  }
  const first = params.keys().next();
  if (first.done) return false;
  sendInvalid(res, `Unknown query parameter: ${first.value}.`);
  return true;
}

export async function readMutationBody(
  ctx: VerseApiContext,
  req: IncomingMessage,
  res: ServerResponse,
  maxBytes: number,
): Promise<Record<string, unknown> | null> {
  // The mount already gated this POST; re-checking keeps the module safe if
  // it is ever mounted or called some other way.
  if (!ctx.allowDispatch) {
    sendJson(res, 404, { error: 'not found' });
    return null;
  }
  if (!passesMutationGate(req, res, ctx.token)) return null;
  if (rejectQuery(req, res)) return null;
  let raw: string;
  try {
    raw = await readBody(req, maxBytes);
  } catch {
    sendJson(res, 413, { code: 'VERSE_TOO_LARGE', error: 'Request body too large.' });
    return null;
  }
  let parsed: unknown;
  try {
    parsed = raw.trim().length === 0 ? {} : (JSON.parse(raw) as unknown);
  } catch {
    sendInvalid(res, 'Invalid JSON body.');
    return null;
  }
  if (!isCloudRecord(parsed)) {
    sendInvalid(res, 'Body must be a JSON object.');
    return null;
  }
  return parsed;
}

const TASK_DISMISS_RE = /^\/api\/verse\/cloud\/tasks\/([^/]+)\/dismiss$/;
const TASK_TRIAGE_RE = /^\/api\/verse\/cloud\/tasks\/([^/]+)\/(land|close|update-branch)$/;
/** Land and Update branch (close carries an optional reason and is dispatched on its own). */
const TRIAGE: Readonly<Record<string, (id: string, headSha: string, deps: CloudPrActionDeps) => Promise<CloudPrActionResult>>> = {
  land: landCloudPr,
  'update-branch': updateCloudPrBranch,
};

function ownsPath(path: string): boolean {
  return path === VERSE_CLOUD_PATH || path.startsWith(`${VERSE_CLOUD_PATH}/`);
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export const handleCloudApi: ApiModule = async (ctx, req, res, path, method) => {
  if (!ownsPath(path)) return false;
  try {
    if (path === VERSE_CLOUD_PATH) {
      if (method !== 'GET') {
        sendJson(res, 404, { error: `not found: ${method} ${path}` });
        return true;
      }
      if (rejectQuery(req, res)) return true;
      sendJson(res, 200, await cloudOverview());
      return true;
    }

    if (path === VERSE_CLOUD_PREVIEWS_PATH) {
      if (method !== 'GET') {
        sendJson(res, 404, { error: `not found: ${method} ${path}` });
        return true;
      }
      if (rejectQuery(req, res)) return true;
      const body: CloudPrPreviewsResponse = { generatedAt: new Date().toISOString(), previews: [...cachedCloudPrPreviews().values()] };
      sendJson(res, 200, body);
      return true;
    }

    // Every other cloud route is a POST.
    if (method !== 'POST') {
      sendJson(res, 404, { error: `not found: ${method} ${path}` });
      return true;
    }

    if (path === VERSE_CLOUD_LAUNCH_PATH) {
      const body = await readMutationBody(ctx, req, res, LAUNCH_BODY_MAX_BYTES);
      if (!body) return true;
      const request = parseCloudLaunchBody(body);
      const result = await launchCloudTask(request);
      invalidateNeedsYou();
      // A refusal or failed launch keeps the full CloudLaunchResponse body, so
      // a client that only reads `error` on a non-2xx still shows the reason.
      sendJson(res, result.ok ? 200 : 409, result);
      return true;
    }

    if (path === VERSE_CLOUD_BUDGET_PATH) {
      const body = await readMutationBody(ctx, req, res, SMALL_BODY_MAX_BYTES);
      if (!body) return true;
      // Validate BEFORE any write: a malformed body touches nothing.
      const update = parseCloudBudgetBody(body);
      const budget = updateCloudBudget(update);
      sendJson(res, 200, cloudBudgetView(listCloudTasks(), budget, new Date()));
      return true;
    }

    if (path === VERSE_CLOUD_REFRESH_PATH) {
      const body = await readMutationBody(ctx, req, res, SMALL_BODY_MAX_BYTES);
      if (!body) return true;
      rejectUnknownKeys(body, new Set());
      sendJson(res, 200, await refreshCloudTasksGuarded());
      return true;
    }

    if (path === VERSE_CLOUD_IMPROVE_PATH) {
      const body = await readMutationBody(ctx, req, res, SMALL_BODY_MAX_BYTES);
      if (!body) return true;
      const { count } = parseCloudImproveBody(body);
      // The operator's "Improve Verse" button: canLaunch gate only (auto: false).
      sendJson(res, 200, await improveGuarded({ count, auto: false }));
      return true;
    }

    const dismiss = TASK_DISMISS_RE.exec(path);
    if (dismiss) {
      const body = await readMutationBody(ctx, req, res, SMALL_BODY_MAX_BYTES);
      if (!body) return true;
      rejectUnknownKeys(body, new Set());
      const id = dismiss[1]!;
      if (!CLOUD_TASK_ID_PATTERN.test(id)) {
        sendInvalid(res, 'That is not a cloud task id.');
        return true;
      }
      const result = dismissCloudTask(id);
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return true;
      }
      invalidateNeedsYou();
      sendJson(res, 200, { ok: true, task: result.task });
      return true;
    }

    const triage = TASK_TRIAGE_RE.exec(path);
    if (triage) {
      const body = await readMutationBody(ctx, req, res, SMALL_BODY_MAX_BYTES);
      if (!body) return true;
      const id = triage[1]!;
      if (!CLOUD_TASK_ID_PATTERN.test(id)) {
        sendInvalid(res, 'That is not a cloud task id.');
        return true;
      }
      const verb = triage[2]!;
      let result: CloudPrActionResult;
      if (verb === 'close') {
        const parsed = parseCloudPrCloseBody(body);
        result = await closeCloudPr(id, parsed.headSha, prActionDeps, parsed.reason);
      } else {
        result = await TRIAGE[verb]!(id, parseCloudPrActionBody(body).headSha, prActionDeps);
      }
      invalidateNeedsYou();
      if (!result.ok) {
        sendJson(res, result.status, { error: result.error });
        return true;
      }
      sendJson(res, 200, { ok: true, task: result.task, message: result.message });
      return true;
    }

    sendJson(res, 404, { error: `not found: ${method} ${path}` });
    return true;
  } catch (err) {
    if (err instanceof CloudInputError) {
      sendInvalid(res, err.message);
      return true;
    }
    // Never the raw message: service errors can carry checkout paths.
    if (!res.headersSent) sendJson(res, 500, { error: 'cloud request failed' });
    return true;
  }
};

// The scheduler starts with the module (spec C2). The Verse server loads this
// module on the first activity poll (activity-api.ts reads needsYouItems) or
// the first /api/verse/cloud request; a test runner never starts it.
startCloudScheduler();
