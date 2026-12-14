/**
 * repo_reap.py run reports + queue/repo-reap.log → self-improvement backlog
 * items.
 *
 * contrib/mac/dispatchd.py spawns the standing repo-content reaper
 * (contrib/mac/repo_reap.py, REPO-REAP-1) detached at most every 30 minutes
 * (the queue/.repo-reap.stamp gate, skipped while paused or when
 * $R/REPO_REAP_OFF exists) — always a dry-run: the spawn never passes
 * --apply, so going live stays a separate Security-pinned change. Each run
 * writes two surfaces under the fleet runs dir:
 *
 *   - queue/repo-reap.json — the atomic repo-reap.v1 report (tmp +
 *     os.replace): mode, ts, the allowlisted roots actually used,
 *     rejected_roots (configured roots that failed validation), the
 *     cwd_inventory verdict ('ok' or the Hold error — when it fails,
 *     every worktree/clone/build target holds blind because busy() can
 *     never prove a target unoccupied), the diskguard reading, the
 *     counts tallies and one actions[] row per scanned target
 *     ({kind: worktree|clone|build|cache|log, path, action:
 *     reaped|would-reap|hold|refused, reason} plus bytes/unpushed/
 *     publish detail on some rows). Holds and refusals never consume the
 *     max_actions budget, so the action list is every scanned entry.
 *   - queue/repo-reap.log — the appended human report: one
 *     'repo-reap <mode>: <r> reaped, <w> would-reap, <h> held,
 *     <f> refused, <mb> MB' summary per run followed by its action lines
 *     ('  <kind>  <action>  <path>  <reason>'). The lines carry no
 *     timestamps; the 30-minute stamp gate is the only cadence evidence,
 *     so N consecutive recorded runs span at least ~(N-1)*30 minutes.
 *
 * Until now neither surface had a reader anywhere in src/: the report's
 * only other consumer is a human running repo_reap.py --json by hand,
 * and the disk-maint journals cover the TypeScript `phm disk-maint`
 * sweeps — a different reaper. So the standing reaper's own verdicts
 * never became work: a cwd/proc inventory that keeps failing (every run
 * holding all targets blind while disk fills), an unpushed-work publish
 * path that keeps failing (targets with commits publish.sh cannot carry
 * stay held forever — safe but permanent), duplicate clones piling up
 * in coverage holds the safety rules can never reap, targets streaking
 * the same hold/refused signature run after run (stranded worktrees,
 * leaked claim markers, parked processes), and configured roots that
 * fail validation and silently shrink coverage — none of it reached
 * `phm improve discover`.
 *
 * repoReapBacklogItems carries both surfaces into discoverBacklog:
 *
 *  - 'blind' cell: the cwd/proc inventory keeps failing. Current when
 *    the latest report's cwd_inventory reads a non-'ok' verdict or its
 *    actions carry a blind hold (process-list-unavailable can hold
 *    cache targets while cwd_inventory still reads 'ok') AND the log
 *    shows the blind hold signature in at least
 *    REPO_REAP_BLIND_MIN_RUNS of the last REPO_REAP_WINDOW_RUNS blocks —
 *    one transient lsof failure is an incident, not a pattern.
 *  - 'publish' cell: the unpushed-work publish path keeps failing.
 *    Same recurrence rule over the publish-family hold reasons
 *    (publish-failed, publisher-unavailable, publish-identity-unknown).
 *    publish.sh is the only preservation path for unpushed commits, so
 *    a broken leg pins those targets permanently. Note the standing
 *    spawn is always a dry-run and publish() returns 'would-push N
 *    commits' before any validation when not live — these holds are
 *    only recordable on live-mode runs (a manual --apply with
 *    live_enabled), which write the same two files, so a firing means
 *    live records exist.
 *  - 'coverage' cell: snapshot evidence — the latest run's clone holds
 *    on the permanent coverage reasons (no-canonical, has-worktrees,
 *    stash-unpublished, local-only-tags, other-branches-unpublished)
 *    reach REPO_REAP_COVERAGE_MIN_CLONES. These holds are by design;
 *    the accumulation is the finding.
 *  - 'stranded' cell: journal-side recurrence — identical hold/refused
 *    signatures (same kind, action and path+reason remainder) present
 *    in each of the last REPO_REAP_STRANDED_MIN_RUNS consecutive run
 *    blocks. Routine by-design holds (default-branch, active,
 *    tool-running *) and the reasons owned by the blind/publish/
 *    coverage cells are excluded; everything else — process-cwd-inside,
 *    dirty, claimed, tracked-or-not-ignored, symlink-or-protected,
 *    refused guard hits, and reasons this fold does not know — counts.
 *    At the writer's 30-minute cadence 49 consecutive runs span at
 *    least ~24 hours.
 *  - 'roots' cell: snapshot evidence — the latest report's
 *    rejected_roots is non-empty: configured roots failing validation
 *    shrink the scan surface silently.
 *  - 'corrupt' cell: the report exists but fails to read as a
 *    repo-reap.v1 document — a torn replace, schema drift or a hand
 *    edit leaves every report-side claim blind.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The report goes through readSource's bounded
 *    whole-file read and the log through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no process is inspected.
 *  - Missing evidence yields no items for the affected side: an absent
 *    report is designed absence (the reaper never ran, REPO_REAP_OFF is
 *    set, or dispatchd is paused — silence is not distinguishable from
 *    a deliberate off switch, so there is no stall cell), an absent or
 *    unreadable log means no recurrence claims, and a missing report
 *    means no roots/coverage/corrupt claims.
 *  - The log carries no timestamps: recurrence is stated in recorded
 *    runs, with the stamp-gated cadence quoted as the span lower bound —
 *    never as measured days.
 *  - Waits and ages are lower bounds or unknown: the report's ts is the
 *    writer's own clock, file mtimes are quoted as ages, and paths are
 *    home-collapsed and scrubbed before they reach a prompt.
 *  - Fleet machinery only: both files describe this install's reaper
 *    and disk, so items emit only when the backlog target's repository
 *    name is 'phantom' — the same last-segment rule the sibling feeds
 *    apply.
 *  - Dedup is downstream. Item ids hash the cell kind + repository and
 *    never the counts or timestamps, so a refresh re-derives the same
 *    id while the condition holds.
 */
