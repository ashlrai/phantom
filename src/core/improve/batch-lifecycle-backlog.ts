/**
 * Dispatchd batch-session lifecycle event journal → self-improvement
 * backlog items.
 *
 * Task batching (RQ-QUEUE-BATCH-1, per-line sessions since
 * RQ-BATCH-SESSIONS-2) groups related ready lines into one RQ-BATCH-*
 * session per repo and code area. dispatchd.py brackets every bundle's
 * life with lines on the runs-root <runs>/dispatch-events.log:
 *
 *   YYYY-MM-DD HH:MM:SS BATCH <bid> <n> tasks repo=<repo> area=<area> lane=<lane> size_target=<n>
 *   YYYY-MM-DD HH:MM:SS BATCH_RELEASED <bid> <n> tasks requeued (<why>)
 *   YYYY-MM-DD HH:MM:SS BATCH_REAPED <bid> done=<d> skipped=<s> failed=<f> deferred=<df> unreported=<u> requeued=<r> size[<lane>] <old>-><new> (<tune-why>)
 *   YYYY-MM-DD HH:MM:SS BUNDLE_MEMBER_KEPT <bid> <job> kept (<class>)
 *   YYYY-MM-DD HH:MM:SS KEPT <bid> bundle worktree <detail>
 *
 * BATCH records the claim: the manifest queue/batches/<bid>.json is
 * written, every member's .batched lease and .batch-attempts receipt
 * land, and batch_claim rows hit metrics/jobs.jsonl. The bundle id
 * itself then enters the ordinary launch path, and exactly one of two
 * endings is journaled:
 *
 *  - BATCH_RELEASED — the bundle died before its session ran.
 *    release_batch() requeues every member line (attempt refunded),
 *    marks each handled 'released' in the manifest, and the bundle id
 *    never requeues. The recorded <why> is release_batch's caller
 *    vocabulary: 'launch held' (the wrapper printed PAUSED/HELD —
 *    usage/auth backoff or an operator hold), 'launch interrupted'
 *    (empty launch output and no .base — the dispatcher went away
 *    mid-launch), 'launch skipped' (SKIPPED: BRANCH_IN_WORKTREE),
 *    'launch failed' (the launcher exited nonzero), 'route lock busy'
 *    (the market-claim ready.lock acquisition timed out after the
 *    route decisions were persisted) and 'spawn failed' (the fork
 *    itself raised — host process/memory exhaustion, which also
 *    lands a FORK_FAILED line and a concurrency backoff).
 *  - BATCH_REAPED — the session finished and reap_batch() folded the
 *    per-member checklist outcomes: done/skipped hand each line to its
 *    own per-job publish, while failed, deferred and unreported members
 *    are requeued to ready.tsv alone. deferred is two things the tally
 *    cannot split: a member whose checklist claimed done/skipped but
 *    member_prepared() found no prepared worktree (demoted with the
 *    synthetic reason 'Member worktree was not prepared for this
 *    session.') and a member that reported deferred/blocked outright.
 *    unreported is a member with no checklist line at all — or a 'done'
 *    line left unticked, which parse_outcomes refuses as evidence —
 *    so the session never accounted for it. size[<lane>] records the
 *    batch session's lane and the tune() size move that same reap
 *    persisted to queue/batch-tuning.json.
 *
 * Two further receipts cover worktrees the batch path could not retire
 * cleanly: BUNDLE_MEMBER_KEPT fires inside requeue_member when
 * retire_member_worktree answers a kept-* class (git status failed,
 * worktree remove/move refused) — the member's changes survive under
 * wt/.bundle-failed and its line returns solo — and `KEPT <bid>
 * bundle worktree ...` fires when the bundle's own checklist worktree
 * holds edits outside BRIDGE_NOTES.md or refuses removal.
 *
 * Until now none of these kinds had a reader. batch-tuning-backlog.ts
 * folds only queue/batch-tuning.json — the tune() size moves — and a
 * released bundle never reaches tune() at all, while the unreported
 * and deferred tallies, the release reasons and the kept-worktree
 * receipts existed only as journal lines. A batch pipeline that keeps
 * forming claims which die before launch, sessions that keep leaving
 * members unreported, or members whose worktrees were never prepared
 * looked like ordinary quiet ticks between BATCH lines. This feed
 * carries the recorded lifecycle into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The runs-root dispatch-events.log is read once through
 *    readLedgerTail's bounded no-follow tail; nothing is written and
 *    no network is touched. A missing, unreadable or oversized-tail-
 *    miss yields no items. The candidate-order trap applies here too:
 *    the planner-side queue/dispatch-events.log is a DIFFERENT stream —
 *    this feed reads the runs-root file the dispatcher appends to.
 *  - Rows count only under the writer's contract: a parseable
 *    'YYYY-MM-DD HH:MM:SS' stamp inside the window (the log's local
 *    wall time read as UTC, the same convention the sibling folds
 *    apply), an RQ-BATCH-* bundle id in the fleet identifier shape,
 *    the kind's own field layout, and non-negative integer tallies.
 *    Free-text tails (the release reason, the tune verdict, the kept
 *    detail) are normalized, scrubbed and capped before they reach a
 *    prompt; a body that fails its shape is malformed, never guessed.
 *  - Recurring means recorded across days: a release reason emits on
 *    BATCH_RELEASE_MIN_EVENTS releases across
 *    BATCH_RELEASE_MIN_DAYS distinct UTC days; a lane's unreported or
 *    deferred members emit on BATCH_MEMBER_MIN_COUNT member tasks
 *    across BATCH_MEMBER_MIN_DAYS distinct UTC days; kept worktrees
 *    emit on BATCH_KEPT_MIN_EVENTS across the same days — one bad
 *    afternoon is an incident, not a pattern.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound, and
 *    bundles formed but neither released nor reaped inside the window
 *    are in-flight or outside the retained tail — context, never
 *    evidence of loss.
 *  - Fleet machinery only: the journal describes this install's
 *    dispatcher and queue, so items emit only when the backlog
 *    target's repository name is 'phantom'. Dedup is downstream: item
 *    ids hash the cell identity — a release reason or lane name,
 *    never counts or timestamps — so a refresh re-derives the same
 *    ids while the pattern persists and a quiet window stops
 *    re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; cells are per release reason, per lane and one kept cell. */
