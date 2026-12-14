/**
 * Grok Bot changelog-watch tick journal recurring adverse cells →
 * self-improvement backlog items.
 *
 * `grokbot_changelog_watch.py` (RQ-GROKBOT-CHANGELOG-WATCH-1,
 * contrib/mac/grokbot_changelog_watch.py) is one deterministic daily
 * tick — no model turn, no credentials, public GETs only — fired by
 * the com.ashlr.grokbot-changelog-watch LaunchAgent
 * (contrib/mac/com.ashlr.grokbot-changelog-watch.plist.in,
 * StartInterval 86400, RunAtLoad false; the README install sketch is
 * staged, not loaded). Each tick reads the public Grok Bot changelog
 * RSS feed (GROKBOT_WATCH_CHANGELOG_RSS, default
 * https://x.ai/changelog/bot/rss.xml, falling back to the changelog
 * HTML page at GROKBOT_WATCH_CHANGELOG_PAGE) and the public docs
 * pages under GROKBOT_WATCH_DOCS_INDEX (https://docs.x.ai/grok-bot),
 * then files each NEW (url, heading) pair as a draft queue prompt
 * `RQ-GROKBOT-IDEA-<hash>.md` plus an index.jsonl row under
 * ~/.ashlr-runs/staged/changelog-ideas/ (GROKBOT_WATCH_STATE_DIR
 * overrides the state dir). Drafts are staged for review — promotion
 * into ready.tsv is a human or leader decision — and the tick never
 * appends to the queue itself.
 *
 * Every log() call prints `<local-ts> GROKBOT_WATCH <msg>` through
 * stdout; launchd's StandardOutPath appends them to
 * <runs>/logs/grokbot-changelog-watch.out.log (the plist's
 * __LOG_DIR__ is $HOME/.ashlr-runs/logs) and stderr to the sibling
 * .err.log. The journal's vocabulary is the tick's own outcome
 * surface:
 *
 *  - `changelog rss items=N` / `changelog rss unparseable, falling
 *    back to html` / `changelog rss fetch failed, falling back to
 *    html` — the RSS leg's verdict; unparseable means the feed
 *    fetched but its XML shape broke, fetch-failed means the bounded
 *    GET returned None (timeout, HTTP error, oversized body or a
 *    refused scheme);
 *  - `changelog html entries=N` / `changelog html fetch failed` —
 *    the HTML fallback leg; `changelog html fetch failed` is reached
 *    only after the RSS path already produced nothing, so it is the
 *    changelog leg's terminal failure;
 *  - `docs index fetch failed` — the docs leg's terminal failure
 *    (docs_candidates returns None and the leg contributes nothing);
 *  - `docs pages=N` / `docs pages without .md skipped=N` — the docs
 *    index's qualified page count and the partial-loss count of pages
 *    whose `.md` fetch failed;
 *  - `candidates=N seen=N initialized=<bool>` and
 *    `mode=<baseline-seeded|filed|dry-run> candidates=N deduped=N
 *    new=N filed=N deferred=N` — the run's accounting lines;
 *  - `all sources failed; nothing filed` — both legs returned no
 *    candidates and the tick exits 1.
 *
 * Until now the journal's only consumer was launchd's own log file:
 * a watch whose fetches kept failing, whose RSS feed broke shape, or
 * whose docs pages kept 404ing looked identical to a healthy quiet
 * day — the idea intake could go dark for weeks with no fleet surface
 * the wiser. grokbotWatchBacklogItems folds the out.log tail into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The log is read once through readLedgerTail's bounded
 *    no-follow tail; nothing is written and no network is touched. A
 *    missing journal is a clean empty source — the plist install is
 *    staged-not-loaded, so most installs never produce the file —
 *    and an unreadable or non-file one yields no items rather than a
 *    guessed tally.
 *  - Rows count only under the writer's contract: v-less
 *    `<local-ts> GROKBOT_WATCH <msg>` lines whose body is inside the
 *    pinned adverse vocabulary below. Healthy telemetry (items=,
 *    entries=, pages=, candidates=, mode=), unstamped noise and
 *    off-contract messages are dropped — they simply never become
 *    evidence.
 *  - Adverse cells are per-kind, no facets: the watch's lines carry
 *    no job or route to split on. `docs-pages-skipped` keeps the
 *    recorded skipped count as bounded detail so the prompt quotes
 *    the magnitudes the writer actually logged.
 *  - Recurring means recorded across days AND still inside the
 *    window: a cell emits only at GROKBOT_WATCH_MIN_ROWS adverse rows
 *    across GROKBOT_WATCH_MIN_DAYS distinct UTC days inside the
 *    GROKBOT_WATCH_WINDOW_MS window — for a daily tick that is
 *    roughly three consecutive bad days, not one flaky fetch. A
 *    recovered watch simply stops re-adding as its rows age out.
 *  - Deferred filings are designed backpressure, not a cell: fresh
 *    candidates past GROKBOT_WATCH_MAX_IDEAS stay unseen and file on
 *    later ticks, so `deferred=N` on a mode=filed line is the cap
 *    working, never evidence of loss.
 *  - Fleet machinery only: the journal describes this install's
 *    idea intake for this repository's fleet — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes a constant per-kind key, so a refresh
 *    re-derives the same ids while the condition holds.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { localTimestamp } from '../fleet/runs-parked-queue.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the kind space is five. */
