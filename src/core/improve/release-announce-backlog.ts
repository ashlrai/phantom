/**
 * Release-live announcement pass journal → self-improvement backlog items.
 *
 * runReleaseAnnouncement (src/core/fleet/release-live-announce.ts) is the
 * pass that tells the owner thread "Phantom vX is published and the update
 * feed is live" and later "Installed vX on this Mac". The Leader tick runs
 * it on every tick (the daemon's ~5-minute cadence plus comms cycles): each
 * pass reads the newest GitHub release, verifies its desktop assets and the
 * public updater feed through observeMilestones, posts through
 * postLeaderMessage under a private state lock, and advances
 * <leaderRoot>/release-announce.json ONLY on a clean pass.
 *
 * Until this feed the pass kept no durable evidence of its own operation:
 * release-announce.json records only announced/installedAnnounced
 * successes, so a pass that kept throwing (a dead leader thread, a state
 * write failure, a release read that never returned), a state lock that
 * kept refusing it, or — the headline case — a published release whose
 * updater feed or desktop assets never verified live (live:false on every
 * pass, the announcement simply never firing) left nothing but a
 * console.error line. runReleaseAnnouncement now appends one bounded row
 * per invocation to <leaderRoot>/release-announce.jsonl — {v:1, at,
 * outcome: ok|locked|error, stage, release:{version,live,detail}|null,
 * installed, announced, installedAnnounced, posted} — versions, booleans,
 * counts and timestamps only, never message text.
 *
 * releaseAnnounceBacklogItems carries the journal into discoverBacklog:
 * recurring pass errors (split by the stage they died in), recurring
 * lock refusals, a release observation that keeps returning nothing, and
 * a release version stuck not-live each become one item.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    tail; nothing is written and no network is touched. A missing,
 *    non-file or unreadable journal yields no items — the pass may simply
 *    never have run (the daemon, comms cycle or `phm leader tick` drives
 *    it), and silence is never evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable ISO
 *    `at` inside the window, outcome inside its closed vocabulary, stage
 *    inside read|lock|post|write, and each optional field well-formed.
 *    Malformed lines are skipped, never guessed; a truncated tail still
 *    folds the retained rows with prompts stating counts as lower bounds.
 *  - 'locked' is the pass's deliberate skip verdict — another invocation
 *    held the state lock — and becomes evidence only at the recurring
 *    bars, since overlapping passes are expected occasionally. 'ok'
 *    rows with posted > 0 are the healthy announcements the prompts
 *    quote as context.
 *  - The not-live cell measures a VERSION, not a pass: release.live ===
 *    false rows for one version must span at least
 *    RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS and still be arriving inside
 *    RELEASE_ANNOUNCE_NOT_LIVE_RECENT_MS of the clock — a release whose
 *    feed verified live stops producing not-live rows (the observation
 *    tracks only the newest release), so an old stuck span that has
 *    since resolved ages out instead of re-queueing.
 *  - Recurring means recorded across days: error and locked cells emit
 *    only at RELEASE_ANNOUNCE_MIN_ROWS verdicts across
 *    RELEASE_ANNOUNCE_MIN_DAYS distinct UTC days inside the window.
 *  - The journal describes this install's release machinery and carries
 *    no repo column, so items emit only when the backlog target's
 *    repository name is 'phantom'. Dedup is downstream: item ids hash
 *    the cell kind and (for not-live) the version — never counts or
 *    timestamps — so a refresh re-derives the same id while the signal
 *    persists and a recovered journal simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the four adverse classes bound the cells. */
export const RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS = 8;
const RELEASE_ANNOUNCE_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const RELEASE_ANNOUNCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, same convention the sibling folds tolerate. */
const RELEASE_ANNOUNCE_FUTURE_SKEW_MS = 60_000;
/** Adverse rows a cell needs inside the window before the count means recurring. */
export const RELEASE_ANNOUNCE_MIN_ROWS = 3;
/** Distinct UTC days the adverse evidence must span — recurring means recorded across days. */
export const RELEASE_ANNOUNCE_MIN_DAYS = 2;
/**
 * A not-live version must show not-live rows spanning at least this long
 * — the publish→feed-ready propagation window is minutes, so a day of
 * continuous not-live evidence is a stuck pipeline, not propagation lag.
 */