import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubPrivateText, scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell set is six aggregates. */
export const REPO_REAP_MAX_ITEMS = 8;
const REPO_REAP_ITEM_HARD_MAX = 25;
/**
 * Journal-side recurrence bars. The writer is stamp-gated to at most one
 * run per 30 minutes, so 12 recorded runs span at least ~5.5 hours and
 * 49 consecutive runs at least ~24 hours — the bars are stated in runs,
 * never as measured days.
 */
export const REPO_REAP_WINDOW_RUNS = 12;
export const REPO_REAP_BLIND_MIN_RUNS = 3;
export const REPO_REAP_PUBLISH_MIN_RUNS = 3;
export const REPO_REAP_STRANDED_MIN_RUNS = 49;
/** Snapshot-side bar: this many clone coverage holds in the latest run. */
export const REPO_REAP_COVERAGE_MIN_CLONES = 3;
/** The report's bounded whole-file read — the action list is every scanned entry. */
export const REPO_REAP_STATE_MAX_BYTES = 8 * 1024 * 1024;
/** The log's bounded tail read — sibling state feeds' 8 MiB. */
export const REPO_REAP_LOG_TAIL_BYTES = 8 * 1024 * 1024;
/** Paths inside the fleet runs dir queue/ (restock.py Q + "/repo-reap.json" is the writer's state path). */
export const REPO_REAP_STATE_RELATIVE = join('queue', 'repo-reap.json');
export const REPO_REAP_LOG_RELATIVE = join('queue', 'repo-reap.log');
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct signatures/examples quoted inside one prompt before the remainder is summarized. */
const PROMPT_EXAMPLES_MAX = 6;
/** The repository name the fleet machinery records: the last path segment, lowercased. */
const FLEET_REPO_NAME = 'phantom';
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

// ---------------------------------------------------------------------------
// Reason vocabulary — mirrored from contrib/mac/repo_reap.py's Hold/Forbidden
// call sites. Reasons are the trailing token(s) of an action line; the
// vocabulary is closed today, and a reason this fold does not know still
// counts as recurrence evidence (never guessed into a known class).
// ---------------------------------------------------------------------------

/** Hold reasons with no dynamic tail — the whole reason string. */
const EXACT_REASONS = [
  'cwd-inventory-unavailable',
  'process-list-unavailable',
  'process-cwd-inside',
  'publisher-unavailable',
  'publish-identity-unknown',
  'publish-failed',
  'no-canonical',
  'has-worktrees',
  'stash-unpublished',
  'local-only-tags',
  'other-branches-unpublished',
  'default-branch',
  'claimed',
  'unusual-common-dir',
  'dirty',
  'active',
  'remove-refused',
  'tracked-or-not-ignored',
  'symlink-or-protected',
  'merged',
  'stale',
  'ignored-build-output',
  'older-than-cache_days',
] as const;

/** Reason prefixes whose tail is dynamic (names, hashes, paths, git verbs). */
const PREFIX_REASONS = [
  'tool-running ',
  'content-in-git ',
  'duplicate-of ',
  'protected-or-symlink ',
  'root-or-canonical ',
  'outside-allowlisted-roots ',
  'git ',
  'git-',
] as const;

/** cwd/proc inventory failures — every worktree/clone/build target holds blind. */
const BLIND_REASONS: ReadonlySet<string> = new Set([
  'cwd-inventory-unavailable',
  'process-list-unavailable',
]);
/** Unpushed-work publish path failures — the only preservation path for commits. */
const PUBLISH_REASONS: ReadonlySet<string> = new Set([
  'publish-failed',
  'publisher-unavailable',
  'publish-identity-unknown',
]);
/** Clone holds the safety rules can never reap — permanent coverage gaps. */
const COVERAGE_REASONS: ReadonlySet<string> = new Set([
  'no-canonical',
  'has-worktrees',
  'stash-unpublished',
  'local-only-tags',
  'other-branches-unpublished',
]);
/** Holds that are routine by design or transient — never stranded evidence. */
const ROUTINE_REASONS: ReadonlySet<string> = new Set([
  'default-branch',
  'active',
]);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const intTally = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Ledger-recorded and report-recorded text is unbounded; scrub secrets, collapse homes, flatten, cap. */
function fieldText(value: string, max: number): string {
  return scrubPrivateText(scrubSecrets(value), { emails: true })
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, max);
}

// ---------------------------------------------------------------------------
// Report — queue/repo-reap.json (repo-reap.v1)
// ---------------------------------------------------------------------------

/** One report action row, shape-validated for the fold. */
export interface RepoReapAction {
  kind: string;
  path: string;
  action: string;
  /** The writer's reason string verbatim; null when the row did not record one. */
  reason: string | null;
}

export interface RepoReapRejectedRoot {
  root: string;
  reason: string | null;
}

