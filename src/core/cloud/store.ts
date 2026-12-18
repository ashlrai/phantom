/**
 * Cloud lane persistence (unit C1). Everything lives under `cloudHome()` =
 * `<ashlr home>/cloud` (resolve the ashlr home the same way capacity-history
 * does; never hard-code ~). Tasks: one JSON file per task at
 * `tasks/<id>.json`, written atomically (tmp + rename), mode 0600 in 0700
 * dirs, opened O_NOFOLLOW|O_NONBLOCK like capacity-history. Budget:
 * `budget.json`, defaults from DEFAULT_CLOUD_BUDGET when missing/corrupt.
 *
 * RULES
 *  - Paths re-resolve per call (`ASHLR_HOME` when absolute, else the state
 *    home — relocated `$HOME` or the account home — plus `/.ashlr`), so a
 *    relocated HOME in tests is always honoured.
 *  - Readers are total: a missing, oversized, corrupt or hand-mangled file is
 *    skipped (tasks) or falls back to defaults field by field (budget). The
 *    server must boot, and the overview must answer, on any file.
 *  - Reads go through readPrivateFileCapped (O_NOFOLLOW | O_NONBLOCK: a
 *    symlink or FIFO planted at a task name is refused instead of followed or
 *    hanging the event loop); writes through writePrivateFileAtomic (O_EXCL
 *    temp, fchmod 0600, fsync, rename) inside ensurePrivateDirectory dirs.
 */
import { randomInt } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

import { stateHome } from '../real-home.js';

import { isPlaybookRef } from '../playbooks/types.js';
import { ensurePrivateDirectory, readPrivateJsonFile, writePrivateFileAtomic } from '../verse/preferences.js';
import {
  CLOUD_BRANCH_PREFIX,
  CLOUD_BUDGET_SCHEMA_VERSION,
  CLOUD_REPO_PATTERN,
  CLOUD_REPORT_STATUSES,
  CLOUD_SHA1_PATTERN,
  CLOUD_TASK_ID_PATTERN,
  CLOUD_TASK_ORIGINS,
  CLOUD_TASK_SCHEMA_VERSION,
  DEFAULT_CLOUD_BUDGET,
  isCanonicalCloudPrUrl,
  isCloudRecord,
  isValidIsoTimestamp,
  pad2,
  roundCents,
  sameCloudRepo,
  type CloudBudgetUpdate,
  type CloudBudgetV1,
  type CloudLaunchFailureCode,
  type CloudTaskOrigin,
  type CloudTaskPr,
  type CloudDeliveryPin,
  type CloudIntakeMemo,
  type CloudSupersededBy,
  type CloudTaskReport,
  type CloudTaskState,
  type CloudTaskV1,
} from './types.js';
export { CLOUD_REPO_PATTERN };

/**
 * The fleet's own repository label. The improve backlog feeds read
 * install-wide journals and ledgers (dispatch, gates, outcomes, comms), which
 * describe this install's machinery and never another target's, so each feed
 * emits cells only for this repository.
 */
export const FLEET_REPO_NAME = 'phantom';

/**
 * The repository name the fleet records and the fleet-repo gate matches: the
 * last path segment, trimmed and lowercased (`AshlrAI/Phantom` -> `phantom`).
 */
export function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const CLOUD_DIR = 'cloud';
const CLOUD_TASKS_DIR = 'tasks';
const CLOUD_BUDGET_FILE = 'budget.json';

const DEFAULT_LIST_LIMIT = 500;
/** A task file is a few KB (the prompt is capped at 20 000 chars); anything past this was not written by us. */
const MAX_TASK_BYTES = 256 * 1024;
const MAX_BUDGET_BYTES = 16 * 1024;

const TASK_STATES: readonly CloudTaskState[] = ['queued', 'launching', 'running', 'pr-open', 'merged', 'closed', 'failed', 'expired'];
const REQUESTERS: readonly CloudTaskV1['requestedBy'][] = ['mason', 'leader', 'self-improve'];
const FAILURE_CODES: readonly CloudLaunchFailureCode[] = [
  'seat-unavailable', 'auth', 'not-enabled', 'rate-limited', 'no-remote', 'checkout-failed', 'budget', 'timeout', 'unparsed', 'unknown',
];
const PR_STATES: readonly CloudTaskPr['state'][] = ['open', 'closed', 'merged'];

/**
 * Budget bounds. Generous on purpose — they exist to stop a typo (an extra
 * zero, a negative) from silently disabling or unbounding the lane, not to
 * second-guess the operator's account.
 */