export const RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS = 24 * 60 * 60 * 1000;
/**
 * The version's newest not-live row must land inside this recency of the
 * clock for the cell to emit: evidence that stopped arriving means either
 * the release verified live or the pass stopped running — both resolve
 * the signal, and silence is never evidence of a stuck feed.
 */
export const RELEASE_ANNOUNCE_NOT_LIVE_RECENT_MS = 24 * 60 * 60 * 1000;
/**
 * Bounded tail of the append-only journal. The writer caps the file at
 * 1 MiB keeping whole rows, so a 2 MiB tail always covers the whole
 * journal; prompts still state any truncation as a lower bound.
 */
const RELEASE_ANNOUNCE_TAIL_BYTES = 2 * 1024 * 1024;
/** Journal path under the leader state dir — leaderRoot() in vision/leader-memo.ts. */
export const RELEASE_ANNOUNCE_JOURNAL_RELATIVE = 'vision/leader/release-announce.jsonl';
/** The fleet's own repository label: announce evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct not-live reasons quoted inside one prompt before the rest is summarized. */
const DETAIL_MAX = 4;

export interface ReleaseAnnounceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Home for the default journal path (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: <homeDir>/.ashlr/vision/leader/release-announce.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default RELEASE_ANNOUNCE_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window and recency checks, ms epoch (default: now). */
  now?: number;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);
const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Parse — one pass over the journal tail
// ---------------------------------------------------------------------------

/** The writer's closed vocabularies (AnnounceJournalRow in release-live-announce.ts). */
const OUTCOMES = new Set(['ok', 'locked', 'error']);
const STAGES = new Set(['read', 'lock', 'post', 'write']);
/** A semver-shaped release version; anything else cannot name a stuck release. */
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** One validated journal row inside or outside the evidence window. */
export interface ReleaseAnnounceRow {
  atMs: number;
  utcDay: string;
  outcome: 'ok' | 'locked' | 'error';
  stage: 'read' | 'lock' | 'post' | 'write';
  /**
   * The release observation: 'unobserved' when the row carries release:null
   * (readRelease returned nothing usable), 'observed' for a well-formed
   * {version, live, detail?}, 'absent' when the key is missing (an error
   * row whose read never returned — unknown, never counted as unobserved).
   */
  release: 'absent' | 'unobserved' | 'observed';
  /** Observed release version (only when release === 'observed'). */
  version: string | null;
  live: boolean | null;
  /** The not-live reason, scrubbed/capped; null when live or unrecorded. */
  detail: string | null;
  /** ok rows: messages posted this pass. */
  posted: number | null;
}

const isObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
function fieldText(value: unknown, max = FIELD_MAX): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * Pure: validate one parsed journal line into a row. Returns null on any
 * contract drift — the caller counts timestamped-but-invalid lines
 * separately. `release` presence is significant: an absent key means the
 * read never returned (unknown), an explicit null means it returned
 * nothing usable, and an object must carry a bounded version and a
 * boolean live flag or the whole row is off-contract.
 */