/** The writer's persisted report, shape-validated for the fold. */
export interface RepoReapReport {
  /** 'live' | 'dry-run' | null — dispatchd's standing spawn is always dry-run. */
  mode: string | null;
  /** Writer's run timestamp in ms; null when absent. */
  tsMs: number | null;
  /** 'ok' or the recorded Hold error; null when the field was absent. */
  cwdInventory: string | null;
  rejectedRoots: RepoReapRejectedRoot[];
  reaped: number | null;
  wouldReap: number | null;
  held: number | null;
  refused: number | null;
  bytes: number | null;
  freeGb: number | null;
  belowFloor: boolean | null;
  actions: RepoReapAction[];
  /** Action entries dropped for per-entry shape violations — context tally. */
  droppedActions: number;
  /** Rejected-root entries dropped for per-entry shape violations. */
  droppedRoots: number;
}

export type RepoReapReportParse =
  | { state: 'healthy'; report: RepoReapReport }
  | { state: 'corrupt'; detail: string };

function parseActionEntry(value: unknown): RepoReapAction | null {
  if (!isPlainObject(value)) return null;
  const kind = value['kind'];
  const path = value['path'];
  const action = value['action'];
  if (typeof kind !== 'string' || kind === '') return null;
  if (typeof path !== 'string' || path === '') return null;
  if (typeof action !== 'string' || action === '') return null;
  const reason = value['reason'];
  return { kind, path, action, reason: typeof reason === 'string' && reason !== '' ? reason : null };
}

function parseRejectedRoot(value: unknown): RepoReapRejectedRoot | null {
  if (!isPlainObject(value)) return null;
  const root = value['root'];
  if (typeof root !== 'string' || root === '') return null;
  const reason = value['reason'];
  return { root, reason: typeof reason === 'string' && reason !== '' ? reason : null };
}

function countField(counts: Record<string, unknown>, key: string): { tally: number | null; corrupt: boolean } {
  const value = counts[key];
  if (value === undefined || value === null) return { tally: null, corrupt: false };
  const tally = intTally(value);
  return tally === null ? { tally: null, corrupt: true } : { tally, corrupt: false };
}

/**
 * Pure: parse the report's text into the validated fold shape, or name
 * the corruption. The writer always emits the full document, but absent
 * optional members read as absent evidence (null tallies, empty lists)
 * while present members with wrong container/scalar types are schema
 * drift — the same split the writer's own dict guards make.
 */
export function parseRepoReapReport(text: string, nowMs: number): RepoReapReportParse {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { state: 'corrupt', detail: 'the file is not valid JSON' };
  }
  if (!isPlainObject(value)) {
    return { state: 'corrupt', detail: 'the top level is not a JSON object' };
  }
  if (value['schema'] !== 'repo-reap.v1') {
    return { state: 'corrupt', detail: `unexpected schema ${JSON.stringify(value['schema'] ?? null)}` };
  }

  // ts: the writer stamps int(time.time()); absent reads as unknown, a
  // present non-finite/non-positive value is drift.
  let tsMs: number | null = null;
  const ts = value['ts'];
  if (ts !== undefined && ts !== null) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      return { state: 'corrupt', detail: 'ts is not a positive epoch number' };
    }
    tsMs = ts * 1000;
    if (tsMs > nowMs + 60_000) {
      return { state: 'corrupt', detail: 'ts is implausibly in the future' };
    }
  }

  const mode = value['mode'];
  if (mode !== undefined && mode !== null && typeof mode !== 'string') {
    return { state: 'corrupt', detail: 'mode is not a string' };
  }

  const cwdInventory = value['cwd_inventory'];
  if (cwdInventory !== undefined && cwdInventory !== null && typeof cwdInventory !== 'string') {
    return { state: 'corrupt', detail: 'cwd_inventory is not a string' };
  }

  // counts: the writer's four tallies; absent keys read as absent
  // evidence, present non-integer values are drift.
  let reaped: number | null = null;
  let wouldReap: number | null = null;
  let held: number | null = null;
  let refused: number | null = null;
  const counts = value['counts'];
  if (counts !== undefined && counts !== null) {
    if (!isPlainObject(counts)) {
      return { state: 'corrupt', detail: 'counts is not an object' };
    }
    const parts = [
      countField(counts, 'reaped'),
      countField(counts, 'would_reap'),
      countField(counts, 'held'),
      countField(counts, 'refused'),
    ];
    if (parts.some((p) => p.corrupt)) {
      return { state: 'corrupt', detail: 'a counts field is not a non-negative integer' };
    }
    [reaped, wouldReap, held, refused] = parts.map((p) => p.tally);
  }

  const bytes = value['bytes'];
  if (bytes !== undefined && bytes !== null && finiteNumber(bytes) === null) {
    return { state: 'corrupt', detail: 'bytes is not a number' };
  }

  // diskguard: {floor_gb, free_gb, below_floor}; free_gb/below_floor may
  // legitimately be null (unknown stays unknown), wrong types are drift.
  let freeGb: number | null = null;
  let belowFloor: boolean | null = null;
  const diskguard = value['diskguard'];
  if (diskguard !== undefined && diskguard !== null) {
    if (!isPlainObject(diskguard)) {
      return { state: 'corrupt', detail: 'diskguard is not an object' };
    }
    const free = diskguard['free_gb'];
    if (free !== undefined && free !== null && finiteNumber(free) === null) {
      return { state: 'corrupt', detail: 'diskguard.free_gb is not a number' };
    }
    freeGb = finiteNumber(free);
    const below = diskguard['below_floor'];
    if (below !== undefined && below !== null && typeof below !== 'boolean') {
      return { state: 'corrupt', detail: 'diskguard.below_floor is not a boolean' };
    }
    belowFloor = typeof below === 'boolean' ? below : null;
  }

  // rejected_roots and actions: present-but-wrong containers are drift;
  // malformed entries drop individually like the sibling state feeds.
  const rejectedRoots: RepoReapRejectedRoot[] = [];
  let droppedRoots = 0;
  const roots = value['rejected_roots'];
  if (roots !== undefined && roots !== null) {
    if (!Array.isArray(roots)) {
      return { state: 'corrupt', detail: 'rejected_roots is not an array' };
    }
    for (const entry of roots) {
      const parsed = parseRejectedRoot(entry);
      if (parsed === null) droppedRoots += 1;
      else rejectedRoots.push(parsed);
    }
  }

  const actions: RepoReapAction[] = [];
  let droppedActions = 0;
  const actionRows = value['actions'];
  if (actionRows !== undefined && actionRows !== null) {
    if (!Array.isArray(actionRows)) {
      return { state: 'corrupt', detail: 'actions is not an array' };
    }
    for (const entry of actionRows) {
      const parsed = parseActionEntry(entry);
      if (parsed === null) droppedActions += 1;
      else actions.push(parsed);
    }
  }

  return {
    state: 'healthy',
    report: {
      mode: typeof mode === 'string' ? mode : null,
      tsMs,
      cwdInventory: typeof cwdInventory === 'string' ? cwdInventory : null,
      rejectedRoots,
      reaped,
      wouldReap,
      held,
      refused,
      bytes: finiteNumber(bytes),
      freeGb,
      belowFloor,
      actions,
      droppedActions,
      droppedRoots,
    },
  };
}

