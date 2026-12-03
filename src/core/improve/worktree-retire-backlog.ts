/**
 * Finished-job worktree retirement event journal → self-improvement
 * backlog items.
 *
 * Every finished job's worktree retires through a chain of pinned ops
 * scripts, and each adverse decision appends one line to the runs-ROOT
 * <runs>/dispatch-events.log (the same journal the ready-lock,
 * flash-refused, remap, fleet-gap and friction folds tail — a different
 * stream from queue/dispatch-events.log, which carries planner events):
 *
 *   - reap-one.sh (contrib/mac/reap-one.sh, spawned per finished job by
 *     dispatchd.py and by archive-reap.sh's apply path) publishes the
 *     job, then removes the worktree — or keeps it. Its adverse rows:
 *       WT_KEPT_GIT_UNSAFE <job> <gs-why>        gs_ready refused (helper
 *         missing/tampered or gs_check's closed reason vocabulary)
 *       WT_KEPT_REMOVE_REFUSED <job>             classified-only reap,
 *         git worktree remove refused
 *       WT_QUARANTINED <job> -> quarantine/<job> git remove failed; the
 *         rm -rf fallback ran and preserved the admin entry
 *       REAP_NO_PUBLISH_REFUSED <job>            REAP_NO_PUBLISH guard
 *       PUBLISH_KEPT_GIT_UNSAFE <job> <gs-why>   pre-publish gs_ready
 *       PUBLISH_KEPT_GIT_ERROR <job>             git status/rev-parse
 *       PUBLISH_ABORT_SECRET_SHAPE <job> ...     publish.sh's late
 *         diff/notes scrub hit (RESULT ABORT PUBLISH-ABORT secret-shape)
 *       PUBLISH_NOT_DONE <job> [<RESULT>] ...    RESULT was not
 *         PR/EMPTY/ARCHIVED — ABORT, HOLD, DENIED, an integrated-mode
 *         outcome, or no RESULT at all; the bracket is the producer's
 *         own 40-char cut of the last RESULT line
 *       ARCHIVE_NOT_IDLE <job> <h>h worktree kept   RESULT ARCHIVED but
 *         the worktree saw writes inside the idle window
 *       ARCHIVE_NOT_VERIFIED <job> worktree kept    RESULT ARCHIVED but
 *         the salvage patch's sha no longer verifies
 *       ARCHIVE_IDLE_H_CLAMPED using=<n> [<job>]    host env below the
 *       ARCHIVE_IDLE_H_REJECTED using=<n> [<job>]   2h floor / non-numeric
 *   - archive-reap.sh (contrib/mac/archive-reap.sh, the pinned batch
 *     archive+reap, fleet manifest class 'pinned') salvages a finished
 *     job's uncommitted work to <runs>/salvage/<job>.patch, scrub-checks
 *     it, then hands the reap to reap-one.sh. Its adverse rows:
 *       ARCHIVE_SCRUB_HIT <job>               scrub.pl --check hit: the
 *         patch is deleted and the worktree kept
 *       ARCHIVE_SKIP <job> <reason>           archive() refused —
 *         bad_base, salvage_exists, git_error, sha_verify_failed, or the
 *         apply-phase recheck's changed_<why>/classifier_changed
 *       ARCHIVE_REAP_SKIP <job> reaping_claimed   a .reaping marker
 *         already claimed the job
 *       ARCHIVE_REAP_MAX_EXCEEDED <n>><max>   candidates over REAP_MAX:
 *         nothing was touched
 *       ARCHIVE_IDLE_H_CLAMPED/REJECTED using=<n>   the header env check
 *         (no job suffix — the per-job form above is reap-one's)
 *   - wt_closed_prune.py (contrib/mac/wt_closed_prune.py, spawned
 *     --apply every ~10 minutes by dispatchd.py's disk-maintenance
 *     block) removes worktrees whose job closed MERGED/CLOSED. It emits
 *     REAP_SKIP <why> <job> for EVERY skipped worktree — the designed
 *     holds (unsafe-path, not-closed, keep-list, claimed, live-process,
 *     not-a-linked-worktree, protected-payload, dirty) are the pruner
 *     correctly retaining work and never count — plus the adverse
 *     whys: the whole-run blindness blocks (ledger-unavailable,
 *     processes-unavailable, protected-root, keep-unavailable,
 *     pins-unavailable, worktrees-unavailable), the per-worktree
 *     status-failed, and the apply failures (repo not found,
 *     state-unavailable, retention changed, git remove failed,
 *     worktree-remains, limit).
 *   - dispatchd.py itself emits REAP_SKIP ownership-unknown <job> for
 *     .reaping markers no live reaper can be attributed to — a leaked
 *     claim that blocks the job's retirement forever.
 *
 * Until now no fold parsed this vocabulary: the sibling feeds own the
 * other dispatch-events.log families (READY_LOCK_*, DEVIN_FLASH_REFUSED,
 * REMAP, MODEL_CAPACITY_SEEN/LANE_HOLD and the planner stream's own
 * rows) — worktree-reap-backlog folds the in-repo self-tick reap's own
 * audit (queue/worktree-reap.jsonl) and reap-events-backlog folds the
 * reap-merged.sh batch journals (metrics/reap-events.log,
 * metrics/reap.jsonl) — but the per-job publish→remove→archive→prune
 * decisions above reached nobody. A worktree-retirement pipeline that
 * kept refusing removals, kept aborting publishes on secret-shaped
 * content, kept failing its git-safety gate, or kept accumulating past
 * the reap cap looked like ordinary finished jobs between the event
 * rows — never work.
 *
 * worktreeRetireBacklogItems carries the recorded adverse cells into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue them exactly like the sibling fleet-evidence
 * sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-ROOT dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and no
 *    network is touched. A missing, unreadable or non-file journal
 *    yields no items. The candidate-order trap applies: this feed
 *    reads <runs>/dispatch-events.log — the queue/dispatch-events.log
 *    planner stream is a different file these writers never append to.
 *  - Rows count only under the writers' contracts: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (local wall time read
 *    as UTC, the sibling folds' convention), a kind inside the closed
 *    retirement vocabulary, and a body that validates for its kind
 *    (job id shape, the PUBLISH_NOT_DONE bracket, the REAP_SKIP
 *    why-then-job order). Success rows (WT_REMOVED, ARCHIVED,
 *    ARCHIVED_DONE, PUBLISHED, EMPTY_DONE, EMPTY, PUBLISH_START) and
 *     designed keeps/exclusions (ARCHIVE_EXCLUDED, QUARANTINE_EXCLUDED*,
 *     the wt_closed_prune designed-hold whys) are context, never
 *     evidence. Malformed lines are counted, never guessed.
 *  - REAP_SKIP whys split designed from adverse by the writers' own
 *    vocabulary: wt_closed_prune's held reasons are its correct
 *    retention decisions and are skipped; its blindness blocks,
 *    status-failed and apply failures plus dispatchd's
 *    ownership-unknown emit. A why outside both tables lands in
 *    'reap-skip:unrecognized:<why>' so vocabulary drift stays visible
 *    instead of silently bypassing the fold.
 *  - PUBLISH_NOT_DONE's bracket is producer-truncated RESULT text: the
 *    fold classifies RESULT <KIND> <reason> into signatures and never
 *    quotes it — reason tokens normalize to the [a-z0-9-] vocabulary
 *    and anything unparseable becomes 'publish-not-done:unparsed'.
 *  - Recurring means recorded across days: a signature emits only at
 *    WORKTREE_RETIRE_MIN_EVENTS in-window rows across
 *    WORKTREE_RETIRE_MIN_DAYS distinct UTC days, the fleet's
 *    recurring-evidence convention, so one bad job or one bad run
 *    never queues a session.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatch and worktree pipeline and carries no repo column, so
 *    items emit only when the backlog target's repository name is
 *    'phantom'. Dedup is downstream: the item id hashes the signature —
 *    never counts or timestamps — so a refresh re-derives the same id
 *    while the recurrence persists and a quiet window simply stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; signature cells are bounded and the fleet queue is capped. */
