/**
 * Release announce observation journal → self-improvement backlog items.
 *
 * runDefaultReleaseAnnouncement (src/core/fleet/release-live-announce.ts)
 * fires on every leader tick and is the fleet's only scheduled reader of
 * the release milestones: fetchLatestRelease confirms the newest GitHub
 * release's desktop assets uploaded ('published'), readPublicReleaseFeed
 * confirms the public updater feed serves that version ('feed-ready'),
 * and the announce posts to the owner thread only when BOTH are observed.
 * Until the observation journal existed, the NOT-live case was invisible:
 * planReleaseAnnouncement simply declined to post, the announce state
 * stayed unadvanced, and a release whose updater feed never came up — or
 * whose publication never confirmed — looked identical to a quiet week.
 * release-milestones-sent.jsonl and release-live-sent.jsonl record only
 * SENT notices; a never-live release wrote nothing anywhere a fold
 * could count.
 *
 * appendReleaseLiveObservation now writes one bounded row per announce
 * read to <leaderRoot>/release-live-observations.jsonl — consecutive
 * identical verdicts collapse to one row per 30-minute heartbeat, any
 * status or reason change writes immediately. releaseLiveBacklogItems
 * folds a milestone that stays dark across days into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    tail; nothing is written and no command is run. A missing journal,
 *    a failed read, a frozen journal or any fold failure yields no items
 *    rather than throwing into discovery.
 *  - Two dark kinds, published first. 'published-dark' is the release
 *    fact itself unconfirmed (missing/draft/mismatched release or
 *    desktop-asset evidence); 'feed-dark' is publication observed but
 *    the updater feed not serving the version. A row whose published
 *    milestone is dark classifies published-dark regardless of the feed
 *    milestone — the root cause precedes its cascade. Rows that are
 *    live, malformed, foreign-repo or missing the milestone needed to
 *    judge are skipped, never counted.
 *  - Persistence, not a single bad read. A cell emits only when the
 *    journal's NEWEST row still records the same (kind, version) dark
 *    milestone AND the cell has at least RELEASE_LIVE_MIN_ROWS adverse
 *    rows across RELEASE_LIVE_MIN_DAYS distinct UTC days spanning
 *    RELEASE_LIVE_MIN_SPAN_MS — one dark observation can be a transient
 *    GitHub or feed blip; a milestone dark across days and still dark
 *    at the newest row is a stuck pipeline. A recovered milestone stops
 *    re-adding (item ids name the (kind, version) episode, never the
 *    counts), and a newer release supersedes an older version's cell.
 *  - Freshness is required: the announce pass journals at most every
 *    heartbeat while it runs, so a newest row older than
 *    RELEASE_LIVE_FRESH_MS — or dated past the future tolerance — means
 *    the journal is frozen and cannot evidence a current darkness.
 *  - Degradation is stated, never hidden: when the bounded tail read
 *    stopped early the prompt says so.
 *  - Fleet machinery only: the journal describes this install's release
 *    pipeline for ashlrai/phantom — items emit only for the fleet's own
 *    repository, the same last-segment rule the sibling feeds apply.
 *
 * The pass journal (release-announce.jsonl) is a second fold in this file.
 * runReleaseAnnouncement appends one row per invocation — outcome
 * ok|locked|error, the stage it reached, and the release observation or
 * an explicit null — because the milestone journal cannot see a throw, a
 * lock refusal, or a read that returned no release. Stuck not-live
 * milestones stay with releaseLiveBacklogItems: that journal already
 * carries the milestone reason, and a second not-live item would queue
 * the same stall twice.
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { leaderRoot } from '../vision/leader-memo.js';
import { releaseAnnounceJournalPath, releaseLiveObservationsPath } from '../fleet/release-live-announce.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** Bounded tail of the observation journal — ~4 MiB covers months of heartbeat-deduped rows. */
export const RELEASE_LIVE_TAIL_BYTES = 4 * 1024 * 1024;
/** Only rows inside this window count toward recurrence. */
const RELEASE_LIVE_WINDOW_MS = 7 * DAY_MS;
/** The newest journal row must be this fresh — the announce pass heartbeats every 30 minutes while alive. */
const RELEASE_LIVE_FRESH_MS = 24 * 60 * 60 * 1000;
/** A row dated further than this ahead of the fold clock is unusable. */
const RELEASE_LIVE_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
/** Adverse rows a (kind, version) cell needs before it can be called recurring. */
export const RELEASE_LIVE_MIN_ROWS = 8;
/** Distinct UTC days those rows must span. */
export const RELEASE_LIVE_MIN_DAYS = 2;
/** Minimum elapsed time between a cell's first and newest adverse row. */
export const RELEASE_LIVE_MIN_SPAN_MS = 6 * 60 * 60 * 1000;
/** Most items one call may emit (the still-dark gate admits at most one today). */
export const RELEASE_LIVE_MAX_ITEMS = 4;
const RELEASE_LIVE_ITEM_HARD_MAX = 8;
/** Backlog title cap mirrored from validBacklogItem. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: release evidence is this repo's machinery. */
const FLEET_REPO = 'ashlrai/phantom';
/** The only repository the announce pass observes (REPO in release-live-announce.ts). */
const JOURNAL_REPO = 'ashlrai/phantom';

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const MAX_REASON_CHARS = 200;