// ---------------------------------------------------------------------------
// Log — queue/repo-reap.log run blocks
// ---------------------------------------------------------------------------

const SUMMARY_RE =
  /^repo-reap\s+(\S+):\s+(\d+)\s+reaped,\s+(\d+)\s+would-reap,\s+(\d+)\s+held,\s+(\d+)\s+refused,\s+([0-9]+(?:\.[0-9]+)?)\s+MB\s*$/;
const ACTION_RE = /^ {2}(\S+)\s+(reaped|would-reap|hold|refused)\s+(.+?)\s*$/;

/** One parsed action line: kind/action tokens plus the raw 'path reason' remainder. */
export interface RepoReapLogAction {
  kind: string;
  action: string;
  /** The verbatim 'path reason' tail — the stable recurrence signature body. */
  remainder: string;
  /** Path split from the remainder via the reason vocabulary; null when unsplit. */
  path: string | null;
  /** Reason split from the remainder; null when the vocabulary did not match. */
  reason: string | null;
}

/** One run block: a summary line plus its action lines, oldest → newest. */
export interface RepoReapRun {
  mode: string | null;
  reaped: number | null;
  wouldReap: number | null;
  held: number | null;
  refused: number | null;
  mb: number | null;
  actions: RepoReapLogAction[];
}

/**
 * Split an action line's 'path reason' remainder. The reason is always
 * the trailing token(s): exact reasons match as a ' <reason>' suffix
 * (longest first so 'process-list-unavailable' never splits inside
 * 'cwd-inventory-unavailable'-shaped tails), prefix reasons match at the
 * last ' <prefix>' boundary. Returns null when nothing in the vocabulary
 * matches — the line is still recurrence evidence, just unclassified.
 */
export function splitRepoReapRemainder(remainder: string): { path: string; reason: string } | null {
  for (const reason of [...EXACT_REASONS].sort((a, b) => b.length - a.length)) {
    const suffix = ` ${reason}`;
    if (remainder.endsWith(suffix) && remainder.length > suffix.length) {
      return { path: remainder.slice(0, remainder.length - suffix.length), reason };
    }
  }
  for (const prefix of PREFIX_REASONS) {
    const marker = ` ${prefix}`;
    const idx = remainder.lastIndexOf(marker);
    if (idx > 0) {
      return { path: remainder.slice(0, idx), reason: remainder.slice(idx + 1) };
    }
  }
  return null;
}

/**
 * Pure: parse the log's text into run blocks. A block opens on the
 * writer's summary line; following indented action lines attach to it.
 * Lines before the first summary and non-conforming lines inside a block
 * (tracebacks from a crashed run share the stream) are ignored — partial
 * evidence is still evidence.
 */
export function parseRepoReapLog(text: string): RepoReapRun[] {
  const runs: RepoReapRun[] = [];
  let current: RepoReapRun | null = null;
  for (const line of text.split('\n')) {
    const summary = SUMMARY_RE.exec(line);
    if (summary !== null) {
      current = {
        mode: summary[1] ?? null,
        reaped: intTally(Number(summary[2])),
        wouldReap: intTally(Number(summary[3])),
        held: intTally(Number(summary[4])),
        refused: intTally(Number(summary[5])),
        mb: finiteNumber(Number(summary[6])),
        actions: [],
      };
      runs.push(current);
      continue;
    }
    if (current === null) continue;
    const action = ACTION_RE.exec(line);
    if (action === null) continue;
    const kind = action[1]!;
    const act = action[2]!;
    const remainder = action[3]!;
    const split = splitRepoReapRemainder(remainder);
    current.actions.push({
      kind,
      action: act,
      remainder,
      path: split?.path ?? null,
      reason: split?.reason ?? null,
    });
  }
  return runs;
}