const CLOUD_BUDGET_LIMITS = Object.freeze({
  maxUsd: 100_000,
  maxCostPerSessionUsd: 1_000,
  maxConcurrent: 20,
  maxSessionsPerDay: 500,
  maxSelfImprovePerDay: 100,
  /** At least one: zero would stop self-improvement for good — the enabled switch does that, visibly. */
  maxSelfImproveOpenPrs: 50,
});

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** `$ASHLR_HOME` when it is absolute, else `<state home>/.ashlr` — a
 * relocated absolute `$HOME`, or the passwd account home when `$HOME` cannot
 * name an absolute directory (unset, empty or relative: `os.homedir()` echoes
 * those verbatim, and joining `.ashlr` onto one would resolve the state root
 * against the caller's cwd). Resolved per call so a test HOME is honoured;
 * throws when no home resolves rather than dropping state beside the cwd. */
export function ashlrHome(): string {
  const configured = process.env['ASHLR_HOME'];
  if (typeof configured === 'string' && configured.trim() !== '' && isAbsolute(configured)) return configured;
  const home = stateHome();
  if (home === null) {
    throw new Error('Phantom state needs a home directory: $HOME is unset or not an absolute path and the OS account record names none — set HOME or ASHLR_HOME to an absolute directory');
  }
  return join(home, '.ashlr');
}

/** `join(ashlrHome(), ...segments)` spelled for operator text: the real home
 * contracted to `~`, so an `$ASHLR_HOME`-relocated install names its true path
 * instead of the default `~/.ashlr` spelling. `~` expands only at a path's
 * start, so the contraction is a leading segment-boundary prefix: a sibling
 * like `/tmp/foo-ashlr` (home `/tmp/foo`) or a home embedded mid-path keeps
 * its absolute spelling rather than a `~`-path that names nothing. */
export function ashlrHomePath(...segments: string[]): string {
  const path = join(ashlrHome(), ...segments);
  let home: string;
  try {
    home = homedir().replace(/[\\/]+$/, '');
  } catch {
    // homedir() can throw when no home is resolvable; spell the absolute path.
    return path;
  }
  // A bare root ("/") or drive root ("C:") cannot prefix-contract a path.
  if (home.length <= 1 || /^[A-Za-z]:$/.test(home)) return path;
  if (path === home) return '~';
  return path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)
    ? `~${path.slice(home.length)}`
    : path;
}

export function cloudHome(): string {
  return join(ashlrHome(), CLOUD_DIR);
}

export function cloudTasksDir(): string {
  return join(cloudHome(), CLOUD_TASKS_DIR);
}

export function cloudBudgetPath(): string {
  return join(cloudHome(), CLOUD_BUDGET_FILE);
}