export interface ReleaseLiveItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Journal path override (tests); defaults to <leaderRoot>/release-live-observations.jsonl. */
  journalPath?: string;
  /** Most items one call emits (default RELEASE_LIVE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring freshness, windows and spans (default: now). */
  now?: Date;
}

// ---------------------------------------------------------------------------
// Journal rows — the writer's schema, validated on the way in
// ---------------------------------------------------------------------------

type DarkKind = 'feed-dark' | 'published-dark';

interface JournalMilestone {
  stage: string;
  status: string;
  reason: string | null;
}

interface ObservationRow {
  atMs: number;
  at: string;
  version: string;
  live: boolean;
  published: JournalMilestone | null;
  feedReady: JournalMilestone | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function utcDay(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(0, 10);
}

function cleanReason(reason: string | null): string {
  if (reason === null) return 'unrecorded';
  const trimmed = reason.trim();
  return trimmed === '' ? 'unrecorded' : trimmed.slice(0, MAX_REASON_CHARS);
}

function parseMilestone(value: unknown): JournalMilestone | null {
  if (!isRecord(value)) return null;
  const stage = value['stage'];
  const status = value['status'];
  if (typeof stage !== 'string' || typeof status !== 'string') return null;
  const reason = value['reason'];
  return {
    stage,
    status,
    reason: typeof reason === 'string' ? reason.slice(0, MAX_REASON_CHARS * 2) : null,
  };
}

/**
 * Parse one journal line into the fields the fold needs, or null when the
 * row cannot be trusted: wrong schema version, missing/invalid timestamp,
 * foreign repo, non-semver version, non-boolean live flag, or a milestones
 * array without the object shape the writer emits. Live rows parse fine —
 * they are healthy context, filtered later.
 */
function parseObservationRow(line: string): ObservationRow | null {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return null; }
  if (!isRecord(row) || row['v'] !== 1) return null;
  if (typeof row['repo'] !== 'string' || row['repo'].toLowerCase() !== JOURNAL_REPO) return null;
  if (typeof row['version'] !== 'string' || !VERSION_PATTERN.test(row['version'])) return null;
  if (typeof row['live'] !== 'boolean') return null;
  const at = row['at'];
  if (typeof at !== 'string') return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  if (!Array.isArray(row['milestones'])) return null;
  let published: JournalMilestone | null = null;
  let feedReady: JournalMilestone | null = null;
  for (const raw of row['milestones']) {
    const milestone = parseMilestone(raw);
    if (milestone === null) continue;
    if (milestone.stage === 'published' && published === null) published = milestone;
    else if (milestone.stage === 'feed-ready' && feedReady === null) feedReady = milestone;
  }
  return { atMs, at, version: row['version'], live: row['live'], published, feedReady };
}

/**
 * The dark milestone one row records, or null when the row is healthy or
 * cannot be judged. 'published-dark' wins over 'feed-dark': an unconfirmed
 * release fact precedes whatever the feed read said. A published-observed
 * row with no parseable feed-ready milestone is skipped rather than
 * guessed — absence of the milestone is not evidence of darkness.
 */