export const BATCH_LIFECYCLE_BACKLOG_MAX_ITEMS = 10;
const BATCH_LIFECYCLE_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const BATCH_LIFECYCLE_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal — the same 8 MiB the sibling
 * fleet folds read this log at. BATCH lines are rare next to the
 * per-tick gauges, so the tail covers far more than the window;
 * prompts state any truncation as a lower bound.
 */
const BATCH_LIFECYCLE_TAIL_BYTES = 8 * 1024 * 1024;
/** Releases of one reason needed inside the window before the count means recurring churn. */
export const BATCH_RELEASE_MIN_EVENTS = 3;
/** Distinct UTC days the release evidence must span — the recurring bar every sibling feed applies. */
export const BATCH_RELEASE_MIN_DAYS = 2;
/**
 * Unreported or deferred member tasks a lane needs inside the window —
 * several members across several bundles, since one partially reported
 * batch is ordinary noise.
 */
export const BATCH_MEMBER_MIN_COUNT = 6;
/** Distinct UTC days the member-tally evidence must span. */
export const BATCH_MEMBER_MIN_DAYS = 2;
/** Kept-worktree receipts needed inside the window before they read as recurring. */
export const BATCH_KEPT_MIN_EVENTS = 3;
/** Distinct UTC days the kept evidence must span. */
export const BATCH_KEPT_MIN_DAYS = 2;
/** Journal path under the runs dir: the runs-ROOT file dispatchd appends to (never queue/dispatch-events.log, a different stream). */
export const BATCH_LIFECYCLE_EVENTS_RELATIVE = 'dispatch-events.log';
/** The fleet's own repository label: dispatch evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Bundle ids the writer emits are always RQ-BATCH-*; anything else on these kinds is not its contract. */
const BATCH_ID = /^RQ-BATCH-[A-Za-z0-9._-]+$/;
/** Member job ids are the fleet's JID shape. */
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** Lane identifiers inside size[<lane>] and lane= fields. */
const LANE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Free-text tails are unbounded journal text; normalize, scrub and cap before use. */
const MAX_TEXT_CHARS = 120;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface BatchLifecycleItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding dispatch-events.log; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default BATCH_LIFECYCLE_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/dispatch-events.log). */
  journalPath?: string;
  /** Most items one call emits (default BATCH_LIFECYCLE_BACKLOG_MAX_ITEMS, hard-capped). */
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
 * Journal free text is flattened, scrubbed and capped before it can
 * reach a title or prompt — the same fieldText convention the
 * controller and market-posture folds apply.
 */