/** The stable recurrence signature for one hold/refused action line. */
export function repoReapSignature(kind: string, action: string, remainder: string): string {
  return `${kind}\t${action}\t${remainder}`;
}

// ---------------------------------------------------------------------------
// Reason classification — shared by report actions and log actions
// ---------------------------------------------------------------------------

type ReasonClass = 'blind' | 'publish' | 'coverage' | 'routine' | 'stranded' | 'unknown';

function reasonClass(reason: string | null): ReasonClass {
  if (reason === null) return 'unknown';
  if (BLIND_REASONS.has(reason)) return 'blind';
  if (PUBLISH_REASONS.has(reason)) return 'publish';
  if (COVERAGE_REASONS.has(reason)) return 'coverage';
  if (ROUTINE_REASONS.has(reason) || reason.startsWith('tool-running ')) return 'routine';
  return 'stranded';
}

/** hold/refused actions eligible for the stranded cell — everything not owned by a sibling cell or routine. */
function strandedEligible(action: string, reason: string | null): boolean {
  if (action !== 'hold' && action !== 'refused') return false;
  const cls = reasonClass(reason);
  return cls !== 'routine' && cls !== 'blind' && cls !== 'publish' && cls !== 'coverage';
}

// ---------------------------------------------------------------------------
// Fold helpers over both evidence shapes
// ---------------------------------------------------------------------------

interface NormalizedAction {
  kind: string;
  action: string;
  /** Display body — 'path reason' for report rows, the verbatim remainder for log rows. */
  body: string;
  reason: string | null;
}

function reportActions(report: RepoReapReport): NormalizedAction[] {
  return report.actions.map((a) => ({
    kind: a.kind,
    action: a.action,
    body: a.reason === null ? a.path : `${a.path} ${a.reason}`,
    reason: a.reason,
  }));
}

function logActions(run: RepoReapRun): NormalizedAction[] {
  return run.actions.map((a) => ({
    kind: a.kind,
    action: a.action,
    body: a.remainder,
    reason: a.reason,
  }));
}

const isBlindHold = (a: NormalizedAction): boolean => a.action === 'hold' && reasonClass(a.reason) === 'blind';
const isPublishHold = (a: NormalizedAction): boolean => a.action === 'hold' && reasonClass(a.reason) === 'publish';
const isCoverageHold = (a: NormalizedAction): boolean =>
  a.kind === 'clone' && a.action === 'hold' && reasonClass(a.reason) === 'coverage';

// ---------------------------------------------------------------------------
// Item composition
// ---------------------------------------------------------------------------

type CellKind = 'blind' | 'publish' | 'coverage' | 'stranded' | 'roots' | 'corrupt';