export const GROKBOT_WATCH_MAX_ITEMS = 8;
const GROKBOT_WATCH_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const GROKBOT_WATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on log timestamps, the sibling feeds' one-minute
 * tolerance for same-host clock drift.
 */
export const GROKBOT_WATCH_FUTURE_SKEW_MS = 60_000;
/** Adverse rows one cell needs inside the window… */
export const GROKBOT_WATCH_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const GROKBOT_WATCH_MIN_DAYS = 2;
/**
 * Bounded tail for grokbot-changelog-watch.out.log. A quiet daily tick
 * logs ~5 short lines, so 1 MiB covers far more than the window needs;
 * event bursts are tiny lines too.
 */
export const GROKBOT_WATCH_TAIL_BYTES = 1024 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Distinct recorded detail strings quoted inside one prompt before the remainder is summarized. */
const PROMPT_DETAILS_MAX = 3;
/** The journal's path inside the fleet runs dir (the plist's __LOG_DIR__/logs). */
const GROKBOT_WATCH_LOG_RELATIVE = join('logs', 'grokbot-changelog-watch.out.log');
/** The repository name the machinery serves; the gate matches on it. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name the gate matches: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

export type GrokbotWatchKind =
  | 'all-sources-failed' | 'changelog-fetch-failed' | 'docs-fetch-failed'
  | 'rss-degraded' | 'docs-pages-skipped';

/** One validated adverse line inside the grokbot-changelog-watch.out.log tail. */
export interface GrokbotWatchRow {
  atMs: number;
  utcDay: string;
  kind: GrokbotWatchKind;
  /** Recorded magnitude (the skipped-page count), scrubbed/flattened/capped; null when the row carries none. */
  detail: string | null;
}

// ---------------------------------------------------------------------------
// Kind table — the writer's pinned adverse vocabulary
// ---------------------------------------------------------------------------

type KindSpec = {
  /** Item title. */
  title: string;
  /** Prompt lead sentence. */
  lead: string;
  /** What one recorded row means, plus where the agent should look. */
  investigate: string;
};