function fieldText(value: string, max = MAX_TEXT_CHARS): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * The log's local wall-time stamps carry no zone; reading them as UTC
 * keeps every row on one clock — the same convention
 * ready-lock-backlog.ts and remap-backlog.ts apply to this journal.
 */
function eventMs(date: string, clock: string): number {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(clock)) return NaN;
  const ms = Date.parse(date + 'T' + clock + 'Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

interface Seen {
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

const seenTouch = (seen: Seen, ms: number): void => {
  seen.days.add(dayOfMs(ms));
  seen.firstMs = seen.firstMs === null ? ms : Math.min(seen.firstMs, ms);
  seen.lastMs = seen.lastMs === null ? ms : Math.max(seen.lastMs, ms);
};

/** One release reason's in-window evidence. */
export interface ReleaseCell {
  /** Normalized release reason (the release_batch caller's vocabulary, lowercased). */
  reason: string;
  /** BATCH_RELEASED lines recorded for the reason inside the window. */
  releases: number;
  /** Member tasks the releases requeued (the <n> tasks field summed). */
  members: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

/** One batch lane's in-window reap tallies. */
export interface LaneCell {
  /** The batch session's lane, from the REAPED row's size[<lane>] field. */
  lane: string;
  /** Reaped bundles recorded on the lane inside the window. */
  reaped: number;
  /** Member tasks tallied unreported across those bundles. */
  unreported: number;
  /** Reaped bundles that recorded at least one unreported member. */
  unreportedBundles: number;
  /** Member tasks tallied deferred across those bundles. */
  deferred: number;
  /** Reaped bundles that recorded at least one deferred member. */
  deferredBundles: number;
  /** Member tasks tallied failed — the members' own outcome, context only. */
  failed: number;
  /** Member tasks tallied done or skipped — the success side, context only. */
  completed: number;
  /** The newest recorded tune verdict (size move + reason), context only. */
  lastTune: string | null;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

/** The kept-worktree receipts' in-window evidence. */
export interface KeptCell {
  /** BUNDLE_MEMBER_KEPT + bundle-worktree KEPT lines recorded inside the window. */
  events: number;
  /** Of those, BUNDLE_MEMBER_KEPT member-worktree retire refusals. */
  memberKept: number;
  /** Of those, `KEPT <bid> bundle worktree` bundle-checklist retire refusals. */
  bundleKept: number;
  /** Normalized kept-detail classes with their counts (bounded). */
  reasons: Map<string, number>;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface BatchLifecycleFold {
  /** BATCH lines recorded inside the window — bundles claimed. */
  formed: number;
  /** Member tasks the formed bundles carried. */
  formedMembers: number;
  releases: Map<string, ReleaseCell>;
  lanes: Map<string, LaneCell>;
  kept: KeptCell;
  /** Timestamped lines that failed the event or body shape. */
  malformedLines: number;
}

const EVENT = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([A-Z][A-Z0-9_-]{0,63})(?: (.*))?$/;
const BATCH_FORMED = /^([A-Za-z0-9._-]+) (\d+) tasks\b/;
const RELEASED = /^([A-Za-z0-9._-]+) (\d+) tasks requeued \(([^()]*)\)\s*$/;
const REAPED = /^([A-Za-z0-9._-]+) done=(\d+) skipped=(\d+) failed=(\d+) deferred=(\d+) unreported=(\d+) requeued=(\d+) size\[([A-Za-z0-9._-]+)\] (\d+)->(\d+) \(([^()]*)\)\s*$/;
const MEMBER_KEPT = /^([A-Za-z0-9._-]+) ([A-Za-z0-9._-]+) (.*)$/;
const BUNDLE_WORKTREE_KEPT = /^([A-Za-z0-9._-]+) bundle worktree\b(.*)$/;

const newRelease = (reason: string): ReleaseCell =>
  ({ reason, releases: 0, members: 0, days: new Set(), firstMs: null, lastMs: null });

const newLane = (lane: string): LaneCell =>
  ({
    lane, reaped: 0, unreported: 0, unreportedBundles: 0, deferred: 0, deferredBundles: 0,
    failed: 0, completed: 0, lastTune: null, days: new Set(), firstMs: null, lastMs: null,
  });

const newKept = (): KeptCell =>
  ({ events: 0, memberKept: 0, bundleKept: 0, reasons: new Map(), days: new Set(), firstMs: null, lastMs: null });

const keptReason = (detail: string): string => {
  const text = fieldText(detail, 60).toLowerCase();
  if (text === '') return 'unrecorded';
  const member = /kept \(([^()]*)\)/.exec(text);
  if (member !== null) {
    const cls = member[1]!.trim();
    return cls === '' ? 'unrecorded' : cls.slice(0, 40);
  }
  if (text.includes('changes outside')) return 'changes-outside-notes';
  if (text.includes('remove failed')) return 'remove-failed';
  return text.slice(0, 40);
};

/**
 * Pure: fold one journal tail into batch-lifecycle cells. Only
 * BATCH-family lines inside [nowMs - windowHours, nowMs] count; other
 * event kinds, out-of-window rows and bodies that fail the writer's
 * field layout are skipped. Bundle ids must carry the RQ-BATCH-*
 * prefix the writer always emits; member ids and lane names must hold
 * the fleet identifier shapes.
 */
export function foldBatchLifecycleEvents(text: string, nowMs: number, windowHours: number): BatchLifecycleFold {
  const fold: BatchLifecycleFold = {
    formed: 0, formedMembers: 0, releases: new Map(), lanes: new Map(), kept: newKept(), malformedLines: 0,
  };
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  for (const line of text.split('\n')) {
    const m = EVENT.exec(line);
    if (!m) {
      // A timestamped row that fails the event shape is corrupt; unrelated
      // non-event text (a partial append) is simply not evidence.
      if (/^\d{4}-\d{2}-\d{2} /.test(line)) fold.malformedLines += 1;
      continue;
    }
    const ms = eventMs(m[1]!, m[2]!);
    if (!Number.isFinite(ms)) { fold.malformedLines += 1; continue; }
    if (ms < since || ms > until) continue;
    const kind = m[3]!;
    const rest = m[4];
    if (kind !== 'BATCH' && kind !== 'BATCH_RELEASED' && kind !== 'BATCH_REAPED'
      && kind !== 'BUNDLE_MEMBER_KEPT' && kind !== 'KEPT') continue;

    if (kind === 'BATCH') {
      const body = rest === undefined ? null : BATCH_FORMED.exec(rest);
      if (body === null || !BATCH_ID.test(body[1]!)) { fold.malformedLines += 1; continue; }
      const members = Number(body[2]);
      if (!Number.isSafeInteger(members) || members <= 0) { fold.malformedLines += 1; continue; }
      fold.formed += 1;
      fold.formedMembers += members;
      continue;
    }

    if (kind === 'BATCH_RELEASED') {
      const body = rest === undefined ? null : RELEASED.exec(rest);
      if (body === null || !BATCH_ID.test(body[1]!)) { fold.malformedLines += 1; continue; }
      const members = Number(body[2]);
      const reason = fieldText(body[3]!, 60).toLowerCase().replace(/\s+/g, ' ');
      if (!Number.isSafeInteger(members) || members <= 0 || reason === '') {
        fold.malformedLines += 1;
        continue;
      }
      let cell = fold.releases.get(reason);
      if (cell === undefined) {
        cell = newRelease(reason);
        fold.releases.set(reason, cell);
      }
      cell.releases += 1;
      cell.members += members;
      seenTouch(cell, ms);
      continue;
    }

    if (kind === 'BATCH_REAPED') {
      const body = rest === undefined ? null : REAPED.exec(rest);
      if (body === null || !BATCH_ID.test(body[1]!)) { fold.malformedLines += 1; continue; }
      const lane = body[8]!;
      if (!LANE_ID.test(lane)) { fold.malformedLines += 1; continue; }
      const nums = [body[2], body[3], body[4], body[5], body[6], body[7], body[9], body[10]]
        .map((v) => Number(v));
      if (nums.some((n) => !Number.isSafeInteger(n) || n < 0)) { fold.malformedLines += 1; continue; }
      const [done, skipped, failed, deferred, unreported] = nums;
      let cell = fold.lanes.get(lane);
      if (cell === undefined) {
        cell = newLane(lane);
        fold.lanes.set(lane, cell);
      }
      cell.reaped += 1;
      cell.failed += failed;
      cell.completed += done + skipped;
      cell.unreported += unreported;
      if (unreported > 0) cell.unreportedBundles += 1;
      cell.deferred += deferred;
      if (deferred > 0) cell.deferredBundles += 1;
      const tune = fieldText(body[11]!, 80);
      if (tune !== '') cell.lastTune = tune;
      seenTouch(cell, ms);
      continue;
    }

    if (kind === 'BUNDLE_MEMBER_KEPT') {
      const body = rest === undefined ? null : MEMBER_KEPT.exec(rest);
      if (body === null || !BATCH_ID.test(body[1]!) || !MEMBER_ID.test(body[2]!)) {
        fold.malformedLines += 1;
        continue;
      }
      const detail = fieldText(body[3]!, 80);
      if (!/^kept\b/i.test(detail)) { fold.malformedLines += 1; continue; }
      fold.kept.events += 1;
      fold.kept.memberKept += 1;
      const cls = keptReason(detail);
      fold.kept.reasons.set(cls, (fold.kept.reasons.get(cls) ?? 0) + 1);
      seenTouch(fold.kept, ms);
      continue;
    }

    // kind === 'KEPT': only the bundle-worktree receipts belong to this feed;
    // every other KEPT line is another fold's evidence.
    const body = rest === undefined ? null : BUNDLE_WORKTREE_KEPT.exec(rest);
    if (body === null || !BATCH_ID.test(body[1]!)) continue;
    const detail = fieldText(body[2]!, 80);
    fold.kept.events += 1;
    fold.kept.bundleKept += 1;
    const cls = keptReason(detail === '' ? 'bundle worktree' : detail);
    fold.kept.reasons.set(cls, (fold.kept.reasons.get(cls) ?? 0) + 1);
    seenTouch(fold.kept, ms);
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/** One emittable cell: a release reason, a lane tally breach or the kept aggregate. */
export type BatchLifecycleCell =
  | { kind: 'release'; cell: ReleaseCell }
  | { kind: 'unreported'; cell: LaneCell }
  | { kind: 'deferred'; cell: LaneCell }
  | { kind: 'kept'; cell: KeptCell };

/**
 * Pure: the cells whose recorded evidence reaches the recurring bars —
 * releases of one reason across enough days, a lane's unreported or
 * deferred member tally across enough days, kept worktrees across
 * enough days. Sorted by recorded volume descending so the busiest
 * pattern takes the first item slot; ties break on the cell key.
 */
export function batchLifecycleCells(fold: BatchLifecycleFold): BatchLifecycleCell[] {
  const cells: BatchLifecycleCell[] = [];
  for (const cell of fold.releases.values()) {
    if (cell.releases >= BATCH_RELEASE_MIN_EVENTS && cell.days.size >= BATCH_RELEASE_MIN_DAYS) {
      cells.push({ kind: 'release', cell });
    }
  }
  for (const cell of fold.lanes.values()) {
    if (cell.unreported >= BATCH_MEMBER_MIN_COUNT && cell.days.size >= BATCH_MEMBER_MIN_DAYS) {
      cells.push({ kind: 'unreported', cell });
    }
    if (cell.deferred >= BATCH_MEMBER_MIN_COUNT && cell.days.size >= BATCH_MEMBER_MIN_DAYS) {
      cells.push({ kind: 'deferred', cell });
    }
  }
  if (fold.kept.events >= BATCH_KEPT_MIN_EVENTS && fold.kept.days.size >= BATCH_KEPT_MIN_DAYS) {
    cells.push({ kind: 'kept', cell: fold.kept });
  }
  const volume = (c: BatchLifecycleCell): number =>
    c.kind === 'release' ? c.cell.releases
      : c.kind === 'kept' ? c.cell.events
        : c.kind === 'unreported' ? c.cell.unreported : c.cell.deferred;
  const key = (c: BatchLifecycleCell): string =>
    c.kind === 'release' ? `release:${c.cell.reason}`
      : c.kind === 'kept' ? 'kept'
        : `${c.kind}:${c.cell.lane}`;
  return cells.sort((a, b) => volume(b) - volume(a) || key(a).localeCompare(key(b)));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is dispatch-events.log at the root of the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the runs-ROOT file the pinned dispatcher (contrib/mac/dispatchd.py, managed ops machinery agents never edit live) appends to each tick, a different stream from queue/dispatch-events.log (planner events). BATCH lines record a bundle claim (manifest queue/batches/<bid>.json plus per-member .batched leases and batch_claim rows in metrics/jobs.jsonl); BATCH_RELEASED records release_batch() requeueing every member before the session ran; BATCH_REAPED records reap_batch()\'s per-member checklist tallies and the batcher.tune size move; BUNDLE_MEMBER_KEPT and `KEPT <bid> bundle worktree` record worktrees the batch path could not retire cleanly. Per-member detail lives in queue/batches/<bid>.json results and the task_outcome rows of metrics/jobs.jsonl.';

const NO_CHANGE = 'If the window has rolled forward, the pattern was a one-off host or quota event, the batch path was already retuned or disabled (queue/BATCH_OFF), this checkout is not the fleet repository the journal describes, or the cause is pinned/host-side machinery — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const seenText = (firstMs: number | null, lastMs: number | null): string => {
  const first = isoOrNull(firstMs);
  const last = isoOrNull(lastMs);
  if (first === null || last === null) return '';
  return first === last ? ` Recorded ${first}.` : ` Recorded ${first} through ${last}.`;
};

const dayList = (days: ReadonlySet<string>): string => {
  const list = [...days].sort();
  return list.slice(0, 4).join(', ') + (list.length > 4 ? ` (+${list.length - 4} more)` : '');
};

function releasePrompt(cell: ReleaseCell, formed: number, lowerBound: boolean): string {
  const reason = fieldText(cell.reason, 60);
  const members = cell.members;
  return [
    `Phantom's dispatcher recorded ${cell.releases} batch bundle(s) released before their session launched, every one for reason '${reason}' — ${members} member task(s) requeued in total across ${cell.days.size} distinct UTC day(s) (${dayList(cell.days)}).${seenText(cell.firstMs, cell.lastMs)}${boundNote(lowerBound)}`,
    '',
    `A release means the bundle was claimed — manifest written, member leases taken, batch_claim rows journaled — and then the launch path declined: release_batch() requeues every member line (attempt refunded), marks each handled 'released', and the bundle id never requeues, so the same members can be claimed into a fresh bundle next tick. The recorded reasons and what each means: 'launch held' (the wrapper printed PAUSED/HELD — usage/auth backoff or an operator hold), 'launch interrupted' (empty launch output and no .base — the dispatcher went away mid-launch), 'launch skipped' (SKIPPED: BRANCH_IN_WORKTREE), 'launch failed' (the launcher exited nonzero), 'route lock busy' (the market-claim ready.lock acquisition timed out after route decisions were persisted) and 'spawn failed' (the fork itself raised — host process/memory exhaustion, which also lands a FORK_FAILED line and a concurrency backoff).`,
    '',
    formed > 0
      ? `${formed} bundle(s) were claimed inside the window; bundles still in flight or outside the retained tail are context, not evidence of loss.`
      : 'No BATCH claim lines survived inside the retained window, so the formed-side denominator is unknown.',
    '',
    EVIDENCE,
    '',
    `Find why bundles keep dying for '${reason}' before changing anything: the formation policy lives in contrib/mac/batcher.py (pick_members, size_for, choose_lane) and the session prompt in contrib/mac/batch_sessions.py, the release call sites in contrib/mac/dispatchd.py's launch evaluation — all pinned ops machinery that needs Security review and re-pin before any live change, so what this repository owns is the queue/job lifecycle and fleet code around them. Check whether formation should defer while the target lane is held (a held lane releases every bundle it claims), whether the reason correlates with host pressure (spawn failed, launch interrupted) or worktree collisions (launch skipped), and join metrics/jobs.jsonl batch_claim and task_outcome rows plus queue/batches/*.json manifests for the members that churned.`,
    '',
    `If the window has rolled forward, the releases were a designed backpressure response, the batch path was already retuned or disabled, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unreportedPrompt(cell: LaneCell, lowerBound: boolean): string {
  return [
    `Phantom's dispatcher recorded ${cell.unreported} member task(s) left unreported across ${cell.unreportedBundles} reaped batch(es) on lane '${cell.lane}' — ${cell.deferred} deferred and ${cell.failed} failed member task(s) were tallied beside them — inside the window across ${cell.days.size} distinct UTC day(s) (${dayList(cell.days)}).${seenText(cell.firstMs, cell.lastMs)}${boundNote(lowerBound)}`,
    '',
    `unreported is the batch session's broken accounting: reap_batch() parses the bundle worktree's BRIDGE_NOTES.md checklist (batcher.parse_outcomes — the last checklist line per member wins, an unchecked 'done' is refused as evidence), and a member with no usable line lands 'unreported', is requeued to ready.tsv alone and its batch attempt is spent. Recurrence on one lane means that lane's batch sessions keep failing the per-line contract — the prompt template (contrib/mac/batch_sessions.py render), the session's own follow-through, or a member shape the checklist cannot express.`,
    '',
    `The same reap also tallied ${cell.completed} done/skipped and ${cell.failed} failed member task(s) on this lane — context, since failed members are the lines' own outcomes covered by the outcome learners.`,
    cell.lastTune !== null ? `The newest recorded tune verdict on this lane was '${cell.lastTune}' — the size lever already saw these reaps; this feed covers what size cannot fix.` : 'No tune verdict survived inside the retained window.',
    '',
    EVIDENCE,
    '',
    `Find why lane '${cell.lane}''s batch sessions keep leaving members unreported: read queue/batches/<bid>.json results for the named bundles' per-member reasons, the task_outcome rows in metrics/jobs.jsonl (they carry outcome, reason and model per member), and the lane's finish rows for session length and stall patterns — an unreported member often marks a session that ran out of wall budget before checking the list. The prompt template and checklist contract live in contrib/mac/batch_sessions.py and contrib/mac/batcher.py — pinned ops machinery needing Security review and re-pin; this repository owns the surrounding queue/job lifecycle.`,
    '',
    `If the window has rolled forward, the unreported members traced to one bad session or a since-fixed prompt, the batch path was retuned, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function deferredPrompt(cell: LaneCell, lowerBound: boolean): string {
  return [
    `Phantom's dispatcher recorded ${cell.deferred} member task(s) deferred across ${cell.deferredBundles} reaped batch(es) on lane '${cell.lane}' — ${cell.unreported} unreported and ${cell.failed} failed member task(s) were tallied beside them — inside the window across ${cell.days.size} distinct UTC day(s) (${dayList(cell.days)}).${seenText(cell.firstMs, cell.lastMs)}${boundNote(lowerBound)}`,
    '',
    `deferred covers two cases the tally cannot split: a member whose checklist claimed done or skipped but member_prepared() found no prepared worktree — the .bundle-wt marker did not name this bundle, a .prep-failed receipt exists, or the worktree directory or .base is missing — demoted to deferred with the synthetic reason 'Member worktree was not prepared for this session.'; and a member that reported deferred/blocked outright. Both requeue the line to ready.tsv alone. Recurrence means batch-launch.sh's per-member prep keeps failing for a class of members, or members keep reporting blocked inside sessions that cannot unblock them.`,
    '',
    `The same reap also tallied ${cell.completed} done/skipped and ${cell.unreported} unreported member task(s) on this lane — context for how much of the lane's batch output still lands.`,
    cell.lastTune !== null ? `The newest recorded tune verdict on this lane was '${cell.lastTune}'.` : 'No tune verdict survived inside the retained window.',
    '',
    EVIDENCE,
    '',
    `Find which deferred case dominates before changing anything: queue/batches/<bid>.json results carry each member's recorded reason — 'Member worktree was not prepared for this session.' marks the demotion path, anything else is the session's own report — and metrics/jobs.jsonl task_outcome rows carry the same per-member outcome and reason. For the demotion path check contrib/mac/batch-launch.sh's prep receipts (.bundle-wt, .prep-failed under the runs dir queue/run/) against the members' job shapes; for reported deferrals read what the sessions said blocked them. The wrapper and dispatchd reap paths are pinned ops machinery needing Security review and re-pin.`,
    '',
    `If the window has rolled forward, the deferrals traced to one bad batch or a since-fixed prep path, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function keptPrompt(cell: KeptCell, lowerBound: boolean): string {
  const reasons = [...cell.reasons.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 6)
    .map(([name, n]) => `${fieldText(name, 40)} (${n})`)
    .join(', ');
  return [
    `Phantom's dispatcher recorded ${cell.events} batch worktree retirement(s) that needed supervisor review — ${cell.memberKept} member worktree(s) kept by BUNDLE_MEMBER_KEPT and ${cell.bundleKept} bundle checklist worktree(s) kept by KEPT lines — across ${cell.days.size} distinct UTC day(s) (${dayList(cell.days)}).${seenText(cell.firstMs, cell.lastMs)}${boundNote(lowerBound)}`,
    '',
    `BUNDLE_MEMBER_KEPT fires when requeue_member's retire_member_worktree answers a kept-* class — git status failed, worktree remove refused or the worktree move failed — so the member's changes survive under wt/.bundle-failed and its line returns to ready.tsv solo rather than losing work. KEPT <bid> bundle worktree fires when the bundle's own checklist worktree holds edits outside BRIDGE_NOTES.md or refuses removal. Recurrence means batch sessions keep producing worktrees the auto-retire cannot clean — sessions editing outside their checklist scope, git operations failing on member worktrees, or residue accumulating for a supervisor.`,
    '',
    `Recorded kept classes: ${reasons === '' ? 'none parsed' : reasons}.`,
    '',
    EVIDENCE,
    '',
    `Find what the kept worktrees share: the member keeps land under ~/Projects/ashlrai/wt/.bundle-failed/<job>-<epoch> and the bundle keeps stay at their worktree path — inspect a few for whether the session edited outside its assigned lines (a prompt/scope problem in contrib/mac/batch_sessions.py) or whether git itself is failing (a repo-state or host problem). The retire paths live in contrib/mac/dispatchd.py — pinned ops machinery needing Security review and re-pin; this repository owns the queue/job lifecycle and fleet code around them.`,
    '',
    `If the window has rolled forward, the keeps traced to one session or a since-fixed scope, or the cause is pinned/host-side machinery, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: BatchLifecycleCell, repo: string, formed: number, lowerBound: boolean): CloudBacklogItem {
  const repoField = CLOUD_REPO_PATTERN.test(repo) ? { repo } : {};
  if (cell.kind === 'release') {
    const reason = fieldText(cell.cell.reason, 60);
    return {
      id: `fleet-batch-lifecycle-release-${sha(`release:${reason}`)}`,
      title: `batch releases: '${reason}' bounced ${cell.cell.releases} bundle(s) / ${cell.cell.members} task(s) across ${cell.cell.days.size} day(s)`.slice(0, MAX_TITLE_CHARS),
      prompt: releasePrompt(cell.cell, formed, lowerBound),
      area: 'dispatch-batch-lifecycle',
      priority: 3,
      ...repoField,
    };
  }
  if (cell.kind === 'unreported') {
    const lane = fieldText(cell.cell.lane, 60);
    return {
      id: `fleet-batch-lifecycle-unreported-${sha(`unreported:${lane}`)}`,
      title: `batch unreported: lane '${lane}' left ${cell.cell.unreported} member(s) unchecked across ${cell.cell.days.size} day(s)`.slice(0, MAX_TITLE_CHARS),
      prompt: unreportedPrompt(cell.cell, lowerBound),
      area: 'dispatch-batch-lifecycle',
      priority: 3,
      ...repoField,
    };
  }
  if (cell.kind === 'deferred') {
    const lane = fieldText(cell.cell.lane, 60);
    return {
      id: `fleet-batch-lifecycle-deferred-${sha(`deferred:${lane}`)}`,
      title: `batch deferred: lane '${lane}' had ${cell.cell.deferred} member(s) demoted across ${cell.cell.days.size} day(s)`.slice(0, MAX_TITLE_CHARS),
      prompt: deferredPrompt(cell.cell, lowerBound),
      area: 'dispatch-batch-lifecycle',
      priority: 3,
      ...repoField,
    };
  }
  return {
    id: `fleet-batch-lifecycle-kept-${sha('kept')}`,
    title: `batch worktrees kept: ${cell.cell.events} retirement(s) needed review across ${cell.cell.days.size} day(s)`.slice(0, MAX_TITLE_CHARS),
    prompt: keptPrompt(cell.cell, lowerBound),
    area: 'dispatch-batch-lifecycle',
    priority: 3,
    ...repoField,
  };
}

/**
 * Backlog items for batch-lifecycle cells whose recorded evidence
 * reaches the recurring bars. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function batchLifecycleBacklogItems(opts: BatchLifecycleItemsOptions): Promise<CloudBacklogItem[]> {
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
    const windowHours = opts.windowHours ?? BATCH_LIFECYCLE_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, BATCH_LIFECYCLE_EVENTS_RELATIVE);
    const tail = await readLedgerTail(path, BATCH_LIFECYCLE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldBatchLifecycleEvents(tail.text, nowMs, windowHours);
    const cells = batchLifecycleCells(fold);
    if (cells.length === 0) return [];
    const truncated = tail.truncated;
    const limit = Math.max(1, Math.min(opts.limit ?? BATCH_LIFECYCLE_BACKLOG_MAX_ITEMS, BATCH_LIFECYCLE_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, fold.formed, truncated));
  } catch {
    return [];
  }
}