function classifyRow(row: ObservationRow): { kind: DarkKind; milestone: JournalMilestone } | null {
  if (row.live) return null;
  if (row.published === null) return null;
  if (row.published.status !== 'observed') return { kind: 'published-dark', milestone: row.published };
  if (row.feedReady !== null && row.feedReady.status !== 'observed') {
    return { kind: 'feed-dark', milestone: row.feedReady };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fold — dark cells derived from one bounded tail read
// ---------------------------------------------------------------------------

/** One emittable (kind, version) dark episode. */
export interface ReleaseLiveCell {
  kind: DarkKind;
  version: string;
  /** Adverse rows inside the window, chronological. */
  rows: ObservationRow[];
  /** The milestone sightings behind the rows (status + reason per row). */
  sightings: { atMs: number; at: string; status: string; reason: string | null }[];
  daysObserved: number;
  firstDay: string;
  firstAtMs: number;
  newestAtMs: number;
  newestAt: string;
  /** Reason tally across the cell's sightings, most frequent first. */
  reasons: { reason: string; count: number }[];
}

/**
 * Pure: derive the emittable dark cells from the journal's parsed rows.
 * The newest row overall must be fresh, not future-dated, and itself
 * adverse — a cell only speaks while its (kind, version) is the journal's
 * current dark state. Missing journals, failed reads, frozen journals,
 * healthy releases and malformed rows all yield nothing.
 */
export function releaseLiveCells(
  rows: readonly ObservationRow[],
  nowMs: number,
): ReleaseLiveCell[] {
  if (rows.length === 0) return [];
  // Append order breaks timestamp ties: rows sharing an `at` were written
  // in file order, so the later line is the journal's newest word.
  let newest = rows[0]!;
  for (const row of rows) if (row.atMs >= newest.atMs) newest = row;
  if (nowMs - newest.atMs > RELEASE_LIVE_FRESH_MS ||
    newest.atMs - nowMs > RELEASE_LIVE_FUTURE_TOLERANCE_MS) return [];
  const newestDark = classifyRow(newest);
  if (newestDark === null) return [];

  const windowStart = nowMs - RELEASE_LIVE_WINDOW_MS;
  const cells = new Map<string, ReleaseLiveCell>();
  const days = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.atMs < windowStart) continue;
    const dark = classifyRow(row);
    if (dark === null) continue;
    const key = `${dark.kind}${row.version}`;
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = {
        kind: dark.kind, version: row.version, rows: [], sightings: [],
        daysObserved: 0, firstDay: '', firstAtMs: row.atMs,
        newestAtMs: row.atMs, newestAt: row.at, reasons: [],
      };
      cells.set(key, cell);
      days.set(key, new Set());
    }
    cell.rows.push(row);
    cell.sightings.push({ atMs: row.atMs, at: row.at, status: dark.milestone.status, reason: dark.milestone.reason });
    if (row.atMs < cell.firstAtMs) cell.firstAtMs = row.atMs;
    if (row.atMs > cell.newestAtMs) { cell.newestAtMs = row.atMs; cell.newestAt = row.at; }
    days.get(key)!.add(utcDay(row.atMs));
  }

  const out: ReleaseLiveCell[] = [];
  for (const [key, cell] of cells) {
    // The still-dark gate: only the episode the journal's newest row
    // currently records may emit — a healed or superseded cell goes quiet.
    if (newestDark.kind !== cell.kind || newest.version !== cell.version) continue;
    const daySet = days.get(key)!;
    if (cell.rows.length < RELEASE_LIVE_MIN_ROWS ||
      daySet.size < RELEASE_LIVE_MIN_DAYS ||
      cell.newestAtMs - cell.firstAtMs < RELEASE_LIVE_MIN_SPAN_MS) continue;
    const tally = new Map<string, number>();
    for (const sighting of cell.sightings) {
      const reason = cleanReason(sighting.reason);
      tally.set(reason, (tally.get(reason) ?? 0) + 1);
    }
    cell.daysObserved = daySet.size;
    cell.firstDay = [...daySet].sort()[0]!;
    cell.reasons = [...tally.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
    out.push(cell);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const NO_CHANGE = 'If the dark milestone is explained — a deliberate release hold, a feed publish still in flight inside its normal window, a GitHub or CDN incident already tracked, or a transient read failure that healed after this read — report no-change and name the evidence.';

function spanText(cell: ReleaseLiveCell): string {
  const hours = Math.max(1, Math.round((cell.newestAtMs - cell.firstAtMs) / HOUR_MS));
  return hours >= 48 ? `~${Math.round(hours / 24)} day(s)` : `~${hours}h`;
}

function journalNote(tail: LedgerTailRead | null): string[] {
  if (tail !== null && tail.state === 'read' && tail.truncated) {
    return [
      'The bounded tail read truncated older journal rows — figures count only the retained tail, so days and spans may understate the episode.',
      '',
    ];
  }
  return [];
}

function reasonsText(cell: ReleaseLiveCell): string {
  return cell.reasons.map(({ reason, count }) => `'${reason}' ×${count}`).join(', ');
}

const KIND_BODY: Record<DarkKind, (cell: ReleaseLiveCell) => string> = {
  'feed-dark': (cell) =>
    `The 'published' milestone is observed — every declared desktop asset uploaded — but the 'feed-ready' milestone stays 'unknown': the public updater feed (readPublicReleaseFeed in src/core/fleet/release-live-notice.ts, the manifest desktop installs poll for updates) has not served v${cell.version} within the observer's freshness bound. While it stays dark, runReleaseAnnouncement's planReleaseAnnouncement declines to post 'live', the announce state stays unadvanced and retries every leader tick, fleet desktops never see the update, and until this journal the whole stall was invisible. The observer's recorded reasons name the failure arm: 'feed unavailable or unsupported' (no usable feed evidence read — the feed URL unreachable, malformed, or serving nothing parseable), 'repository or version mismatch' (the feed names a different repo or an older version than the release tag), 'stale or invalid observation timestamp' (feed evidence older than the 5-minute bound). Check the release workflow's feed-publish step — the job that regenerates and uploads the update manifest the feed URL serves — whether the feed is stuck on a stale manifest or an older version, CDN or cache propagation, and whether the feed URL itself answers.`,
  'published-dark': (cell) =>
    `The 'published' milestone stays 'unknown': fetchLatestRelease cannot confirm the release fact for v${cell.version} — the tag's GitHub release missing, still draft or prerelease, a repo/tag mismatch, an unparsable publishedAt, or desktopAssetReason reporting the desktop asset evidence missing or malformed ('desktop asset evidence missing or malformed; retry' when the asset list itself cannot be judged). Until publication confirms, the announce pass cannot call the release live even if the feed already serves it, and before this journal the stuck state left no trace. Check the release's asset state on GitHub (\`gh release view v${cell.version} --repo ashlrai/phantom\`), the release workflow's asset-upload job and its logs, and whether the recorded reason names a specific missing asset.`,
};

/** The production journal path — the announce state dir is the Leader root. */
function defaultJournalPath(): string {
  return releaseLiveObservationsPath(leaderRoot());
}

function releaseLivePrompt(
  cell: ReleaseLiveCell,
  tail: LedgerTailRead | null,
  repo: string,
  journalPath: string,
): string {
  const milestoneName = cell.kind === 'feed-dark' ? 'feed-ready' : 'published';
  return [
    `Phantom's leader release-announce pass has been observing the newest GitHub release's updater milestones on every leader tick, and the '${milestoneName}' milestone has stayed dark for ${repo} — the release pipeline (or the feed it feeds) is stuck in a state that, until the observation journal, left no trace anywhere.`,
    '',
    'Recorded observation evidence (append-only journal values, never estimates):',
    `- Journal: release-live-observations.jsonl under the Leader state dir — appendReleaseLiveObservation writes one row per announce read (src/core/fleet/release-live-announce.ts, wired into runDefaultReleaseAnnouncement on every leader tick) and collapses consecutive identical verdicts to one row per 30-minute heartbeat.`,
    `- ${cell.rows.length} adverse '${cell.kind}' row(s) for v${cell.version} across ${cell.daysObserved} distinct UTC day(s) — first ${cell.firstDay}, newest observation ${cell.newestAt} — spanning ${spanText(cell)}; the journal's newest row still records the same dark milestone, so the stall is current rather than a single bad read.`,
    `- Recorded '${milestoneName}' milestone reason(s): ${reasonsText(cell)}.`,
    ...journalNote(tail),
    '',
    KIND_BODY[cell.kind](cell),
    '',
    `The journal lives at ${journalPath} — read it with a bounded tail before trusting interior history. Its only reader until this fold was none: the announce pass wrote sent-notice ledgers (release-milestones-sent.jsonl, release-live-sent.jsonl) only for milestones that succeeded, so a never-live release recorded nothing. \`phm fleet release-live\` runs the same milestone observation on demand for a manual check. ${NO_CHANGE}`,
  ].join('\n');
}

function releaseLiveItem(
  cell: ReleaseLiveCell,
  tail: LedgerTailRead | null,
  repo: string,
  journalPath: string,
): CloudBacklogItem {
  const title = cell.kind === 'feed-dark'
    ? `Release v${cell.version}: updater feed still not serving it ${spanText(cell)} after publish`
    : `Release v${cell.version}: publication still unconfirmed ${spanText(cell)} after tag`;
  return {
    id: `release-live-${cell.kind}-${cell.version}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: scrubSecrets(releaseLivePrompt(cell, tail, repo, journalPath)),
    area: 'release-live',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for release milestones the announce pass keeps observing
 * dark — the updater feed not serving a published release, or the
 * release's own publication unconfirmed — across days in the observation
 * journal. Total: a missing journal, a failed read, a frozen journal,
 * healthy milestones or any fold failure yields no items rather than
 * throwing into discovery.
 */
export async function releaseLiveBacklogItems(
  opts: ReleaseLiveItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const journalPath = opts.journalPath ?? defaultJournalPath();
    const tail = await readLedgerTail(journalPath, RELEASE_LIVE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const rows: ObservationRow[] = [];
    for (const line of tail.text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      const row = parseObservationRow(trimmed);
      if (row !== null) rows.push(row);
    }
    const cells = releaseLiveCells(rows, nowMs);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? RELEASE_LIVE_MAX_ITEMS, RELEASE_LIVE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => releaseLiveItem(cell, tail, repo, journalPath));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Pass journal — throws, lock refusals, and reads that returned no release
// ---------------------------------------------------------------------------

/** Items one call may emit. Four error stages plus locked and unobserved. */
export const RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS = 8;
const RELEASE_ANNOUNCE_ITEM_HARD_MAX = 8;
/** Evidence window: the sibling fleet-evidence convention. */
export const RELEASE_ANNOUNCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps. */
const RELEASE_ANNOUNCE_FUTURE_SKEW_MS = 60_000;
/** Adverse rows a cell needs inside the window before the count means recurring. */
export const RELEASE_ANNOUNCE_MIN_ROWS = 3;
/** Distinct UTC days the adverse evidence must span. */
export const RELEASE_ANNOUNCE_MIN_DAYS = 2;
/** Bounded tail. The writer caps the file at 1 MiB, so 2 MiB covers it. */
const RELEASE_ANNOUNCE_TAIL_BYTES = 2 * 1024 * 1024;
const ANNOUNCE_MAX_TITLE_CHARS = 200;
const ANNOUNCE_FIELD_MAX = 160;

const ANNOUNCE_OUTCOMES = new Set(['ok', 'locked', 'error']);
const ANNOUNCE_STAGES = ['read', 'lock', 'post', 'write'] as const;
type AnnounceStage = typeof ANNOUNCE_STAGES[number];
const ANNOUNCE_STAGE_SET = new Set<string>(ANNOUNCE_STAGES);

export interface ReleaseAnnounceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Journal override (default: <leaderRoot>/release-announce.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default RELEASE_ANNOUNCE_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window, ms epoch (default: now). */
  now?: number;
}

/** One validated pass-journal row. */
export interface ReleaseAnnounceRow {
  atMs: number;
  utcDay: string;
  outcome: 'ok' | 'locked' | 'error';
  stage: AnnounceStage;
  /**
   * 'unobserved' when the row carries release:null, 'observed' for a
   * well-formed release object, 'absent' when the key is missing (the
   * read never returned — unknown, never counted as unobserved).
   */
  release: 'absent' | 'unobserved' | 'observed';
  version: string | null;
  live: boolean | null;
  detail: string | null;
  posted: number | null;
}

const announceIsObj = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function announceFieldText(value: unknown, max = ANNOUNCE_FIELD_MAX): string {
  if (typeof value !== 'string') return '';
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * Pure: validate one parsed journal line. Returns null on contract drift.
 * `release` presence is significant: an absent key means the read never
 * returned, an explicit null means it returned nothing usable.
 */
function parseAnnounceRow(value: unknown): ReleaseAnnounceRow | null {
  if (!announceIsObj(value) || value['v'] !== 1) return null;
  const at = value['at'];
  if (typeof at !== 'string') return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs)) return null;
  const outcome = value['outcome'];
  if (typeof outcome !== 'string' || !ANNOUNCE_OUTCOMES.has(outcome)) return null;
  const stage = value['stage'];
  if (typeof stage !== 'string' || !ANNOUNCE_STAGE_SET.has(stage)) return null;

  let release: ReleaseAnnounceRow['release'] = 'absent';
  let version: string | null = null;
  let live: boolean | null = null;
  let detail: string | null = null;
  if ('release' in value) {
    const recorded = value['release'];
    if (recorded === null) {
      release = 'unobserved';
    } else if (announceIsObj(recorded)) {
      const recordedVersion = recorded['version'];
      const recordedLive = recorded['live'];
      const recordedDetail = recorded['detail'];
      if (typeof recordedVersion !== 'string' || recordedVersion.length > 64 || typeof recordedLive !== 'boolean'
        || (recordedDetail !== null && recordedDetail !== undefined && typeof recordedDetail !== 'string')) return null;
      release = 'observed';
      version = recordedVersion;
      live = recordedLive;
      detail = typeof recordedDetail === 'string' ? announceFieldText(recordedDetail, 300) || null : null;
    } else {
      return null;
    }
  }

  let posted: number | null = null;
  if ('posted' in value) {
    const count = value['posted'];
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
    posted = count;
  }
  for (const key of ['installed', 'announced', 'installedAnnounced'] as const) {
    if (key in value && value[key] !== null && typeof value[key] !== 'string') return null;
  }
  return {
    atMs, utcDay: new Date(atMs).toISOString().slice(0, 10),
    outcome: outcome as ReleaseAnnounceRow['outcome'],
    stage: stage as AnnounceStage,
    release, version, live, detail, posted,
  };
}

/**
 * Pure: parse journal text into validated rows plus the count of
 * timestamped JSON objects that failed the writer's contract. Non-JSON
 * lines are ignored, never evidence.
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
      if (announceIsObj(value)) invalidRows += 1;
      continue;
    }
    rows.push(row);
  }
  return { rows, invalidRows };
}

export interface AnnounceCellStat {
  kind: 'error' | 'locked' | 'unobserved';
  stage: AnnounceStage | null;
  count: number;
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface ReleaseAnnounceFold {
  records: number;
  outsideWindow: number;
  cells: Map<string, AnnounceCellStat>;
}

const announceCellKey = (kind: AnnounceCellStat['kind'], stage: AnnounceStage | null): string =>
  `${kind}:${stage ?? '-'}`;

function bumpAnnounceCell(stat: AnnounceCellStat, row: ReleaseAnnounceRow): void {
  stat.count += 1;
  stat.days.add(row.utcDay);
  stat.firstMs = stat.firstMs === null ? row.atMs : Math.min(stat.firstMs, row.atMs);
  stat.lastMs = stat.lastMs === null ? row.atMs : Math.max(stat.lastMs, row.atMs);
}

/**
 * Pure: fold validated rows into adverse cells. Not-live observations are
 * context only — releaseLiveCells already turns a dark milestone into work.
 */
export function foldReleaseAnnounceEvidence(
  rows: readonly ReleaseAnnounceRow[],
  opts: { nowMs: number; windowMs?: number },
): ReleaseAnnounceFold {
  const windowMs = opts.windowMs ?? RELEASE_ANNOUNCE_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + RELEASE_ANNOUNCE_FUTURE_SKEW_MS;
  const cells = new Map<string, AnnounceCellStat>();
  let records = 0;
  let outsideWindow = 0;
  const add = (kind: AnnounceCellStat['kind'], stage: AnnounceStage | null, row: ReleaseAnnounceRow): void => {
    const key = announceCellKey(kind, stage);
    let cell = cells.get(key);
    if (cell === undefined) {
      cell = { kind, stage, count: 0, days: new Set(), firstMs: null, lastMs: null };
      cells.set(key, cell);
    }
    bumpAnnounceCell(cell, row);
  };
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) {
      outsideWindow += 1;
      continue;
    }
    records += 1;
    if (row.outcome === 'error') add('error', row.stage, row);
    else if (row.outcome === 'locked') add('locked', null, row);
    if (row.release === 'unobserved') add('unobserved', null, row);
  }
  return { records, outsideWindow, cells };
}

export interface AnnounceContext {
  postedPasses: number;
  observedRows: number;
  unobservedRows: number;
  absentRows: number;
}

/** Pure: context tallies the prompts quote. Nothing here emits an item. */
export function announceContext(
  rows: readonly ReleaseAnnounceRow[],
  window: { startMs: number; untilMs: number },
): AnnounceContext {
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

interface AnnounceSignal {
  id: string;
  title: string;
  prompt: string;
}

const ANNOUNCE_EVIDENCE = 'The evidence is <home>/.ashlr/vision/leader/release-announce.jsonl — recordAnnounceJournal in src/core/fleet/release-live-announce.ts appends one bounded row per runReleaseAnnouncement invocation ({v:1, at, outcome: ok|locked|error, stage: read|lock|post|write, release: {version, live, detail}|null, installed, announced, installedAnnounced, posted}; versions, booleans, counts and timestamps only, never message text; the file keeps a whole-row tail under 1 MiB). Stuck not-live milestones are a different journal: release-live-observations.jsonl, folded by releaseLiveBacklogItems.';

const ANNOUNCE_NO_CHANGE = 'If the journal has since recorded healthy passes (ok rows with this signal\'s rows absent or below the recurring bars inside the window), the failing stage traces to a since-fixed dependency, or the only missing piece is owner-side — report no-change and name the evidence.';

function announceContextLine(ctx: AnnounceContext, records: number, truncated: boolean): string {
  const bound = truncated ? 'at least ' : '';
  return `Inside the 7-day window the journal holds ${bound}${records} valid pass row(s): ${ctx.postedPasses} ok pass(es) posted a message, ${ctx.observedRows} row(s) carried a release observation, ${ctx.unobservedRows} recorded release:null and ${ctx.absentRows} carried no release key (the read never returned).`;
}

const STAGE_NAME: Record<AnnounceStage, string> = {
  read: 'the release/installed reads',
  lock: 'the state-lock acquisition',
  post: 'the owner-thread post',
  write: 'the state-file write',
};

function stageFailure(stage: AnnounceStage): string {
  switch (stage) {
    case 'read':
      return 'fetchLatestRelease, the feed read, readInstalled or ensurePrivateDirectory threw — the GitHub API or local bundle read is failing every pass.';
    case 'lock':
      return 'acquireLocalStoreLockWithOutcome threw rather than returning a refusal — the lock machinery itself is broken, distinct from ordinary \'locked\' contention.';
    case 'post':
      return 'deps.post threw — the owner thread (postLeaderMessage) is refusing or erroring, so no announcement can land; the state file correctly stays unadvanced and every pass retries.';
    case 'write':
      return 'writePrivateFileAtomic on release-announce.json threw after the posts — messages may have gone out while the state did not advance, so the next pass can post them again.';
    default: {
      const _never: never = stage;
      return _never;
    }
  }
}

function passErrorSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): AnnounceSignal {
  const stage = cell.stage ?? 'read';
  const stageText = STAGE_NAME[stage];
  return {
    id: `release-announce-pass-error-${stage}`,
    title: `Release announcement pass keeps failing at ${stageText}`,
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} 'error' row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s), all dying at ${stageText}.`,
      '',
      announceContextLine(ctx, records, truncated),
      '',
      `A '${stage}'-stage error means ${stageFailure(stage)}`,
      '',
      'What is in scope: reproduce the failing stage against a scratch leader state dir, and fix the throwing dependency in this repository — the leader-thread post path (src/core/vision/leader-thread.ts), the lock helper (src/core/fleet/local-store-lock.ts), the private-file helpers (src/core/verse/preferences.ts) or the release readers (src/core/fleet/release-live-notice.ts, src/core/app-update-status.ts). Do not weaken the live verdict: a release is live only when both the published milestone and the updater feed are observed.',
      '',
      ANNOUNCE_EVIDENCE,
      '',
      ANNOUNCE_NO_CHANGE,
    ].join('\n'),
  };
}

function passLockedSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): AnnounceSignal {
  return {
    id: 'release-announce-pass-locked',
    title: 'Release announcement pass keeps losing the state lock',
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} 'locked' row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s) — each one read the release and then found release-announce.json.lock held.`,
      '',
      announceContextLine(ctx, records, truncated),
      '',
      'The lock is acquireLocalStoreLockWithOutcome on release-announce.json.lock. \'locked\' is the pass\'s deliberate skip when another runReleaseAnnouncement holds it. Occasional contention is expected; this many refusals across days means passes are overlapping or a stuck lock is being refused. The lock only guards the sync section, and releaseLocalStoreLock runs in a finally.',
      '',
      'What is in scope: reproduce by holding release-announce.json.lock in a scratch stateDir and calling runReleaseAnnouncement; check src/core/fleet/local-store-lock.ts and every caller of runReleaseAnnouncement (src/core/vision/leader.ts announceRelease).',
      '',
      ANNOUNCE_EVIDENCE,
      '',
      ANNOUNCE_NO_CHANGE,
    ].join('\n'),
  };
}

function releaseUnobservedSignal(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): AnnounceSignal {
  return {
    id: 'release-announce-release-unobserved',
    title: 'Release announcement keeps observing no usable release',
    prompt: [
      `Phantom's release-live announcement pass recorded ${cell.count} row(s) inside the 7-day window across ${cell.days.size} distinct UTC day(s) carrying release:null — readLiveRelease returned no announceable release.`,
      '',
      announceContextLine(ctx, records, truncated),
      '',
      'readLiveRelease returns null when fetchLatestRelease finds no release, the newest is a draft or prerelease, its tag is not semver, or the version check fails — and fetchLatestRelease returns null on a gh api failure or a release row that fails validation. The milestone journal does not record this case: appendReleaseLiveObservation writes nothing when the release is null. Rows whose read threw carry no release key and are the pass-error cells, not this one.',
      '',
      'What is in scope: run `gh api repos/ashlrai/phantom/releases/latest` and check whether a draft or prerelease is newest, and whether fetchLatestRelease in src/core/fleet/release-live-notice.ts drifted from the API payload. Do not treat a missing release as live.',
      '',
      ANNOUNCE_EVIDENCE,
      '',
      ANNOUNCE_NO_CHANGE,
    ].join('\n'),
  };
}