function parseAnnounceRow(value: unknown): ReleaseAnnounceRow | null {
  if (!isObj(value) || value['v'] !== 1) return null;
  const at = value['at'];
  if (typeof at !== 'string') return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !OUTCOMES.has(outcome)) return null;
  const stage = value['stage'];
  if (typeof stage !== 'string' || !STAGES.has(stage)) return null;

  let release: ReleaseAnnounceRow['release'] = 'absent';
  let version: string | null = null;
  let live: boolean | null = null;
  let detail: string | null = null;
  if ('release' in value) {
    const r = value['release'];
    if (r === null) {
      release = 'unobserved';
    } else if (isObj(r)) {
      const v = r['version'];
      const l = r['live'];
      const d = r['detail'];
      if (typeof v !== 'string' || v.length > 64 || typeof l !== 'boolean'
        || (d !== null && d !== undefined && typeof d !== 'string')) return null;
      release = 'observed';
      version = v;
      live = l;
      detail = typeof d === 'string' ? fieldText(d, 300) || null : null;
    } else {
      return null;
    }
  }

  let posted: number | null = null;
  if ('posted' in value) {
    const p = value['posted'];
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p < 0) return null;
    posted = p;
  }
  // Optional scalar fields are validated for shape only; they are context,
  // never folded into cells.
  for (const key of ['installed', 'announced', 'installedAnnounced'] as const) {
    if (key in value && value[key] !== null && typeof value[key] !== 'string') return null;
  }
  return {
    atMs, utcDay: dayOfMs(atMs),
    outcome: outcome as ReleaseAnnounceRow['outcome'],
    stage: stage as ReleaseAnnounceRow['stage'],
    release, version, live, detail, posted,
  };
}

/**
 * Pure: parse journal text into validated rows plus the count of
 * timestamped rows that failed the writer's contract. Non-JSON lines
 * (a torn append, stray output) are ignored, never evidence.
 */
export function parseReleaseAnnounceJournal(text: string): { rows: ReleaseAnnounceRow[]; invalidRows: number } {
  const rows: ReleaseAnnounceRow[] = [];
  let invalidRows = 0;
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() === '') continue;
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    const row = parseAnnounceRow(value);
    if (row === null) {
      // Only well-formed JSON that failed the contract counts invalid;
      // unparseable text is a torn append, not a malformed record.
      if (isObj(value)) invalidRows += 1;
      continue;
    }
    rows.push(row);
  }
  return { rows, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** Per-cell evidence accumulated inside the window. */
export interface AnnounceCellStat {
  /** 'error' cells split by stage; 'locked'/'unobserved' are single cells. */
  kind: 'error' | 'locked' | 'unobserved';
  /** Error rows only: the pass stage the throw died in. */
  stage: ReleaseAnnounceRow['stage'] | null;
  count: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  /** ok rows inside the window that posted at least one message (context). */
  posts: number;
}

/** Per-version not-live evidence accumulated inside the window. */
export interface NotLiveStat {
  version: string;
  count: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
  /** Distinct scrubbed not-live reasons, capped at DETAIL_MAX. */
  details: string[];
  detailOverflow: boolean;
}

export interface ReleaseAnnounceFold {
  /** Validated rows inside the window (all outcomes). */
  records: number;
  /** Validated rows outside the window. */
  outsideWindow: number;
  /** Adverse-cell stats keyed `${kind}:${stage ?? '-'}`. */
  cells: Map<string, AnnounceCellStat>;
  /** not-live stats keyed by version. */
  notLive: Map<string, NotLiveStat>;
}

const cellKey = (kind: AnnounceCellStat['kind'], stage: ReleaseAnnounceRow['stage'] | null): string =>
  `${kind}:${stage ?? '-'}`;

function newCell(kind: AnnounceCellStat['kind'], stage: ReleaseAnnounceRow['stage'] | null): AnnounceCellStat {
  return { kind, stage, count: 0, days: new Set(), firstMs: null, lastMs: null, posts: 0 };
}

function newNotLive(version: string): NotLiveStat {
  return { version, count: 0, days: new Set(), firstMs: null, lastMs: null, details: [], detailOverflow: false };
}

function bump(stat: { count: number; days: Set<string>; firstMs: number | null; lastMs: number | null }, row: ReleaseAnnounceRow): void {
  stat.count += 1;
  stat.days.add(row.utcDay);
  stat.firstMs = stat.firstMs === null ? row.atMs : Math.min(stat.firstMs, row.atMs);
  stat.lastMs = stat.lastMs === null ? row.atMs : Math.max(stat.lastMs, row.atMs);
}

/**
 * Pure: fold validated rows into per-cell stats. Only in-window rows
 * count; ok rows feed the posts context and the observation cells,
 * locked rows count toward BOTH their own cell and the observation
 * cells (a refused pass still recorded what it observed), and error
 * rows count toward their stage cell plus the observation cells when
 * the read had already returned. Cells stay advisory until the item
 * builder applies the recurring and not-live bars.
 */
export function foldReleaseAnnounceEvidence(
  rows: readonly ReleaseAnnounceRow[],
  opts: { nowMs: number; windowMs?: number },
): ReleaseAnnounceFold {
  const windowMs = opts.windowMs ?? RELEASE_ANNOUNCE_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + RELEASE_ANNOUNCE_FUTURE_SKEW_MS;
  const cells = new Map<string, AnnounceCellStat>();
  const notLive = new Map<string, NotLiveStat>();
  let records = 0;
  let outsideWindow = 0;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) {
      outsideWindow += 1;
      continue;
    }
    records += 1;

    // Adverse cells: every error row by stage, every lock refusal.
    if (row.outcome === 'error' || row.outcome === 'locked') {
      const kind: AnnounceCellStat['kind'] = row.outcome === 'error' ? 'error' : 'locked';
      const stage = kind === 'error' ? row.stage : null;
      const key = cellKey(kind, stage);
      let cell = cells.get(key);
      if (cell === undefined) {
        cell = newCell(kind, stage);
        cells.set(key, cell);
      }
      bump(cell, row);
    }

    // Observation cells: unobserved counts explicit release:null rows;
    // not-live groups observed live:false rows by version.
    if (row.release === 'unobserved') {
      const key = cellKey('unobserved', null);
      let cell = cells.get(key);
      if (cell === undefined) {
        cell = newCell('unobserved', null);
        cells.set(key, cell);
      }
      bump(cell, row);
    } else if (row.release === 'observed' && row.live === false && row.version !== null && VERSION.test(row.version)) {
      let stat = notLive.get(row.version);
      if (stat === undefined) {
        stat = newNotLive(row.version);
        notLive.set(row.version, stat);
      }
      bump(stat, row);
      if (row.detail !== null) {
        if (stat.details.includes(row.detail)) { /* dedup */ }
        else if (stat.details.length < DETAIL_MAX) stat.details.push(row.detail);
        else stat.detailOverflow = true;
      }
    }
  }
  return { records, outsideWindow, cells, notLive };
}