/** Creates `<ashlr home>`, `cloud/` and any `sub` directories as private (0700, owned, not symlinks). */
export function ensureCloudDirectory(...sub: string[]): string {
  ensurePrivateDirectory(ashlrHome());
  let dir = cloudHome();
  ensurePrivateDirectory(dir);
  for (const part of sub) {
    dir = join(dir, part);
    ensurePrivateDirectory(dir);
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

const isString = (value: unknown): value is string => typeof value === 'string';
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function isReport(value: unknown): value is CloudTaskReport {
  return isCloudRecord(value)
    && CLOUD_REPORT_STATUSES.includes(value['status'] as CloudTaskReport['status'])
    && isString(value['summary'])
    && isStringArray(value['testsRun'])
    && isStringArray(value['risks'])
    && (value['filesChanged'] === undefined || (typeof value['filesChanged'] === 'number' && Number.isFinite(value['filesChanged'])))
    && (value['toolsUsed'] === undefined || isStringArray(value['toolsUsed']));
}

function isPr(value: unknown): value is CloudTaskPr {
  return isCloudRecord(value)
    && typeof value['number'] === 'number' && Number.isInteger(value['number'])
    && isString(value['url'])
    && PR_STATES.includes(value['state'] as CloudTaskPr['state'])
    && typeof value['draft'] === 'boolean'
    && isString(value['title']);
}

function isDeliveryPin(value: unknown, repo: string): value is CloudDeliveryPin {
  if (!isCloudRecord(value) || !Number.isSafeInteger(value['number']) || (value['number'] as number) < 1 || !isString(value['url'])) return false;
  return isCanonicalCloudPrUrl(value['url'], repo, value['number'] as number);
}

/** 3.13: a fleet App PR in the task's own repo (the intake never supersedes across repos). */
function isSupersededBy(value: unknown, repo: string): value is CloudSupersededBy {
  return isCloudRecord(value)
    && isString(value['repo']) && sameCloudRepo(value['repo'], repo)
    && Number.isSafeInteger(value['number']) && (value['number'] as number) >= 1;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** Inbox proposal ids are filename stems; the fleet merge state keys on the same shape. */
const PROPOSAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 3.13: the intake memo — either a filed proposal (id + diff hash) or a refusal code, for one head. */
function isIntakeMemo(value: unknown): value is CloudIntakeMemo {
  if (!isCloudRecord(value) || !isString(value['headSha']) || !CLOUD_SHA1_PATTERN.test(value['headSha'])) return false;
  if (!isValidIsoTimestamp(value['at'])) return false;
  const proposalId = value['proposalId'];
  const diffHash = value['diffHash'];
  const refused = value['refused'];
  const filed = isString(proposalId) && PROPOSAL_ID.test(proposalId) && isString(diffHash) && SHA256_HEX.test(diffHash) && refused === null;
  const declined = proposalId === null && diffHash === null && isString(refused) && refused.length > 0 && refused.length <= 200;
  return filed || declined;
}

/** Structural check of a persisted task. Hand-edited or foreign files fail it and are skipped by readers. */
function isCloudTask(value: unknown): value is CloudTaskV1 {
  if (!isCloudRecord(value)) return false;
  const id = value['id'];
  return value['v'] === CLOUD_TASK_SCHEMA_VERSION
    && isString(id) && CLOUD_TASK_ID_PATTERN.test(id)
    && isString(value['repo']) && CLOUD_REPO_PATTERN.test(value['repo'])
    && isString(value['baseBranch'])
    && value['branch'] === `${CLOUD_BRANCH_PREFIX}${id}`
    && isString(value['title'])
    && isString(value['prompt'])
    && CLOUD_TASK_ORIGINS.includes(value['origin'] as CloudTaskOrigin)
    && REQUESTERS.includes(value['requestedBy'] as CloudTaskV1['requestedBy'])
    && isString(value['seat'])
    && isNullableString(value['sessionId'])
    && isNullableString(value['sessionUrl'])
    && TASK_STATES.includes(value['state'] as CloudTaskState)
    && isNullableString(value['stateReason'])
    && (value['failure'] === null || FAILURE_CODES.includes(value['failure'] as CloudLaunchFailureCode))
    && isValidIsoTimestamp(value['createdAt'])
    && isNullableString(value['launchedAt'])
    && isString(value['updatedAt'])
    && (value['pr'] === null || isPr(value['pr']))
    && (value['report'] === null || isReport(value['report']))
    && (value['deliveryPin'] === undefined || isDeliveryPin(value['deliveryPin'], value['repo'] as string))
    && (value['supersededBy'] === undefined || isSupersededBy(value['supersededBy'], value['repo'] as string))
    && (value['intake'] === undefined || isIntakeMemo(value['intake']))
    && (value['playbookRef'] === undefined || isPlaybookRef(value['playbookRef']))
    && (value['lessons'] === undefined || isLessons(value['lessons']))
    && (value['wikiSlice'] === undefined || isWikiSlice(value['wikiSlice']))
    && (value['outcome'] === undefined || isOutcome(value['outcome']))
    && typeof value['estimatedCostUsd'] === 'number' && Number.isFinite(value['estimatedCostUsd']) && value['estimatedCostUsd'] >= 0
    && isNullableString(value['backlogItemId'])
    && isNullableString(value['needsYouId']);
}

function isLessons(v: unknown): boolean {
  if (!isCloudRecord(v)) return false;
  return (v['arm'] === 'served' || v['arm'] === 'holdout')
    && (v['family'] === undefined || (typeof v['family'] === 'string' && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(v['family'])))
    && Array.isArray(v['noteIds']) && v['noteIds'].length <= 64
    && v['noteIds'].every((id) => typeof id === 'string' && id.length > 0 && id.length <= 80);
}

function isWikiSlice(v: unknown): boolean {
  if (!isCloudRecord(v)) return false;
  const { bytes, nodeIds, freshness } = v;
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 && bytes <= 3072
    && Array.isArray(nodeIds) && nodeIds.length <= 16
    && nodeIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 1200)
    && (freshness === undefined || isWikiFreshness(freshness));
}

function isWikiFreshness(v: unknown): boolean {
  if (!isCloudRecord(v)) return false;
  const { commit, defaultCommit, ahead, behind } = v;
  const isCommit = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(value);
  const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  return isCommit(commit) && (defaultCommit === null || isCommit(defaultCommit))
    && ((ahead === null && behind === null) || (isCommit(defaultCommit) && isCount(ahead) && isCount(behind)));
}

const isSha = (v: unknown) => v === null || (typeof v === 'string' && CLOUD_SHA1_PATTERN.test(v));

function isOutcome(v: unknown): boolean {
  if (!isCloudRecord(v)) return false;
  return typeof v['observedAt'] === 'string'
    && isSha(v['headSha']) && isSha(v['mergeSha'])
    && (v['ci'] === null || ['success', 'failure', 'pending', 'none'].includes(v['ci'] as string))
    && Array.isArray(v['failedChecks']) && v['failedChecks'].length <= 20
    && v['failedChecks'].every((n) => typeof n === 'string' && n.length > 0 && n.length <= 120)
    && (v['reviewDecision'] === null || ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(v['reviewDecision'] as string))
    && Number.isSafeInteger(v['changesRequested']) && (v['changesRequested'] as number) >= 0
    && (v['revertedBy'] === undefined || isSha(v['revertedBy']));
}

function taskPath(id: string): string {
  return join(cloudTasksDir(), `${id}.json`);
}

/** Newest first (by createdAt), corrupt files skipped, at most `limit` (default 500). */
export function listCloudTasks(limit: number = DEFAULT_LIST_LIMIT): CloudTaskV1[] {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DEFAULT_LIST_LIMIT;
  let names: string[];
  try {
    names = readdirSync(cloudTasksDir());
  } catch {
    return [];
  }
  const tasks: CloudTaskV1[] = [];
  for (const name of names) {
    // Skips temp files (`.ct_….json.<pid>.<rand>.tmp`) and anything not ours.
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!CLOUD_TASK_ID_PATTERN.test(id)) continue;
    const task = readCloudTask(id);
    if (task) tasks.push(task);
  }
  tasks.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id.localeCompare(a.id));
  return tasks.slice(0, cap);
}