const KINDS: Record<GrokbotWatchKind, KindSpec> = {
  'all-sources-failed': {
    title: 'Grok Bot changelog watch keeps failing every source',
    lead: 'the Grok Bot changelog watch keeps exiting with every source failed',
    investigate: 'Each row is one daily tick that printed `all sources failed; nothing filed` and exited 1 — the changelog RSS fetch failed, the changelog HTML fallback fetch failed AND the docs index fetch failed, so the tick filed nothing and recorded no new seen-keys. Recurrence across days means the fleet\'s outside-change idea intake has been dark for the whole window: check host networking and DNS from the Mac, whether x.ai and docs.x.ai still resolve and serve the watch\'s public GETs, whether the endpoints moved or started refusing the `ashlr-grokbot-changelog-watch/1.0` User-Agent or the 2 MB body cap, and whether the installed unit\'s GROKBOT_WATCH_* env overrides still point at live URLs. A host-side outage, a deliberate disable or an x.ai-side change is owner-side or upstream — report no-change with the evidence if it is transient or intentional.',
  },
  'changelog-fetch-failed': {
    title: 'Grok Bot changelog watch keeps losing its changelog leg',
    lead: 'the Grok Bot changelog watch keeps failing both changelog sources',
    investigate: 'Each row is one tick that printed `changelog html fetch failed` — reached only after the RSS path already produced nothing (fetch failure or unparseable XML), so the whole changelog leg returned no candidates that run. The docs leg may still have filed ideas on the same tick — the tick\'s own `docs pages=`/`mode=` lines say what still flowed. Recurrence means the changelog source pair (GROKBOT_WATCH_CHANGELOG_RSS with the GROKBOT_WATCH_CHANGELOG_PAGE HTML fallback) has been dark while docs kept working: check x.ai reachability from the host, whether the changelog page moved or changed shape, and whether the RSS endpoint now refuses or throttles the watch\'s requests. The changelog leg is the release-signal half of the idea intake — a permanently dark leg silently halves what the watch can file.',
  },
  'docs-fetch-failed': {
    title: 'Grok Bot changelog watch keeps losing its docs leg',
    lead: 'the Grok Bot changelog watch keeps failing the docs index fetch',
    investigate: 'Each row is one tick that printed `docs index fetch failed` — the bounded GET of GROKBOT_WATCH_DOCS_INDEX (default https://docs.x.ai/grok-bot) returned None, so docs_candidates produced nothing and the docs half of the idea intake filed zero headings that run. The changelog leg may still have filed on the same tick. Recurrence means docs.x.ai has been unreachable or refusing the watch\'s public GETs across days: check host networking, whether the docs index URL moved (Mintlify sites relocate), whether the response now exceeds the 2 MB cap or times out past HTTP_TIMEOUT=20s, and whether the site started requiring headers or blocking the watch\'s User-Agent. A docs-side outage or an intentional docs move is upstream — report no-change with the evidence if transient.',
  },
  'rss-degraded': {
    title: 'Grok Bot changelog watch keeps losing its RSS feed',
    lead: 'the Grok Bot changelog watch keeps failing or misparsing its RSS feed',
    investigate: 'Each row is one tick where the primary changelog feed produced nothing — `changelog rss fetch failed` (the bounded GET returned None: timeout, HTTP error, oversized body or refused scheme) or `changelog rss unparseable` (the feed fetched but xml.etree rejected its shape — the feed\'s XML contract changed). The HTML fallback then covered the leg, so ideas still filed — but RSS items carry pubDate, source and description metadata the heading-only HTML fallback lacks, so chronic RSS darkness quietly downgrades every changelog candidate\'s evidence. Check whether the RSS endpoint moved, started requiring different headers, began throttling the watch\'s request pattern, or changed its XML shape; GROKBOT_WATCH_CHANGELOG_RSS overrides the URL on the installed unit.',
  },
  'docs-pages-skipped': {
    title: 'Grok Bot changelog watch keeps skipping docs pages',
    lead: 'the Grok Bot changelog watch keeps losing docs pages to failed .md fetches',
    investigate: 'Each row is one tick that printed `docs pages without .md skipped=N` — the docs index fetched and docs_page_urls qualified its links, but N pages\' `.md` GETs returned None and contributed no headings that run. The recorded N is quoted as detail. Chronic recurrence means specific docs pages keep failing: check whether those pages 404\'d or moved (Mintlify .md variants are per-page), whether responses now exceed HTTP_LIMIT=2 MB or time out, and whether docs.x.ai is throttling the watch\'s sequential page fetches. A page that permanently lacks a .md variant is a producer-side dead link worth noting in the fix, not a watch bug — and a docs index that keeps qualifying dead links is itself worth a look.',
  },
};

// ---------------------------------------------------------------------------
// Parse — timestamped GROKBOT_WATCH lines only, pinned bodies only
// ---------------------------------------------------------------------------

const LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) GROKBOT_WATCH (.*)$/;
const DOCS_SKIPPED_RE = /^docs pages without \.md skipped=(\d+)$/;

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: parse grokbot-changelog-watch.out.log text into validated adverse
 * rows. Only lines carrying the writer's `<local-ts> GROKBOT_WATCH
 * <msg>` stamp and a body inside the pinned adverse vocabulary survive;
 * healthy telemetry, unstamped noise and off-contract messages are
 * dropped — they simply never become evidence.
 */
export function parseGrokbotWatchLog(text: string): GrokbotWatchRow[] {
  const rows: GrokbotWatchRow[] = [];
  const push = (stamp: { at: string; ms: number }, kind: GrokbotWatchKind, detail: string | null): void => {
    rows.push({
      atMs: stamp.ms,
      utcDay: utcDayOf(stamp.ms),
      kind,
      detail: detail !== null && detail.trim() !== '' ? fieldText(detail) : null,
    });
  };
  for (const line of text.split('\n')) {
    const m = LINE_RE.exec(line.endsWith('\r') ? line.slice(0, -1) : line);
    if (m === null) continue;
    const stamp = localTimestamp(m[1]!);
    if (!Number.isFinite(stamp.ms)) continue;
    const body = m[2]!;
    if (body === 'all sources failed; nothing filed') { push(stamp, 'all-sources-failed', null); continue; }
    if (body === 'changelog html fetch failed') { push(stamp, 'changelog-fetch-failed', null); continue; }
    if (body === 'docs index fetch failed') { push(stamp, 'docs-fetch-failed', null); continue; }
    if (body === 'changelog rss fetch failed, falling back to html'
      || body === 'changelog rss unparseable, falling back to html') {
      push(stamp, 'rss-degraded', null);
      continue;
    }
    const skipped = DOCS_SKIPPED_RE.exec(body);
    if (skipped !== null) { push(stamp, 'docs-pages-skipped', `skipped=${skipped[1]}`); continue; }
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Fold — one pass over the parsed rows
// ---------------------------------------------------------------------------

/** One recurring adverse cell inside the window. */
export interface GrokbotWatchCell {
  kind: GrokbotWatchKind;
  /** Adverse rows recorded inside the window. */
  rows: number;
  /** Distinct UTC days the rows landed on. */
  days: Set<string>;
  firstMs: number;
  lastMs: number;
  /** Deduped bounded detail strings (recorded skipped counts), for prompt evidence. */
  details: string[];
}

/** The fold's output: cells keyed by kind. */
export interface GrokbotWatchFold {
  cells: Map<GrokbotWatchKind, GrokbotWatchCell>;
}

const newCell = (kind: GrokbotWatchKind): GrokbotWatchCell => ({
  kind, rows: 0, days: new Set(),
  firstMs: Number.POSITIVE_INFINITY, lastMs: Number.NEGATIVE_INFINITY,
  details: [],
});

/**
 * Pure: fold validated rows into per-kind cells. Rows outside the
 * window — before its start or past the evaluation time plus the
 * sibling feeds' future skew — contribute nothing.
 */
export function foldGrokbotWatchRows(
  rows: readonly GrokbotWatchRow[],
  nowMs: number,
  windowMs: number = GROKBOT_WATCH_WINDOW_MS,
): GrokbotWatchFold {
  const fold: GrokbotWatchFold = { cells: new Map() };
  const windowStart = nowMs - windowMs;
  const until = nowMs + GROKBOT_WATCH_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (row.atMs < windowStart || row.atMs > until) continue;
    let cell = fold.cells.get(row.kind);
    if (cell === undefined) {
      cell = newCell(row.kind);
      fold.cells.set(row.kind, cell);
    }
    cell.rows += 1;
    cell.days.add(row.utcDay);
    cell.firstMs = Math.min(cell.firstMs, row.atMs);
    cell.lastMs = Math.max(cell.lastMs, row.atMs);
    if (row.detail !== null) {
      const text = fieldText(row.detail);
      if (text !== '' && !cell.details.includes(text) && cell.details.length < PROMPT_DETAILS_MAX) {
        cell.details.push(text);
      }
    }
  }
  return fold;
}

/** Cells meeting the recurring bars, sorted by recorded rows then kind — deterministic across refreshes. */
export function grokbotWatchCells(fold: GrokbotWatchFold): GrokbotWatchCell[] {
  return [...fold.cells.values()]
    .filter((cell) => cell.rows >= GROKBOT_WATCH_MIN_ROWS && cell.days.size >= GROKBOT_WATCH_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || a.kind.localeCompare(b.kind));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is logs/grokbot-changelog-watch.out.log under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR) — the launchd StandardOutPath of com.ashlr.grokbot-changelog-watch (contrib/mac/com.ashlr.grokbot-changelog-watch.plist.in, StartInterval 86400), fed by contrib/mac/grokbot_changelog_watch.py\'s log() as `<local-ts> GROKBOT_WATCH <msg>` lines: one deterministic daily tick that reads the public Grok Bot changelog RSS feed (GROKBOT_WATCH_CHANGELOG_RSS, HTML fallback at GROKBOT_WATCH_CHANGELOG_PAGE) and the docs pages under GROKBOT_WATCH_DOCS_INDEX, then files each new (url, heading) pair as a staged `RQ-GROKBOT-IDEA-<hash>.md` draft plus an index.jsonl row under ~/.ashlr-runs/staged/changelog-ideas/ (GROKBOT_WATCH_STATE_DIR overrides). Drafts await the designed human-or-leader triage — promotion into ready.tsv is never the tick\'s own act — and until this feed nothing read the journal: a dark or degraded watch looked identical to a healthy quiet day.';

const NO_CHANGE = 'If the window has rolled forward, the failures were a transient network or upstream incident the later ticks recovered from, the endpoints moved or were deliberately retired, the unit was disabled on purpose, or the cause is host-side (DNS, proxy, launchd environment) — report no-change and name the evidence.';

const WINDOW_DAYS = Math.round(GROKBOT_WATCH_WINDOW_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The grokbot-changelog-watch.out.log tail was truncated at the bounded read, so these counts cover only the retained bytes — treat every tally as a lower bound.' : '';

const spanText = (cell: GrokbotWatchCell): string =>
  `first ${new Date(cell.firstMs).toISOString()}, last ${new Date(cell.lastMs).toISOString()}`;

const detailsText = (cell: GrokbotWatchCell): string =>
  cell.details.length === 0
    ? ''
    : ` Recorded detail(s): ${cell.details.map((d) => `'${d}'`).join(', ')}.`;

function cellPrompt(cell: GrokbotWatchCell, truncated: boolean): string {
  const spec = KINDS[cell.kind];
  return [
    `${spec.lead}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day grokbot-changelog-watch.out.log window the ledger recorded ${cell.rows} adverse row(s) across ${cell.days.size} distinct UTC day(s) (${daySpan(cell.firstMs, cell.lastMs)}-day span, ${spanText(cell)}).${detailsText(cell)}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    spec.investigate,
    '',
    `If the window has rolled forward, the failure was transient and already fixed, the endpoints moved or were deliberately retired, the unit was disabled on purpose, or the cause is host-side — report no-change and name it. ${NO_CHANGE}`,
  ].join('\n');
}

