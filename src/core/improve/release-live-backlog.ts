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
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { leaderRoot } from '../vision/leader-memo.js';
import { releaseLiveObservationsPath } from '../fleet/release-live-announce.js';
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