export function wikiCloudSliceStats() {
  const withSlice = { resolved: 0, merged: 0 };
  const withoutSlice = { resolved: 0, merged: 0 };
  let unmeasuredResolved = 0;
  for (const task of listCloudTasks(Number.MAX_SAFE_INTEGER)) {
    if (task.state !== 'merged' && task.state !== 'closed') continue;
    if (!task.wikiSlice) {
      unmeasuredResolved++;
      continue;
    }
    const cohort = task.wikiSlice.bytes ? withSlice : withoutSlice;
    cohort.resolved++;
    if (task.state === 'merged') cohort.merged++;
  }
  const summarize = (cohort: typeof withSlice) => ({
    ...cohort, mergeRate: cohort.resolved ? cohort.merged / cohort.resolved : null,
  });
  return { schema: 'phantom.wiki.slice-stats.v1', withSlice: summarize(withSlice), withoutSlice: summarize(withoutSlice), unmeasuredResolved };
}

export function readCloudTask(id: string): CloudTaskV1 | null {
  if (typeof id !== 'string' || !CLOUD_TASK_ID_PATTERN.test(id)) return null;
  const value = readPrivateJsonFile(taskPath(id), MAX_TASK_BYTES);
  // A file whose id disagrees with its name was copied or hand-edited: trusting
  // it would let two files claim one task.
  return isCloudTask(value) && value.id === id ? value : null;
}

/**
 * Atomic write; sets updatedAt. Rejects ids not matching CLOUD_TASK_ID_PATTERN.
 * The caller's object gets the same updatedAt (unless frozen), so what it
 * returns to an API caller matches what is on disk.
 */
export function writeCloudTask(task: CloudTaskV1): void {
  if (!task || typeof task.id !== 'string' || !CLOUD_TASK_ID_PATTERN.test(task.id)) {
    throw new Error('cloud lane: refusing to write a task with an invalid id');
  }
  const updatedAt = new Date().toISOString();
  const record: CloudTaskV1 = { ...task, updatedAt };
  if (!isCloudTask(record)) throw new Error('cloud lane: refusing to write a malformed task');
  ensureCloudDirectory(CLOUD_TASKS_DIR);
  writePrivateFileAtomic(taskPath(task.id), `${JSON.stringify(record, null, 2)}\n`);
  if (!Object.isFrozen(task)) task.updatedAt = updatedAt;
}

// ---------------------------------------------------------------------------
// Budget
// ---------------------------------------------------------------------------