function announceSignalFor(cell: AnnounceCellStat, ctx: AnnounceContext, records: number, truncated: boolean): AnnounceSignal {
  switch (cell.kind) {
    case 'error':
      return passErrorSignal(cell, ctx, records, truncated);
    case 'locked':
      return passLockedSignal(cell, ctx, records, truncated);
    case 'unobserved':
      return releaseUnobservedSignal(cell, ctx, records, truncated);
    default: {
      const _never: never = cell.kind;
      return _never;
    }
  }
}

/**
 * Backlog items for the release-announcement pass journal on `repo`.
 * A missing journal, an unreadable read or any fold failure yields no
 * items rather than throwing into discovery. Not-live releases are not
 * items here; releaseLiveBacklogItems owns that stall.
 */
export async function releaseAnnounceBacklogItems(
  opts: ReleaseAnnounceItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const nowMs = opts.now ?? Date.now();
    const windowMs = opts.windowMs ?? RELEASE_ANNOUNCE_WINDOW_MS;
    const journalPath = opts.journalPath ?? releaseAnnounceJournalPath(leaderRoot());
    const ledger = await readLedgerTail(journalPath, RELEASE_ANNOUNCE_TAIL_BYTES);
    if (ledger.state !== 'read') return [];

    const { rows } = parseReleaseAnnounceJournal(ledger.text);
    const windowStart = nowMs - windowMs;
    const until = nowMs + RELEASE_ANNOUNCE_FUTURE_SKEW_MS;
    const fold = foldReleaseAnnounceEvidence(rows, { nowMs, windowMs });
    const ctx = announceContext(rows, { startMs: windowStart, untilMs: until });

    const ready = [...fold.cells.values()].filter(
      (cell) => cell.count >= RELEASE_ANNOUNCE_MIN_ROWS && cell.days.size >= RELEASE_ANNOUNCE_MIN_DAYS,
    );
    const order = (cell: AnnounceCellStat): number => {
      if (cell.kind === 'error') return ANNOUNCE_STAGES.indexOf(cell.stage ?? 'read');
      if (cell.kind === 'locked') return ANNOUNCE_STAGES.length;
      return ANNOUNCE_STAGES.length + 1;
    };
    ready.sort((a, b) => order(a) - order(b));
    const limit = Math.max(1, Math.min(opts.limit ?? RELEASE_ANNOUNCE_BACKLOG_MAX_ITEMS, RELEASE_ANNOUNCE_ITEM_HARD_MAX));
    return ready.slice(0, limit).map((cell) => {
      const signal = announceSignalFor(cell, ctx, fold.records, ledger.truncated);
      return {
        id: signal.id,
        title: signal.title.slice(0, ANNOUNCE_MAX_TITLE_CHARS),
        prompt: scrubSecrets(signal.prompt),
        area: 'release-announce',
        priority: 3 as const,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      };
    });
  } catch {
    return [];
  }
}