function itemId(kind: CellKind, repo: string): string {
  const hash = createHash('sha256').update(`repo-reap:${kind}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `repo-reap-${kind}-${hash}`;
}

function makeItem(kind: CellKind, repo: string, title: string, prompt: string): CloudBacklogItem {
  return {
    id: itemId(kind, repo),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'repo-reap',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const NO_CHANGE = 'If the window has rolled forward, the latest recorded run came back healthy, the held targets have since been released or reaped, the cause is owner-side or pinned ops machinery — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): queue/repo-reap.json, the atomic repo-reap.v1 report contrib/mac/repo_reap.py rewrites every run (mode, ts, roots, rejected_roots, cwd_inventory, diskguard, counts, bytes, actions[] with {kind, path, action, reason}), and queue/repo-reap.log, the appended per-run human report (one summary line plus action lines, no timestamps). dispatchd.py spawns the reaper detached at most every 30 minutes (queue/.repo-reap.stamp, skipped while paused or when $R/REPO_REAP_OFF exists), never with --apply — the standing spawn is always a dry-run and going live is a separate Security-pinned change. Until now neither surface had a reader in src/; this fold is the first. The pinned writer is contrib/mac/repo_reap.py (spawned from contrib/mac/dispatchd.py); this repo owns the readers and the improvement loop.';

const CADENCE_NOTE = 'The writer is stamp-gated to at most one run per 30 minutes, so recorded-run counts are the honest recurrence unit — spans quoted from them are lower bounds, never measured days.';

function ageText(ageMs: number | null): string {
  if (ageMs === null || !Number.isFinite(ageMs) || ageMs < 0) return 'an unknown age';
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return `${minutes} minute(s)`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hour(s)`;
  return `${Math.floor(hours / 24)} day(s)`;
}

/** One signature/path quoted inside a prompt — display text already scrubbed and capped. */
function displayBody(body: string, max = 160): string {
  return fieldText(body, max);
}

function examplesText(bodies: readonly string[], max = PROMPT_EXAMPLES_MAX): string {
  const shown = bodies.slice(0, max).map((b) => displayBody(b)).join('; ');
  return bodies.length > max ? `${shown}; and ${bodies.length - max} more` : shown;
}

interface LatestView {
  /** 'report' when the .json parsed, 'log' when only the newest block is usable. */
  source: 'report' | 'log';
  actions: NormalizedAction[];
  /** cwd_inventory verdict: 'ok', an error string, or null when unrecorded. */
  cwdInventory: string | null;
  /** Report-only fields; null on the log fallback. */
  rejectedRoots: RepoReapRejectedRoot[] | null;
  report: RepoReapReport | null;
  newestRun: RepoReapRun | null;
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export interface RepoReapItemsOptions {
  /** Backlog target in owner/name form; the journals describe the fleet repo only. */
  repo: string;
  /** Report override (default: <runsDir>/queue/repo-reap.json). */
  statePath?: string;
  /** Log override (default: <runsDir>/queue/repo-reap.log). */
  logPath?: string;
  /** Runs dir for the defaults; defaults to $ASHLR_RUNS_DIR then ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default REPO_REAP_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring ages and windows (default: now). */
  now?: Date;
}

/**
 * Backlog items for repo-reap evidence: a blind cwd/proc inventory, a
 * failing unpushed-work publish path, accumulating clone coverage holds,
 * day-scale stranded hold streaks, rejected configured roots, and an
 * unparseable report. Total: any read or fold failure yields no items for
 * the affected side rather than throwing into discovery.
 */
export async function repoReapBacklogItems(opts: RepoReapItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const statePath = opts.statePath ?? join(runsDir, REPO_REAP_STATE_RELATIVE);
    const logPath = opts.logPath ?? join(runsDir, REPO_REAP_LOG_RELATIVE);

    const [stateSource, logTail] = await Promise.all([
      readSource(statePath, REPO_REAP_STATE_MAX_BYTES, false),
      readLedgerTail(logPath, REPO_REAP_LOG_TAIL_BYTES),
    ]);

    // Report side: healthy parse, corrupt drift, or honest absence.
    let report: RepoReapReport | null = null;
    let reportCorruptDetail: string | null = null;
    let reportAgeMs: number | null = null;
    if (stateSource.state === 'healthy') {
      const parsed = parseRepoReapReport(stateSource.text, nowMs);
      if (parsed.state === 'healthy') {
        report = parsed.report;
      } else {
        reportCorruptDetail = parsed.detail;
      }
      try {
        const stat = await lstat(statePath);
        reportAgeMs = nowMs - stat.mtimeMs;
      } catch {
        reportAgeMs = null;
      }
    } else if (stateSource.state === 'degraded') {
      reportCorruptDetail = 'the file exists but could not be read as a regular file within the byte bound';
      try {
        const stat = await lstat(statePath);
        reportAgeMs = nowMs - stat.mtimeMs;
      } catch {
        reportAgeMs = null;
      }
    }
    // 'missing' is absence, not corruption — the reaper has not recorded a run.

    // Log side: run blocks, oldest → newest.
    const runs = logTail.state === 'read' ? parseRepoReapLog(logTail.text) : [];
    const windowRuns = runs.slice(-REPO_REAP_WINDOW_RUNS);
    const newestRun = runs.length > 0 ? runs[runs.length - 1]! : null;
    let logAgeMs: number | null = null;
    try {
      const stat = await lstat(logPath);
      logAgeMs = nowMs - stat.mtimeMs;
    } catch {
      logAgeMs = null;
    }

    // Latest-view: the report is authoritative when it parses; the newest
    // log block is the fallback currency check when it does not.
    const latest: LatestView = report !== null
      ? {
          source: 'report',
          actions: reportActions(report),
          cwdInventory: report.cwdInventory,
          rejectedRoots: report.rejectedRoots,
          report,
          newestRun,
        }
      : {
          source: 'log',
          actions: newestRun === null ? [] : logActions(newestRun),
          cwdInventory: null,
          rejectedRoots: null,
          report: null,
          newestRun,
        };

    const items: CloudBacklogItem[] = [];

    // Corrupt cell: report exists but is not a readable repo-reap.v1 doc.
    if (reportCorruptDetail !== null) {
      items.push(makeItem(
        'corrupt',
        repo,
        `repo-reap.json is unreadable — the standing reaper's report is dark`,
        [
          `queue/repo-reap.json on ${repo} fails to read or parse — ${reportCorruptDetail} — and the standing repo reaper's per-run report is dark. The file's mtime reads ~${ageText(reportAgeMs)} old.`,
          '',
          'The writer replaces the file atomically every run (tmp + os.replace) and always emits the repo-reap.v1 shape ({schema, mode, ts, platform, roots, rejected_roots, cwd_inventory, diskguard, counts, bytes, actions[]}). A corrupt file means a torn write, a schema change in contrib/mac/repo_reap.py this fold does not know, or a hand edit — and until it parses, every report-side claim in this feed (rejected roots, coverage holds, the latest cwd_inventory verdict, the counts tallies) is blind even though the log keeps recording runs.',
          '',
          EVIDENCE,
          '',
          `Find why the atomic write produces an unreadable or wrongly-shaped file: inspect the file under the runs dir queue/, diff its keys against the repo-reap.v1 shape, and confirm repo_reap.py still reaches its state-write block in main(). If the file is healthy now or the corruption was a one-off torn write — report no-change and name the evidence. ${NO_CHANGE}`,
        ].join('\n'),
      ));
    }

    // Blind cell: cwd/proc inventory keeps failing — every run holds blind.
    const blindRuns = windowRuns.filter((run) =>
      run.actions.some((a) => a.action === 'hold' && reasonClass(a.reason) === 'blind'),
    ).length;
    const currentBlind = (latest.cwdInventory !== null && latest.cwdInventory !== 'ok')
      || latest.actions.some(isBlindHold);
    if (currentBlind && blindRuns >= REPO_REAP_BLIND_MIN_RUNS) {
      const detail = latest.source === 'report' && latest.cwdInventory !== null && latest.cwdInventory !== 'ok'
        ? fieldText(latest.cwdInventory, 120)
        : null;
      const heldNow = latest.source === 'report' ? latest.report?.held ?? null : null;
      items.push(makeItem(
        'blind',
        repo,
        `Repo reaper's cwd inventory keeps failing — every run holds all targets blind`,
        [
          `The standing repo reaper's process-cwd inventory keeps failing on ${repo} — ${blindRuns} of the last ${windowRuns.length} recorded run(s) carried the blind hold signature${detail !== null ? ` (latest report's cwd_inventory reads '${detail}')` : ''}.`,
          '',
          `When cwd_inventory() cannot enumerate process working directories (lsof -a -d cwd on darwin, /proc cwd links elsewhere), self.cwds stays empty with cwd_err set — busy() can then never prove a target unoccupied, so every worktree, clone and build plan holds with the recorded error${heldNow !== null ? `; the latest report tallies ${heldNow} held action(s)` : ''}. The reaper reports healthy runs while reaping nothing, and disk keeps filling. ${CADENCE_NOTE}`,
          '',
          EVIDENCE,
          '',
          'Find why the inventory fails: cwd_inventory() shells `lsof -nP -a -d cwd -F0pn` on darwin and reads /proc/*/cwd elsewhere, raising Hold(\'cwd-inventory-unavailable\') or Hold(\'process-list-unavailable\') on empty or failed reads. Check `lsof -nP -a -d cwd -F0pn | head` on the host — a missing lsof, a permission change, or output the parser rejects — and whether a transient failure is being recorded as chronic. contrib/mac/repo_reap.py is pinned ops machinery: a threshold or tolerance change there needs Security review and re-pin — prepare the evidence, never edit or re-pin it from a session. If the inventory is healthy now — report no-change and name the evidence.',
        ].join('\n'),
      ));
    }

    // Publish cell: the unpushed-work publish path keeps failing.
    const publishRuns = windowRuns.filter((run) =>
      run.actions.some((a) => a.action === 'hold' && reasonClass(a.reason) === 'publish'),
    ).length;
    const currentPublish = latest.actions.some(isPublishHold);
    if (currentPublish && publishRuns >= REPO_REAP_PUBLISH_MIN_RUNS) {
      const publishActions = latest.actions.filter(isPublishHold);
      const reasons = [...new Set(publishActions.map((a) => a.reason ?? 'unparsed'))];
      items.push(makeItem(
        'publish',
        repo,
        `Repo reaper's unpushed-work publish path keeps failing — targets stay held`,
        [
          `The repo-reap record on ${repo} shows the unpushed-work publish path failing — ${publishRuns} of the last ${windowRuns.length} recorded run(s) carried publish-family holds, and the latest run still holds ${publishActions.length} action(s) on ${reasons.map((r) => `'${fieldText(r, 60)}'`).join(', ')}. These holds are only recordable on live-mode runs (publish() short-circuits to 'would-push' in dry-run), so live records exist in the shared report/log.`,
          '',
          `Before reaping any worktree or clone with unpushed commits, repo_reap.py runs the fork-only publish.sh under a REAP-<hash> job and requires a RESULT PR or RESULT EMPTY receipt — the only preservation path those commits have. publish-failed means a nonzero exit or missing RESULT line, publisher-unavailable means publish_cmd is missing/unexecutable or runs_dir unset, publish-identity-unknown means the repo_key/default_ref/ashlrai-namespace check failed. A broken leg pins every unpushed target permanently — safe, but the duplicates the reaper exists to clear never clear. ${CADENCE_NOTE}`,
          '',
          EVIDENCE,
          '',
          `Find which leg fails: reproduce publish() against one held target by hand (dry-run first — the standing spawn never passes --apply and going live is a separate Security-pinned change). Check the publish_cmd path and runs_dir in the effective config, the repo's remote.origin.url against the ashlrai/ namespace check, and the REAP-*.publish receipt the last attempt left under the runs dir. contrib/mac/repo_reap.py and publish.sh are pinned ops machinery — prepare the evidence for Security review rather than editing or re-pinning them from a session. If the latest runs came back clean — report no-change and name the evidence. ${NO_CHANGE}`,
        ].join('\n'),
      ));
    }

    // Coverage cell: clone holds on the permanent coverage reasons.
    const coverageActions = latest.actions.filter(isCoverageHold);
    if (coverageActions.length >= REPO_REAP_COVERAGE_MIN_CLONES) {
      const byReason = new Map<string, number>();
      for (const a of coverageActions) {
        const key = a.reason ?? 'unparsed';
        byReason.set(key, (byReason.get(key) ?? 0) + 1);
      }
      const reasonLine = [...byReason.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([r, n]) => `'${fieldText(r, 60)}' ×${n}`)
        .join(', ');
      const heldNote = latest.source === 'report' && latest.report !== null
        ? ` The latest report (mtime ~${ageText(reportAgeMs)} old) tallies ${latest.report.held ?? 'an unknown number of'} held action(s) overall${latest.report.belowFloor === true ? ' and reads disk free below the 100 GB floor' : ''}.`
        : '';
      items.push(makeItem(
        'coverage',
        repo,
        `${coverageActions.length} duplicate clone(s) sit in permanent coverage holds`,
        [
          `The latest recorded repo-reap run on ${repo} holds ${coverageActions.length} clone(s) on permanent coverage reasons — ${reasonLine}.${heldNote}`,
          '',
          'These holds are by design: publish.sh carries only the checked-out tree\'s commits, so clones holding stashes (stash-unpublished), local-only tags, unpushed work on other branches, attached worktrees, or no matching canonical clone can never be preserved — and can never be reaped. The accumulation is the finding: duplicate clones the standing reaper must keep forever while disk fills.',
          '',
          EVIDENCE,
          '',
          `Examples: ${examplesText(coverageActions.map((a) => a.body))}. Decide per clone: extend the preservation path (stashes to patch files, tags to notes, branches to bundles — each a pinned-machinery change needing Security review and re-pin), publish the state by hand then let the reaper take the clone, or accept the hold. Verify the live set before acting — the report is a snapshot, rewritten every run. ${NO_CHANGE}`,
        ].join('\n'),
      ));
    }

    // Stranded cell: identical hold/refused signatures streaking the tail.
    if (runs.length > 0) {
      const streaks = new Map<string, { sig: string; kind: string; action: string; body: string; streak: number }>();
      // For each unique stranded signature, count consecutive newest runs containing it.
      const sigRuns = new Map<string, Set<number>>();
      runs.forEach((run, i) => {
        const seen = new Set<string>();
        for (const a of run.actions) {
          if (!strandedEligible(a.action, a.reason)) continue;
          const sig = repoReapSignature(a.kind, a.action, a.remainder);
          if (seen.has(sig)) continue;
          seen.add(sig);
          const set = sigRuns.get(sig) ?? new Set<number>();
          set.add(i);
          sigRuns.set(sig, set);
        }
      });
      for (const [sig, idxs] of sigRuns) {
        let streak = 0;
        for (let i = runs.length - 1; i >= 0; i--) {
          if (idxs.has(i)) streak += 1;
          else break;
        }
        if (streak >= REPO_REAP_STRANDED_MIN_RUNS) {
          const probe = runs[runs.length - 1]!.actions.find(
            (a) => strandedEligible(a.action, a.reason) && repoReapSignature(a.kind, a.action, a.remainder) === sig,
          );
          streaks.set(sig, {
            sig,
            kind: probe?.kind ?? '',
            action: probe?.action ?? '',
            body: probe?.remainder ?? sig,
            streak,
          });
        }
      }
      if (streaks.size > 0) {
        const top = [...streaks.values()]
          .sort((a, b) => b.streak - a.streak || a.sig.localeCompare(b.sig))
          .slice(0, PROMPT_EXAMPLES_MAX);
        // Every named signature streaks at least this many consecutive
        // newest runs — the honest shared lower bound (per-signature
        // streaks are quoted individually below).
        const minStreak = Math.min(...[...streaks.values()].map((s) => s.streak));
        const spanNote = `streaking identically in at least ${minStreak} consecutive recorded run(s) — at the writer's 30-minute cadence that is at least ~${Math.floor((minStreak - 1) * 30 / 60)} hour(s)`;
        items.push(makeItem(
          'stranded',
          repo,
          `${streaks.size} repo-reap target(s) streak identical hold signatures across the retained log tail`,
          [
            `${streaks.size} repo-reap target signature(s) on ${repo} ${spanNote} (the log's newest append is ~${ageText(logAgeMs)} old): ${top.map((s) => `${displayBody(s.body)} (${s.streak} run(s))`).join('; ')}${streaks.size > top.length ? `; and ${streaks.size - top.length} more` : ''}.`,
            '',
            'Routine churn resolves — a signature identical across the whole retained tail is a target that is stranded, not busy: process-cwd-inside means a process is parked inside the tree, dirty or claimed means uncommitted work or a leaked claim marker, tracked-or-not-ignored or symlink-or-protected mean the target sits outside what the reaper can safely take, and refused rows are guard hits repeating. Reasons this fold does not recognize count too — a new hold shape streaking is itself drift evidence.',
            '',
            EVIDENCE,
            '',
            `For each named target find what pins it before touching anything: \`lsof +D <path>\` or ps for cwd holds, \`git -C <path> status\` for dirty, queue/keep.txt and queue/run markers for claimed. Unpin deliberately — never force a reap: the standing spawn is dry-run and --apply plus live_enabled is a separate Security-pinned change. If the streaks have since broken or the targets resolved — report no-change and name the evidence. ${NO_CHANGE}`,
          ].join('\n'),
        ));
      }
    }

    // Roots cell: configured roots failing validation in the latest report.
    if (latest.rejectedRoots !== null && latest.rejectedRoots.length > 0) {
      const roots = latest.rejectedRoots;
      items.push(makeItem(
        'roots',
        repo,
        `${roots.length} configured repo-reap root(s) fail validation — coverage shrinks silently`,
        [
          `The latest repo-reap.json on ${repo} records ${roots.length} rejected root(s): ${examplesText(roots.map((r) => `${r.reason ?? 'unparsed'} ${r.root}`))}.`,
          '',
          'valid_root() rejects a configured root as too-broad (the home dir itself or an ancestor), protected (Desktop/Documents-style personal roots, .codex* paths, PROTECTED_NAMES), missing-or-symlink, or — for canonical clones — lacking a .git dir. A rejected root is skipped silently: targets under it are never even scanned, so the reaper\'s coverage shrinks while every report still looks healthy.',
          '',
          EVIDENCE,
          '',
          'Find which side drifted: the effective config (contrib/mac/repo-reap.json when present, else default_config() in repo_reap.py — worktree_roots, clone_roots, cache_roots, log_roots, canonical) or the filesystem state that invalidated the root (a moved directory, a new symlink, a renamed repo). Fix the config or the state deliberately — a too-broad or protected rejection is the guard working, never something to weaken. If the roots validate now — report no-change and name the evidence. ' + NO_CHANGE,
        ].join('\n'),
      ));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? REPO_REAP_MAX_ITEMS, REPO_REAP_ITEM_HARD_MAX));
    return items.slice(0, limit);
  } catch {
    return [];
  }
}