/** Context tallies the item prompts quote: healthy posts and coverage. */
export interface AnnounceContext {
  /** In-window ok rows that posted at least one message. */
  postedPasses: number;
  /** In-window rows carrying any release observation (ok/locked/error-with-release). */
  observedRows: number;
  /** In-window rows whose release key was explicitly null. */
  unobservedRows: number;
  /** In-window rows whose release key was absent (read never returned). */
  absentRows: number;
}

/**
 * Pure: second pass for the context tallies the prompts quote. Split
 * from the cell fold so the cell stats stay exactly the adverse
 * evidence; nothing here can emit an item.
 */
export function announceContext(rows: readonly ReleaseAnnounceRow[], window: { startMs: number; untilMs: number }): AnnounceContext {
  const ctx: AnnounceContext = { postedPasses: 0, observedRows: 0, unobservedRows: 0, absentRows: 0 };
  for (const row of rows) {
    if (row.atMs < window.startMs || row.atMs > window.untilMs) continue;
    if (row.outcome === 'ok' && row.posted !== null && row.posted > 0) ctx.postedPasses += 1;
    if (row.release === 'observed') ctx.observedRows += 1;
    else if (row.release === 'unobserved') ctx.unobservedRows += 1;
    else ctx.absentRows += 1;
  }
  return ctx;
}

// ---------------------------------------------------------------------------
// Signals — one per emitted cell
// ---------------------------------------------------------------------------

type SignalKind = 'pass-error' | 'pass-locked' | 'release-unobserved' | 'release-not-live';