export const WORKTREE_RETIRE_BACKLOG_MAX_ITEMS = 8;
const WORKTREE_RETIRE_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const WORKTREE_RETIRE_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * dispatch-events.log folds read at. The log grows unbounded, so the
 * tail is the honest window; prompts state truncation as a lower bound.
 */
const WORKTREE_RETIRE_TAIL_BYTES = 8 * 1024 * 1024;
/** Rows a signature needs inside the window before recurrence means work. */
export const WORKTREE_RETIRE_MIN_EVENTS = 3;
/** Distinct UTC days the evidence must span — the recurring bar every sibling feed applies. */
export const WORKTREE_RETIRE_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file the ops scripts append to (never queue/dispatch-events.log). */
export const WORKTREE_RETIRE_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: retirement evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Job id shape the writers enforce (archive-reap/wt_closed_prune JID, dispatchd's own check). */
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export interface WorktreeRetireItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default WORKTREE_RETIRE_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default WORKTREE_RETIRE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention the sibling
 * dispatch-events.log folds apply.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

// ---------------------------------------------------------------------------
// Detail normalization — recorded tokens become signature-safe classes
// ---------------------------------------------------------------------------

/**
 * Lowercase a recorded token into the [a-z0-9_-] vocabulary, capped. The
 * writers' reasons are already snake_case or kebab tokens; anything
 * else (spaces, punctuation, over-length) collapses rather than leaks —
 * prompts never quote raw journal text.
 */
function normalizeDetail(raw: string, max = 48): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned === '' ? 'unspecified' : cleaned).slice(0, max);
}

/**
 * git-safe-env.sh's gs_check refusal vocabulary, mirrored from
 * contrib/mac/git-safe-env.sh — the bare reasons gs_check echoes, plus
 * 'helper_unavailable' (reap-one.sh's fallback when gs_ready fails
 * before gs_check runs: helper file missing/tampered, gs_init refused,
 * or the worktree outside the wt root) and 'no_common_dir'
 * (reap-one.sh's own post-check that the common dir is a real repo).
 * Every git_config_unsafe:<key> variant collapses to one class: the key
 * is repo-config-derived text and is counted, never quoted.
 */