function cellItem(cell: GrokbotWatchCell, repo: string, truncated: boolean): CloudBacklogItem {
  const spec = KINDS[cell.kind];
  const slug = cell.kind.replace(/[^a-z0-9]+/g, '-');
  const hash = createHash('sha256').update(`grokbot-watch:${cell.kind}:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16);
  return {
    id: `grokbot-watch-${slug}-${hash}`,
    title: spec.title.slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(cell, truncated),
    area: 'grokbot-watch',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

export interface GrokbotWatchItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Log override (default: <runsDir>/logs/grokbot-changelog-watch.out.log). */
  logPath?: string;
  /** Runs dir for the log default; $ASHLR_RUNS_DIR wins when set. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Most items one call emits (default GROKBOT_WATCH_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/**
 * Backlog items for the Grok Bot changelog watch's recurring adverse
 * cells, in deterministic order. Total: any read or fold failure
 * yields no items rather than throwing into discovery.
 */
export async function grokbotWatchBacklogItems(opts: GrokbotWatchItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? process.env['ASHLR_RUNS_DIR'] ?? join(home, '.ashlr-runs');
    const logPath = opts.logPath ?? join(runsDir, GROKBOT_WATCH_LOG_RELATIVE);
    const tail = await readLedgerTail(logPath, GROKBOT_WATCH_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const fold = foldGrokbotWatchRows(parseGrokbotWatchLog(tail.text), nowMs);
    const cells = grokbotWatchCells(fold);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? GROKBOT_WATCH_MAX_ITEMS, GROKBOT_WATCH_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo, tail.truncated));
  } catch {
    return [];
  }
}