interface Signal {
  kind: SignalKind;
  /** Identity hashed into the item id for per-entity cells; '' for fixed machinery states. */
  identity: string;
  title: string;
  prompt: string;
}

const EVIDENCE = 'The evidence is <home>/.ashlr/vision/leader/release-announce.jsonl — recordAnnounceJournal in src/core/fleet/release-live-announce.ts appends one bounded row per runReleaseAnnouncement invocation ({v:1, at, outcome: ok|locked|error, stage: read|lock|post|write, release: {version, live, detail}|null, installed, announced, installedAnnounced, posted}; versions, booleans, counts and timestamps only, never message text; the file keeps a whole-row tail under 1 MiB). The pass runs inside the Leader tick (announceRelease in src/core/vision/leader.ts, driven by the daemon\'s tick-hooks and comms cycles) and posts to the owner thread through postLeaderMessage under <leaderRoot>/release-announce.json(.lock); release facts and feed liveness come from observeMilestones in src/core/fleet/release-live-notice.ts. Until the journal existed the pass\'s only durable trace was the announced/installedAnnounced successes in release-announce.json — failures and stuck observations lived only in console.error.';

const NO_CHANGE = 'If the journal has since recorded healthy passes (ok rows with the signal\'s rows absent or below the recurring bars inside the window), the stuck release has verified live or been superseded, the window has rolled forward past the recorded evidence, the failing stage traces to a since-fixed dependency, or the only missing piece is owner-side — report no-change and name the evidence.';

function contextLine(ctx: AnnounceContext, records: number, truncated: boolean): string {
  const bound = truncated ? 'at least ' : '';
  return `Inside the 7-day window the journal holds ${bound}${records} valid pass row(s): ${ctx.postedPasses} ok pass(es) posted a message, ${ctx.observedRows} row(s) carried a release observation, ${ctx.unobservedRows} recorded release:null and ${ctx.absentRows} carried no release key (the read never returned).`;
}

const STAGE_NAME: Record<ReleaseAnnounceRow['stage'], string> = {
  read: 'the release/installed reads',
  lock: 'the state-lock acquisition',
  post: 'the owner-thread post',
  write: 'the state-file write',
};

function passErrorSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): Signal {
  const stage = cell.stage ?? 'read';
  const stageText = STAGE_NAME[stage];
  return {
    kind: 'pass-error',
    identity: `stage:${stage}`,
    title: `Release announcement pass keeps failing at ${stageText}`,
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} 'error' row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s), all dying at ${stageText} — runReleaseAnnouncement journals one row per invocation and this stage is where it threw.`,
      '',
      contextLine(ctx, records, truncated),
      '',
      `The pass (src/core/fleet/release-live-announce.ts) reads the newest release via readLiveRelease, takes <leaderRoot>/release-announce.json.lock, plans with planReleaseAnnouncement and posts each message through deps.post (production: postLeaderMessage on the telegram channel). A '${stage}'-stage error means ${
        stage === 'read' ? 'fetchLatestRelease, the feed read, readInstalled or ensurePrivateDirectory threw — the GitHub API or local bundle read is failing every pass.'
        : stage === 'lock' ? 'acquireLocalStoreLockWithOutcome threw rather than returning a refusal — the lock machinery itself is broken, distinct from ordinary \'locked\' contention.'
        : stage === 'post' ? 'deps.post threw — the owner thread (postLeaderMessage → telegram transport) is refusing or erroring, so no announcement can land; the state file correctly stays unadvanced and every pass retries.'
        : 'writePrivateFileAtomic on release-announce.json threw after the posts — messages may have gone out while the state did not advance, so the next pass can post them again (the transport\'s own dedupe is the only fence).'
      }`,
      '',
      'What is in scope: reproduce the failing stage against the live leader state dir (~/.ashlr/vision/leader), check the daemon logs around leader ticks for the console.error line the pass still emits, and fix the throwing dependency in this repository — the leader-thread post path (src/core/vision/leader-thread.ts), the lock helper (src/core/fleet/local-store-lock.ts), the private-file helpers (src/core/verse/preferences.ts) or the release readers (src/core/fleet/release-live-notice.ts, src/core/app-update-status.ts). If the stage has since gone quiet inside the window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function passLockedSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): Signal {
  return {
    kind: 'pass-locked',
    identity: '',
    title: 'Release announcement pass keeps losing the state lock',
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} 'locked' row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s) — every one a pass that read the release observation and then found <leaderRoot>/release-announce.json.lock held by another invocation.`,
      '',
      contextLine(ctx, records, truncated),
      '',
      'The lock is acquireLocalStoreLockWithOutcome on release-announce.json.lock — non-blocking, so \'locked\' is the pass\'s deliberate skip: another runReleaseAnnouncement (a second leader tick overlapping a slow pass, a comms cycle, a manual `phm leader tick`) held it. Occasional contention is expected; this many refusals across days means passes are either running back-to-back (each holding the lock through its GitHub reads? no — the lock only guards the sync section, so holds should be milliseconds) or a stuck/abandoned lock file is being refused forever. Check whether releaseLocalStoreLock always runs (the finally covers the locked section; a crash mid-section can strand the lock until its stale-breaker), whether two drivers invoke the pass more often than the tick cadence, and whether local-store-lock\'s stale detection matches this lock\'s shape.',
      '',
      'What is in scope: reproduce by holding release-announce.json.lock in a scratch stateDir and calling runReleaseAnnouncement; check src/core/fleet/local-store-lock.ts acquire/release/stale-breaker behavior and every caller of runReleaseAnnouncement/runDefaultReleaseAnnouncement (src/core/vision/leader.ts announceRelease). If locked rows have stopped inside the window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function releaseUnobservedSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): Signal {
  return {
    kind: 'release-unobserved',
    identity: '',
    title: 'Release announcement keeps observing no usable release',
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s) carrying release:null — readLiveRelease returned no announceable release on every one of them.`,
      '',
      contextLine(ctx, records, truncated),
      '',
      'readLiveRelease (src/core/fleet/release-live-announce.ts) returns null when fetchLatestRelease finds no release, the newest is a draft or prerelease, its tag is not semver, or the version check fails — and fetchLatestRelease itself returns null on any gh api failure, non-zero exit, oversized or malformed JSON, or a release row that fails its field validation. For ashlrai/phantom a published release always exists, so a sustained run of nulls means the GitHub read is failing (auth, rate limit, API shape drift, gh missing) or the newest release is stuck as a draft/prerelease the pass deliberately skips. Rows whose read threw entirely carry no release key and are counted separately — those are the pass-error cells, not this one.',
      '',
      'What is in scope: run `gh api repos/ashlrai/phantom/releases/latest` and the tag-scoped read by hand to see which leg fails, check whether a draft or prerelease is newest, and whether fetchLatestRelease\'s validation in src/core/fleet/release-live-notice.ts drifted from the real API payload. If observations have since returned releases inside the window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

function releaseNotLiveSignal(stat: NotLiveStat, ctx: AnnounceContext, records: number, truncated: boolean, spanHours: number): Signal {
  const details = stat.details.length === 0 ? '' : ` Recorded not-live reasons: ${stat.details.join(' | ')}${stat.detailOverflow ? ' | …' : ''}.`;
  return {
    kind: 'release-not-live',
    identity: `version:${stat.version}`,
    title: `Release ${stat.version} has been published but never verified live for ${Math.floor(spanHours)}h+`,
    prompt: [
      `Phantom's release-live announcement pass observed release ${stat.version} with live:false on ${stat.count} row(s) inside the 7-day window spanning ${Math.floor(spanHours)} hour(s) across ${stat.days.size} distinct UTC day(s) — and the newest such row is still inside the last 24 hours, so the release has never verified live as of the latest evidence.`,
      '',
      contextLine(ctx, records, truncated),
      '',
      `live requires BOTH milestone stages observed: 'published' (the GitHub release fact matches repo/tag, is not a draft, and — for ashlrai/phantom — carries every declared desktop asset uploaded: ashlr-phantom-<v>.tgz(.sig), Phantom_<v>_aarch64.app.tar.gz(.sig), manifest.json(.sig), latest.json) and 'feed-ready' (the public updater feed latest.json serves that version within the freshness bounds). A version stuck not-live for a day means the release pipeline shipped a tag whose assets or updater feed never completed — users cannot get the release even though it exists. ${details}`,
      '',
      'What is in scope: check the release\'s assets on GitHub (`gh api repos/ashlrai/phantom/releases/tags/v' + stat.version + '`), whether the desktop publisher workflow finished, whether latest.json on the release feed serves the version, and which stage\'s reason the journal\'s detail field names. If the release has since verified live or a newer release superseded it inside the window — report no-change and name the evidence.',
      '',
      EVIDENCE,
      '',
      NO_CHANGE,
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Public fold
// ---------------------------------------------------------------------------