const GS_CLASSES = new Set([
  'helper_unavailable', 'no_common_dir', 'gs_not_initialized',
  'no_repo_root', 'relative_wt', 'wt_not_real_dir', 'gitlink_not_file',
  'gitlink_bad', 'gitdir_not_real', 'commondir_missing', 'commondir_bad',
  'gitdir_not_in_common', 'common_not_repo_root_child', 'backlink_missing',
  'backlink_mismatch', 'git_config_error', 'submodule_gitmodules',
  'submodule_modules_dir', 'nested_find_error', 'submodule_nested_git',
  'attributes_symlink', 'attributes_unreadable', 'attributes_filter',
  'attributes_find_error', 'attributes_too_many',
]);

/** The gs_check class a WT_KEPT_* or PUBLISH_KEPT_* <why> token maps to. */
function gsClass(raw: string): string {
  const token = raw.trim().split(/\s+/)[0] ?? '';
  if (token.startsWith('git_config_unsafe')) return 'git-config-unsafe';
  const normalized = normalizeDetail(token);
  return GS_CLASSES.has(normalized) ? normalized : 'unrecognized';
}

// ---------------------------------------------------------------------------
// REAP_SKIP why vocabulary — wt_closed_prune's held vs adverse split
// ---------------------------------------------------------------------------

/**
 * wt_closed_prune.py's designed retention decisions — the pruner
 * correctly keeping work. These never count as evidence no matter how
 * often they recur: dirty and live-process worktrees are the normal
 * case, and the protection classes exist to be hit.
 */
const DESIGNED_REAP_SKIP = new Set([
  'unsafe-path', 'not-closed', 'keep-list', 'claimed', 'live-process',
  'not-a-linked-worktree', 'protected-payload', 'dirty',
]);

/**
 * The adverse half: whole-run blindness blocks (the pruner could not
 * verify anything), per-worktree status failures, apply-time removal
 * failures, the per-run limit, and dispatchd's ownership-unknown —
 * leaked .reaping markers no live reaper owns.
 */