function clampMoney(value: unknown, fallback: number, max: number = CLOUD_BUDGET_LIMITS.maxUsd): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return roundCents(Math.min(max, Math.max(0, value)));
}

function clampCount(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function defaultBudget(): CloudBudgetV1 {
  return { ...DEFAULT_CLOUD_BUDGET, selfImprove: { ...DEFAULT_CLOUD_BUDGET.selfImprove }, updatedAt: new Date(0).toISOString() };
}

/**
 * Field-by-field merge of `input` over `base`: a wrong-typed field keeps the
 * base value, a number out of range is clamped. Shared by the reader (a
 * hand-mangled file) and updates (an API body), so both obey the same bounds.
 */
function mergeBudget(base: CloudBudgetV1, input: unknown): CloudBudgetV1 {
  const src = isCloudRecord(input) ? input : {};
  const self = isCloudRecord(src['selfImprove']) ? src['selfImprove'] : {};
  const repo = typeof self['repo'] === 'string' && CLOUD_REPO_PATTERN.test(self['repo'].trim())
    ? self['repo'].trim()
    : base.selfImprove.repo;
  return {
    v: CLOUD_BUDGET_SCHEMA_VERSION,
    creditsTotalUsd: clampMoney(src['creditsTotalUsd'], base.creditsTotalUsd),
    creditsSpentAdjustmentUsd: clampMoney(src['creditsSpentAdjustmentUsd'], base.creditsSpentAdjustmentUsd),
    estimatedCostPerSessionUsd: clampMoney(src['estimatedCostPerSessionUsd'], base.estimatedCostPerSessionUsd, CLOUD_BUDGET_LIMITS.maxCostPerSessionUsd),
    // At least one: zero concurrent sessions would silently disable the lane;
    // the daily caps (which may be 0) are the explicit "pause" switch.
    maxConcurrent: clampCount(src['maxConcurrent'], base.maxConcurrent, 1, CLOUD_BUDGET_LIMITS.maxConcurrent),
    maxSessionsPerDay: clampCount(src['maxSessionsPerDay'], base.maxSessionsPerDay, 0, CLOUD_BUDGET_LIMITS.maxSessionsPerDay),
    selfImprove: {
      enabled: typeof self['enabled'] === 'boolean' ? self['enabled'] : base.selfImprove.enabled,
      repo,
      maxPerDay: clampCount(self['maxPerDay'], base.selfImprove.maxPerDay, 0, CLOUD_BUDGET_LIMITS.maxSelfImprovePerDay),
      reserveUsd: clampMoney(self['reserveUsd'], base.selfImprove.reserveUsd),
      maxOpenPrs: clampCount(self['maxOpenPrs'], base.selfImprove.maxOpenPrs, 1, CLOUD_BUDGET_LIMITS.maxSelfImproveOpenPrs),
    },
    updatedAt: isValidIsoTimestamp(src['updatedAt']) ? src['updatedAt'] : base.updatedAt,
  };
}

export function readCloudBudget(): CloudBudgetV1 {
  const value = readPrivateJsonFile(cloudBudgetPath(), MAX_BUDGET_BYTES);
  // A file from a future schema is not ours to reinterpret: defaults, untouched on disk.
  if (!isCloudRecord(value) || value['v'] !== CLOUD_BUDGET_SCHEMA_VERSION) return defaultBudget();
  return mergeBudget(defaultBudget(), value);
}

/** Validates + clamps (non-negative, sane maxima), persists, returns the result. */
export function updateCloudBudget(update: CloudBudgetUpdate): CloudBudgetV1 {
  const current = readCloudBudget();
  // `updatedAt` and `v` are never taken from the caller.
  const { updatedAt: _ignored, v: _version, ...fields } = (isCloudRecord(update) ? update : {}) as Record<string, unknown>;
  const next = { ...mergeBudget(current, fields), updatedAt: new Date().toISOString() };
  ensureCloudDirectory();
  writePrivateFileAtomic(cloudBudgetPath(), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

/** `ct_<yyyymmdd>T<hhmm>_<6 base36>` from a UTC clock + crypto random. */
export function newCloudTaskId(now: Date): string {
  const stamp = `${now.getUTCFullYear()}${pad2(now.getUTCMonth() + 1)}${pad2(now.getUTCDate())}T${pad2(now.getUTCHours())}${pad2(now.getUTCMinutes())}`;
  let suffix = '';
  for (let i = 0; i < 6; i += 1) suffix += BASE36[randomInt(36)];
  return `ct_${stamp}_${suffix}`;
}