/**
 * Backlog items for the release-announcement pass journal on `repo`.
 * Total: another repository, a missing journal, an unreadable read or
 * any fold failure yields no items rather than throwing into discovery.
 */
export async function releaseAnnounceBacklogItems(
  opts: ReleaseAnnounceItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = opts.now ?? Date.now();
    const windowMs = opts.windowMs ?? RELEASE_ANNOUNCE_WINDOW_MS;
    const homeDir = opts.homeDir ?? homedir();
    const journalPath = opts.journalPath ?? join(homeDir, '.ashlr', ...RELEASE_ANNOUNCE_JOURNAL_RELATIVE.split('/'));
    const ledger = await readLedgerTail(journalPath, RELEASE_ANNOUNCE_TAIL_BYTES);
    if (ledger.state !== 'read') return [];

    const { rows } = parseReleaseAnnounceJournal(ledger.text);
    const windowStart = nowMs - windowMs;
    const until = nowMs + RELEASE_ANNOUNCE_FUTURE_SKEW_MS;
    const fold = foldReleaseAnnounceEvidence(rows, { nowMs, windowMs });
    const ctx = announceContext(rows, { startMs: windowStart, untilMs: until });

    const signals: Signal[] = [];
    for (const cell of fold.cells.values()) {
      if (cell.count < RELEASE_ANNOUNCE_MIN_ROWS || cell.days.size < RELEASE_ANNOUNCE_MIN_DAYS) continue;
      if (cell.kind === 'error') signals.push(passErrorSignal(cell, ctx, fold.records, ledger.truncated));
      else if (cell.kind === 'locked') signals.push(passLockedSignal(cell, ctx, fold.records, ledger.truncated));
      else signals.push(releaseUnobservedSignal(cell, ctx, fold.records, ledger.truncated));
    }
    for (const stat of fold.notLive.values()) {
      if (stat.firstMs === null || stat.lastMs === null) continue;
      const spanMs = stat.lastMs - stat.firstMs;
      if (spanMs < RELEASE_ANNOUNCE_NOT_LIVE_SPAN_MS) continue;
      if (nowMs - stat.lastMs > RELEASE_ANNOUNCE_NOT_LIVE_RECENT_MS) continue;
      signals.push(releaseNotLiveSignal(stat, ctx, fold.records, ledger.truncated, spanMs / 3_600_000));
    }

    const limit = Math.max(1, Math.min(opts.limit ?? RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS, RELEASE_ANNOUNCE_ITEM_HARD_MAX));
    return signals.slice(0, limit).map((signal) => ({
      id: signal.identity === ''
        ? `release-announce-${signal.kind}`
        : `release-announce-${signal.kind}-${sha(signal.identity)}`,
      title: signal.title.slice(0, MAX_TITLE_CHARS),
      prompt: signal.prompt,
      area: 'release-announcement',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    }));
  } catch {
    return [];
  }
}