const ADVERSE_REAP_SKIP = new Set([
  'ledger-unavailable', 'processes-unavailable', 'protected-root',
  'keep-unavailable', 'pins-unavailable', 'worktrees-unavailable',
  'status-failed', 'repo-not-found', 'state-unavailable',
  'retention-changed', 'git-remove-failed', 'worktree-remains', 'limit',
  'ownership-unknown',
]);

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-signature retirement evidence accumulated inside the window. */
export interface WorktreeRetireCell {
  /** Stable cell identity: '<family>:<kind-or-detail>' — hashed into the item id. */
  signature: string;
  /** In-window rows recorded for the signature. */
  count: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface WorktreeRetireFold {
  cells: Map<string, WorktreeRetireCell>;
  /** Timestamped lines that failed the event or body shape. */
  malformedLines: number;
}

const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;

/** The PUBLISH_NOT_DONE bracket: '[<RES>]' where RES is publish.sh's last RESULT line, producer-cut at 40 chars. */
const PUBLISH_NOT_DONE_BODY = /^(\S+) \[(.*)\] worktree kept for supervisor$/;
/** publish.sh's RESULT line head: 'RESULT <KIND> <detail...>'. */
const RESULT_HEAD = /^RESULT ([A-Za-z][A-Za-z-]*)(?:[ \t]+(.*))?$/;
/** ARCHIVE_SKIP / ARCHIVE_REAP_SKIP body: '<job> <reason>'. */
const SKIP_BODY = /^(\S+) (\S+)$/;
/** REAP_SKIP body: '<why...> <job>' — the job id is always the last token. */
const REAP_SKIP_TRAILING_JOB = /^(.*) (\S+)$/;

/**
 * Classify one PUBLISH_NOT_DONE bracket into a signature suffix. The
 * bracket is producer-truncated RESULT text, so the fold parses the
 * RESULT head and first reason token only — secret-shape and git-unsafe
 * aborts route to their own families, everything else stays under
 * publish-not-done:<kind>:<reason>.
 */
function publishNotDoneSignature(inner: string): string {
  const head = RESULT_HEAD.exec(inner.trim());
  if (head === null) return inner.trim() === '' ? 'publish-not-done:no-result' : 'publish-not-done:unparsed';
  const kind = normalizeDetail(head[1]!, 24);
  const rest = head[2] ?? '';
  if (kind !== 'abort' && kind !== 'hold' && kind !== 'denied') return `publish-not-done:${kind}`;
  if (kind === 'denied') return 'publish-not-done:denied';
  const reason = normalizeDetail(rest.split(/\s+/)[0] ?? '', 40);
  if (reason.startsWith('secret-shape')) return 'secret-shape:publish-result';
  if (reason === 'git-unsafe' || reason === 'git-safe-unavailable') return 'git-unsafe:publish-abort';
  return `publish-not-done:${kind}:${reason}`;
}

/**
 * Map one in-window event line to its cell signature, 'context' when the
 * row is a designed outcome or an unrelated event kind, or 'malformed'
 * when a retirement-vocabulary kind fails its body's contract (caller
 * counts those).
 */
function signatureFor(kind: string, body: string | undefined): string {
  switch (kind) {
    // ---- secret-shape: agents' finished work keeps tripping the scrub ----
    case 'ARCHIVE_SCRUB_HIT': {
      if (body === undefined || !JOB_ID.test(body.trim())) return 'malformed';
      return 'secret-shape:archive-scrub';
    }
    case 'PUBLISH_ABORT_SECRET_SHAPE': {
      if (body === undefined || !JOB_ID.test(body.trim().split(/\s+/)[0] ?? '')) return 'malformed';
      return 'secret-shape:publish';
    }
    // ---- git-unsafe: the pinned git-safety gate keeps refusing ----
    case 'WT_KEPT_GIT_UNSAFE': {
      const parts = body?.trim().split(/\s+/) ?? [];
      if (parts.length < 2 || !JOB_ID.test(parts[0]!)) return 'malformed';
      return `git-unsafe:worktree-kept:${gsClass(parts.slice(1).join(' '))}`;
    }
    case 'WT_KEPT_REMOVE_REFUSED': {
      if (body === undefined || !JOB_ID.test(body.trim())) return 'malformed';
      return 'git-unsafe:remove-refused';
    }
    case 'PUBLISH_KEPT_GIT_UNSAFE': {
      const parts = body?.trim().split(/\s+/) ?? [];
      if (parts.length < 2 || !JOB_ID.test(parts[0]!)) return 'malformed';
      return `git-unsafe:publish-kept:${gsClass(parts.slice(1).join(' '))}`;
    }
    case 'PUBLISH_KEPT_GIT_ERROR': {
      if (body === undefined || !JOB_ID.test(body.trim())) return 'malformed';
      return 'git-unsafe:publish-error';
    }
    case 'REAP_NO_PUBLISH_REFUSED': {
      if (body === undefined || !JOB_ID.test(body.trim())) return 'malformed';
      return 'git-unsafe:no-publish-refused';
    }
    // ---- publish-not-done: RESULT never reached a terminal publish ----
    case 'PUBLISH_NOT_DONE': {
      const m = body === undefined ? null : PUBLISH_NOT_DONE_BODY.exec(body.trim());
      if (m === null || !JOB_ID.test(m[1]!)) return 'malformed';
      return publishNotDoneSignature(m[2]!);
    }
    // ---- archive pipeline: salvage, skip, hold, cap ----
    case 'ARCHIVE_SKIP':
    case 'ARCHIVE_REAP_SKIP': {
      const m = body === undefined ? null : SKIP_BODY.exec(body.trim());
      if (m === null || !JOB_ID.test(m[1]!)) return 'malformed';
      return `archive-skip:${normalizeDetail(m[2]!, 48)}`;
    }
    case 'ARCHIVE_REAP_MAX_EXCEEDED': {
      if (body === undefined || !/^\d+>\d+$/.test(body.trim())) return 'malformed';
      return 'archive-skip:max-exceeded';
    }
    case 'ARCHIVE_NOT_IDLE': {
      const parts = body?.trim().split(/\s+/) ?? [];
      if (parts.length < 3 || !JOB_ID.test(parts[0]!) || !/^[0-9]+h$/.test(parts[1]!)) return 'malformed';
      return 'archive-held:not-idle';
    }
    case 'ARCHIVE_NOT_VERIFIED': {
      const parts = body?.trim().split(/\s+/) ?? [];
      if (parts.length < 2 || !JOB_ID.test(parts[0]!)) return 'malformed';
      return 'archive-held:not-verified';
    }
    // ---- closed-job prune + dispatchd ownership audit ----
    case 'REAP_SKIP': {
      const m = body === undefined ? null : REAP_SKIP_TRAILING_JOB.exec(body.trim());
      if (m === null || !JOB_ID.test(m[2]!)) return 'malformed';
      const why = normalizeDetail(m[1]!.trim(), 48);
      if (DESIGNED_REAP_SKIP.has(why)) return 'context';
      if (ADVERSE_REAP_SKIP.has(why)) return `reap-skip:${why}`;
      return `reap-skip:unrecognized:${why}`;
    }
    // ---- host env misconfiguration ----
    case 'ARCHIVE_IDLE_H_CLAMPED':
    case 'ARCHIVE_IDLE_H_REJECTED': {
      if (body === undefined || !/^using=\d+(?: \S+)?$/.test(body.trim())) return 'malformed';
      return kind === 'ARCHIVE_IDLE_H_CLAMPED' ? 'env:idle-h-clamped' : 'env:idle-h-rejected';
    }
    // ---- quarantine fallback ----
    case 'WT_QUARANTINED': {
      const parts = body?.trim().split(/\s+/) ?? [];
      if (parts.length < 2 || !JOB_ID.test(parts[0]!)) return 'malformed';
      return 'quarantine:worktree';
    }
    // ---- successes and designed outcomes: context, never evidence ----
    case 'WT_REMOVED':
    case 'ARCHIVED':
    case 'ARCHIVED_DONE':
    case 'ARCHIVE_EXCLUDED':
    case 'QUARANTINE_EXCLUDED':
    case 'QUARANTINE_EXCLUDED_TRACKED':
    case 'PUBLISHED':
    case 'EMPTY_DONE':
    case 'EMPTY':
    case 'PUBLISH_START':
      return 'context';
    default:
      return 'context';
  }
}

/**
 * Pure: fold one journal tail into per-signature retirement cells. Only
 * rows inside [nowMs - windowHours, nowMs] count; unrelated event kinds
 * (READY_LOCK_*, SLOTS, LAUNCH, the planner stream's own families) and
 * designed outcomes are skipped as context. Timestamped lines whose
 * kind matches the retirement vocabulary but whose body fails the
 * writer's contract count as malformed — contract drift stays visible.
 */
export function foldWorktreeRetireEvents(text: string, nowMs: number, windowHours: number): WorktreeRetireFold {
  const fold: WorktreeRetireFold = { cells: new Map(), malformedLines: 0 };
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  for (const line of text.split('\n')) {
    const m = EVENT.exec(line);
    if (!m) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append, an ISO-stamped BRANCH_GARDENER
      // row) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const kind = m[3]!;
    const verdict = signatureFor(kind, m[4]);
    if (verdict === 'context') continue;
    if (verdict === 'malformed') {
      fold.malformedLines += 1;
      continue;
    }
    let cell = fold.cells.get(verdict);
    if (cell === undefined) {
      cell = { signature: verdict, count: 0, days: new Set(), firstMs: null, lastMs: null };
      fold.cells.set(verdict, cell);
    }
    cell.count += 1;
    cell.days.add(dayOfMs(ms));
    cell.firstMs = cell.firstMs === null ? ms : Math.min(cell.firstMs, ms);
    cell.lastMs = cell.lastMs === null ? ms : Math.max(cell.lastMs, ms);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: signatures whose recorded adverse rows reach the recurring bars —
 * enough rows across enough distinct UTC days inside the window. Sorted
 * by count descending — the hardest recurrence first — then signature.
 */
export function worktreeRetireCells(fold: WorktreeRetireFold): WorktreeRetireCell[] {
  return [...fold.cells.values()]
    .filter((cell) => cell.count >= WORKTREE_RETIRE_MIN_EVENTS && cell.days.size >= WORKTREE_RETIRE_MIN_DAYS)
    .sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature));
}

// ---------------------------------------------------------------------------
// Item builders — one spec per signature family
// ---------------------------------------------------------------------------

interface RetireSpec {
  /** Item title; '{detail}' expands to the signature's normalized detail. */
  title: string;
  /** Prompt lead sentence. */
  lead: string;
  /** What one recorded row means, plus where the agent should look. */
  investigate: string;
}

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT append-only journal the pinned ops scripts write: contrib/mac/reap-one.sh (per-job publish→remove→archive-decline, spawned by dispatchd.py and archive-reap.sh), contrib/mac/archive-reap.sh (the pinned batch salvage+reap), contrib/mac/wt_closed_prune.py (the --apply closed-worktree pruner dispatchd spawns every ~10 minutes) and dispatchd.py\'s own REAP_SKIP ownership-unknown audit. Sibling feeds own the journal\'s other families — READY_LOCK_*, REMAP, LAUNCH, SLOTS, POSTRUN_PR, PLANNER_TICK, posture and precheck streams — and the in-repo self-tick reap audits queue/worktree-reap.jsonl while reap-merged.sh\'s batch journals live under metrics/reap-*; this feed owns only the retirement vocabulary above. The writers are pinned, Security-reviewed ops code agents never edit live.';

const NO_CHANGE = 'If the window has rolled forward, the recurrence was a one-off burst, the pinned writer or its thresholds were already retuned, this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

/** Detail shown in titles/prompts: the signature's normalized suffix, or a fixed label. */
function detailOf(signature: string): string {
  const idx = signature.indexOf(':', signature.indexOf(':') + 1);
  return idx === -1 ? signature : signature.slice(idx + 1);
}

function specFor(signature: string): RetireSpec {
  if (signature.startsWith('secret-shape:')) {
    const archive = signature === 'secret-shape:archive-scrub';
    return {
      title: archive
        ? 'worktree salvage keeps tripping the secret-shape scrub'
        : 'job publishes keep aborting on secret-shaped content',
      lead: archive
        ? 'Phantom\'s archive-reap salvage keeps hitting the secret-shape scrub — finished jobs\' uncommitted work contains credential-shaped material'
        : 'Phantom\'s publish path keeps aborting on secret-shaped content — finished jobs\' diffs or notes trip the scrub gate',
      investigate: archive
        ? 'Each row is archive-reap.sh\'s archive() assembling a job\'s salvage patch (git diff against the recorded base plus untracked files, secret-shaped/binary/oversized paths already excluded) and perl scrub.pl --check refusing it — the patch is deleted and the worktree kept. Recurrence means finished jobs keep producing diffs the secret gate rejects: check the named jobs\' .publish RESULT lines and diffs for what shape keeps tripping (real credentials must never be committed — the fix is the producer not writing them, or the exclusion list if the shape is a false positive), and whether the same job ids recur (one job\'s worktree retried forever) or many jobs share the pattern (a prompt or template teaching agents to emit the shape). The scrub, the salvage layout and the reaper are pinned ops machinery; what this repository owns is the job prompts, templates and tooling that produce the content.'
        : 'Each row is publish.sh\'s scrub gate refusing the job — either the late "RESULT ABORT PUBLISH-ABORT secret-shape in diff|notes" (surfaced as PUBLISH_ABORT_SECRET_SHAPE) or the earlier "RESULT ABORT secret-shape[-notes]" (surfaced inside PUBLISH_NOT_DONE\'s bracket). Recurrence means finished jobs keep carrying credential-shaped material into publish: check the jobs\' RESULT lines and diffs for what keeps tripping, whether the same job ids recur, and whether a shared prompt, template or generated file teaches the shape. Real secrets must never land — the fix is upstream of the gate, never weakening scrub.pl or the GATES v3 pins. The publish path is pinned ops machinery; this repository owns the prompts and templates that produce the content.',
    };
  }
  if (signature.startsWith('git-unsafe:')) {
    const kind = signature.split(':')[1] ?? '';
    const titles: Record<string, string> = {
      'worktree-kept': 'worktree removal keeps refused by the git-safety gate',
      'remove-refused': 'classified worktree removals keep refused by git',
      'publish-kept': 'job publishes keep held by the git-safety gate',
      'publish-error': 'job publishes keep failing their pre-publish git reads',
      'no-publish-refused': 'reaper publish attempts keep refused by the no-publish guard',
      'publish-abort': 'job publishes keep aborting on git-unsafe results',
    };
    return {
      title: titles[kind] ?? 'worktree retirement keeps refused by git-safety checks',
      lead: 'Phantom\'s worktree-retirement git-safety gate keeps refusing — finished jobs\' worktrees stay on disk',
      investigate: 'Each row is a pinned-script refusal: WT_KEPT_GIT_UNSAFE/PUBLISH_KEPT_GIT_UNSAFE record gs_ready failing — the git-safe-env.sh helper missing, tampered or gs_check returning its closed reason (the signature\'s detail is the normalized class; git-config-unsafe means a repo config key tripped the denylist, counted never quoted); WT_KEPT_REMOVE_REFUSED is git worktree remove refusing inside the classified-only reap; PUBLISH_KEPT_GIT_ERROR is git status/rev-parse erroring pre-publish; REAP_NO_PUBLISH_REFUSED is the REAP_NO_PUBLISH guard declining a publish attempt; the publish-abort signature is publish.sh\'s own RESULT ABORT git-unsafe/git-safe-unavailable. Recurrence means finished worktrees accumulate because the safety gate never passes: check the named jobs\' .base files and worktree gitlinks under the runs dir and ~/Projects/ashlrai/wt, whether one repo\'s config keeps tripping gs_check (a committed .git/config or .gitattributes a job wrote), and whether the helper itself is missing or drifted under the runs bin (fleet/sync managed vs pinned — agents never edit it live). The gate is GATES v3 machinery; the fix is the offending repo state or the job that wrote it, never the gate.',
    };
  }
  if (signature.startsWith('publish-not-done:')) {
    return {
      title: `job publishes keep ending without a PR (${detailOf(signature)})`,
      lead: 'Phantom\'s publish path keeps ending jobs without a pull request — worktrees stay for the supervisor',
      investigate: 'Each row is reap-one.sh reading the job\'s last RESULT line and finding it was not RESULT PR/EMPTY/ARCHIVED — the bracket in the journal is the producer\'s own 40-char cut of that line. The signature\'s detail classifies it: publish-not-done:abort:<reason> is publish.sh\'s RESULT ABORT <reason> (bad-job-id, no-wt, no-job-record, repo-mismatch, no-merge-base, scoped-stage, proof-capture, commit, parent, push, pr, workflow-drift and the rest of its closed vocabulary); publish-not-done:hold:<reason> is RESULT HOLD (integrated-mode holds like upstream-attempt-*, upstream-merge-unconfirmed, upstream-journal-error); publish-not-done:denied is RESULT DENIED (protected-path hits); publish-not-done:<kind> covers other RESULT kinds (merged/queued integrated outcomes); no-result means the .publish file never got a RESULT line; unparsed means the recorded text fit no shape. Recurrence means finished jobs are stranding between "work done" and "PR open": check the named jobs\' .publish files under the runs dir for the full RESULT line, whether the same reason dominates (one broken publish stage) or reasons scatter (per-job content problems), and join metrics/jobs.jsonl for the jobs\' lanes and outcomes. The publish path is pinned ops machinery; this repository owns the job content and queue machinery that feed it.',
    };
  }
  if (signature.startsWith('archive-skip:')) {
    const detail = detailOf(signature);
    return {
      title: detail === 'max-exceeded'
        ? 'archive-reap keeps refusing: candidate count over REAP_MAX'
        : `worktree archive keeps skipping: ${detail}`,
      lead: detail === 'max-exceeded'
        ? 'Phantom\'s archive-reap keeps aborting whole runs — eligible worktrees outnumber the per-run cap'
        : 'Phantom\'s archive-reap keeps skipping worktree salvage — the archive step refuses before the reap',
      investigate: detail === 'max-exceeded'
        ? 'Each row is archive-reap.sh\'s apply-phase guard: candidates counted over REAP_MAX means NOTHING was touched that run — every eligible worktree stays on disk until a later run\'s count drops. Recurrence means the closed/idle worktree population is growing faster than the reaper drains it: count the worktrees under ~/Projects/ashlrai/wt against the jobs.jsonl terminal outcomes, check disk-maintenance.log and the reap cadence, and whether the sibling reapers (reap-one per job, wt_closed_prune, reap-merged.sh) are keeping up. The cap is pinned ops policy; the accumulation is fleet state this repository\'s queue and worktree machinery produces.'
        : 'Each row is archive-reap.sh refusing one job\'s salvage: ARCHIVE_SKIP records archive()\'s own refusals — bad_base (the .base file\'s recorded sha is not 40-hex), salvage_exists (a patch already sits in <runs>/salvage), git_error (a pinned git-safe read failed), sha_verify_failed (the linked patch\'s sha no longer matches), classifier_changed (the wt-classify plan no longer names the job), or changed_<why> (the apply-phase recheck found the eligibility reason moved — state churn between scan and apply); ARCHIVE_REAP_SKIP reaping_claimed means a .reaping marker already holds the job. Recurrence means finished worktrees are not reaching salvage: check the named jobs\' .base/.publish/.log files under the runs dir, whether the same reason dominates (one broken input — e.g. every .base malformed) or reasons scatter, and whether changed_* churn means jobs are flapping between eligible and ineligible states. The reaper and its pins are ops machinery; this repository owns the .base/.publish producers and the queue state they read.',
    };
  }
  if (signature.startsWith('archive-held:')) {
    const notIdle = signature === 'archive-held:not-idle';
    return {
      title: notIdle
        ? 'archived worktrees keep failing the idle check'
        : 'archived worktrees keep failing salvage verification',
      lead: notIdle
        ? 'Phantom\'s archive path keeps declining worktrees as not idle — RESULT ARCHIVED lands but the worktree is never removed'
        : 'Phantom\'s archive path keeps declining worktrees as unverifiable — the salvage patch\'s sha stops matching',
      investigate: notIdle
        ? 'Each row is reap-one.sh on a RESULT ARCHIVED job: the worktree (or its .base/.log) saw a write inside the ARCHIVE_IDLE_H window, so the reap is declined and the worktree kept. Recurrence means either the idle threshold is miscalibrated for how these worktrees are touched (a process, a watcher or a sibling job keeps writing into finished trees — check lsof and the worktree mtimes) or jobs are being archived while still legitimately active (the finish detection fired early — join metrics/jobs.jsonl for the jobs\' finish rows). ARCHIVE_IDLE_H itself is host env the script clamps/rejects — its own env cells cover a misconfigured value.'
        : 'Each row is reap-one.sh on a RESULT ARCHIVED job under REAP_APPLY=1: the recorded salvage sha no longer verifies against <runs>/salvage/<job>.patch — the patch was replaced, truncated or removed after the RESULT line was written. Recurrence means salvage patches are not durable: check the salvage dir\'s contents and mtimes, whether another reaper or cleanup pass deletes or rewrites patches, and whether the .publish RESULT ARCHIVED line and the patch were written by different runs (a retry archiving twice). The salvage layout is pinned ops machinery; this repository owns the .publish producers that record the sha.',
    };
  }
  if (signature.startsWith('reap-skip:')) {
    const unrecognized = signature.startsWith('reap-skip:unrecognized:');
    return {
      title: unrecognized
        ? `closed-worktree prune keeps skipping on unrecognized reason (${detailOf(signature)})`
        : `closed-worktree prune keeps failing: ${detailOf(signature)}`,
      lead: unrecognized
        ? 'Phantom\'s closed-worktree pruner keeps emitting REAP_SKIP reasons outside the known vocabulary'
        : 'Phantom\'s closed-worktree pruner keeps failing to remove closed jobs\' worktrees',
      investigate: unrecognized
        ? 'Each row is a REAP_SKIP <why> <job> whose why is in neither wt_closed_prune\'s designed-hold table nor its adverse set — the writer\'s vocabulary drifted (a new hold or failure class this feed does not know) or another tool started writing REAP_SKIP lines. Check contrib/mac/wt_closed_prune.py\'s current why vocabulary against this feed\'s tables: if the reason is a designed retention decision, add it to DESIGNED_REAP_SKIP; if it is adverse, add it to ADVERSE_REAP_SKIP; if a different writer owns the line, fold it here or name it in the evidence. Until classified, the rows stay visible rather than silently bypassing the fold.'
        : 'Each row is wt_closed_prune.py --apply (spawned by dispatchd\'s disk-maintenance block every ~10 minutes) or dispatchd\'s own ownership audit failing to retire a closed job\'s worktree. The signature\'s detail is the normalized why: the *-unavailable whys are whole-run blindness blocks (the pruner could not read the ledger, process list, keep/pin files or worktree dir — it verified nothing that pass); status-failed is git status erroring on one worktree; repo-not-found/state-unavailable/retention-changed/git-remove-failed/worktree-remains/limit are apply-time failures and the per-run cap; ownership-unknown is dispatchd finding a .reaping marker no live reaper owns — a leaked claim blocking retirement. Recurrence means closed worktrees are accumulating: check queue/disk-maintenance.log for the pruner\'s own JSON reports (known/removable/held/unknown_reasons), the named jobs\' worktrees under ~/Projects/ashlrai/wt and the alternate runs-root wt dir, and metrics/jobs.jsonl for whether the jobs really closed. The pruner is pinned ops machinery; this repository owns the queue state and jobs ledger it reads.',
    };
  }
  if (signature.startsWith('env:')) {
    const clamped = signature === 'env:idle-h-clamped';
    return {
      title: clamped
        ? 'ARCHIVE_IDLE_H keeps clamping below the 2h floor'
        : 'ARCHIVE_IDLE_H keeps being rejected — idle threshold falls back to 12h',
      lead: 'Phantom\'s host ARCHIVE_IDLE_H env keeps failing validation — every archive/reap run logs the refusal',
      investigate: 'Each row is the pinned scripts\' env gate: ARCHIVE_IDLE_H_CLAMPED means the host set a value under 2 and every run clamps up to 2 (archive-idle checks run more aggressively than configured); ARCHIVE_IDLE_H_REJECTED means a non-numeric or out-of-range value and every run falls back to 12. The archive-reap.sh header check emits once per run without a job; reap-one.sh appends the job id. Recurrence means the host env drifted from what the scripts accept — check the launchd/dispatchd environment that sets ARCHIVE_IDLE_H (the pinned plists and install scripts under contrib/mac, never edited live), and whether the configured value was meant to apply (an operator intent silently not landing). Same failure class as the sibling REAP_IDLE_H_REJECTED the reap-events feed folds for reap-merged.sh.',
    };
  }
  if (signature === 'quarantine:worktree') {
    return {
      title: 'worktree removals keep falling back to quarantine',
      lead: 'Phantom\'s git worktree remove keeps refusing — finished jobs\' trees are rm -rf\'d into quarantine instead',
      investigate: 'Each row is reap-one.sh\'s remove_wt: git worktree remove failed (or was refused under REAP_CLASSIFIED_ONLY) and the fallback ran — diff/status/untracked preserved into <runs>/quarantine/<job>/ (sensitive paths excluded), then rm -rf on the worktree. The removal still happens, but through the weaker path: git\'s own safety checks are bypassed and an admin entry is left for review. Recurrence means git worktree remove keeps failing fleet-wide: check the named jobs\' worktrees for what makes git refuse (locked worktrees, .git file/gitdir mismatches the gs_check gate also watches, permission or filesystem errors in the worktree-repos), whether quarantine/ is accumulating unreviewed admin entries, and whether the same repos recur. The reaper and quarantine layout are pinned ops machinery; this repository owns the worktree producers that create the state git refuses.',
    };
  }
  // Fallback for any signature the table does not name — drift stays visible.
  return {
    title: `worktree retirement keeps recording ${signature}`,
    lead: 'Phantom\'s worktree-retirement journal keeps recording an adverse signature this feed does not classify',
    investigate: 'Each row is an adverse retirement event whose signature has no spec in this feed — the writers\' vocabulary drifted or a new adverse kind landed. Check contrib/mac/reap-one.sh, archive-reap.sh, wt_closed_prune.py and dispatchd.py for the event that produces this signature, classify it into the right family (or add a spec), and confirm it is genuinely adverse before it keeps queueing work. Until then the rows stay visible rather than silently bypassing the fold.',
  };
}

function retirePrompt(cell: WorktreeRetireCell, lowerBound: boolean): string {
  const spec = specFor(cell.signature);
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const seenText = firstSeen === null || lastSeen === null ? ''
    : firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
  const dayList = [...cell.days].sort();
  const daysText = dayList.slice(0, 4).join(', ') + (dayList.length > 4 ? ` (+${dayList.length - 4} more)` : '');
  return [
    `${spec.lead}: ${cell.count} recorded row(s) across ${cell.days.size} distinct UTC day(s) (${daysText}).`,
    '',
    `Signature '${cell.signature}' — ${spec.investigate}${seenText}${lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : ''}`,
    '',
    EVIDENCE,
    '',
    `If the window has rolled forward, the recurrence was a one-off burst, the pinned writer or its thresholds were already retuned, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function retireItem(cell: WorktreeRetireCell, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = specFor(cell.signature);
  return {
    id: `fleet-worktree-retire-${sha(`worktree-retire:${cell.signature}`)}`,
    title: spec.title.replace('{detail}', detailOf(cell.signature)).slice(0, MAX_TITLE_CHARS),
    prompt: retirePrompt(cell, truncated),
    area: 'worktree-retire',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for retirement signatures whose recorded adverse rows
 * reach the recurring bars. Total: any read or fold failure yields no
 * items rather than throwing into discovery.
 */
export async function worktreeRetireBacklogItems(opts: WorktreeRetireItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? WORKTREE_RETIRE_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, WORKTREE_RETIRE_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, WORKTREE_RETIRE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldWorktreeRetireEvents(tail.text, nowMs, windowHours);
    if (fold.cells.size === 0) return [];
    const truncated = tail.truncated;
    const cells = worktreeRetireCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? WORKTREE_RETIRE_BACKLOG_MAX_ITEMS, WORKTREE_RETIRE_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => retireItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
