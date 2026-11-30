/**
 * Nightly retro run journal recurring adverse outcomes → self-improvement
 * backlog items.
 *
 * runNightlyRetro (src/core/learn/retro/nightly.ts) runs once per UTC day
 * after 02:00 inside the Verse sweep timer's hourly tick: it refreshes
 * retro-input/jobs.jsonl and review-blocks.jsonl from the fleet jobs
 * ledger, cloud and Devin task stores, then mines priors, lessons and
 * proposals into ~/.ashlr/learn/retro-proposals.json inside the
 * .retro-nightly.lock state transaction. Its {status, jobs, reviews,
 * proposals} result reached only the timer's onNightly observability
 * callback — which production never wires — so the outcome was discarded
 * entirely: a due night whose run threw inside the transaction (corrupt
 * or unsafe retro state, a malformed retro-input line, a conflicting or
 * future-dated observation, a failed private write) returned
 * 'unavailable' with the same empty counts a quiet night carries, and
 * the next due tick retried silently forever. The priors/lessons/
 * proposals mining could stall with no surface ever turning it into
 * work — the same dormancy the sibling retro-sweep journal feed closed
 * for hourly sweeps.
 *
 * recordNightlyRetroRun (src/core/learn/retro/store.ts) now appends one
 * journaled row per terminal attempt — 'completed' (with the mined
 * jobs/reviews/proposals counts), 'unavailable' or 'busy' — to
 * ~/.ashlr/learn/nightly-retro.jsonl, fire-and-forget like
 * recordRetroSweep; routine gate outcomes ('disabled' config, 'not-due'
 * schedule position) write no row. readNightlyRetroRuns folds the
 * bounded tail back. nightlyRetroBacklogItems carries the journal into
 * discoverBacklog so `phm improve discover` and the scheduler's
 * autoDiscover queue it like the sibling evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readNightlyRetroRuns'
 *    bounded, contract-checked tail read; nothing is written and no
 *    network is touched. A missing journal (no journaled run yet) or a
 *    degraded one (unsafe/unreadable) yields no items: unknown stays
 *    unknown, never zero-filled.
 *  - Rows count only under the writer's contract: JSON objects with
 *    v:1, a parseable `at`, a status inside NIGHTLY_RETRO_STATUSES, and
 *    the three non-negative count fields present exactly on 'completed'
 *    rows and absent on every other outcome — absent means unknown,
 *    never a fabricated zero. Malformed lines are counted as invalid
 *    rows and skipped, never folded.
 *  - Recurring means recorded across days: an adverse-status cell emits
 *    only at NIGHTLY_RETRO_MIN_ROWS journaled rows carrying it across
 *    NIGHTLY_RETRO_MIN_DAYS distinct UTC days inside the 7-day window —
 *    the fleet's RECURRING_FAILURES convention the sibling feeds apply —
 *    so one bad night (whose hourly due-window retries can stack many
 *    rows on a single day) or a single lock collision never queues a
 *    session. The nightly cadence is once per due day, so three
 *    journaled rows genuinely span nights.
 *  - 'completed' is the healthy baseline, not evidence: it never emits
 *    an item, but the prompts quote the in-window completed count so a
 *    streak of failures reads against the nights that did mine.
 *  - Fleet machinery only: the journal describes this install's retro
 *    pipeline, so items emit only when the backlog target's repository
 *    name is 'phantom' — the same last-segment rule the sibling
 *    fleet-evidence sources apply.
 *  - Dedup is downstream: the item id embeds the adverse status only —
 *    never counts or timestamps — so a refresh re-derives the same id
 *    while the status stays recurring, a recovered status simply stops
 *    re-adding, and shifted tallies refresh the same item's evidence
 *    stamp rather than spawning a twin.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, a truncated tail read is stated as a lower
 *    bound, journal strings never reach the prompt, and the brief names
 *    the journal, runNightlyRetro, the store transaction and input
 *    feeds — with the usual no-change escape when the window has rolled
 *    forward, the cause was absorbed, or it is owner-side or pinned ops
 *    machinery.
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  NIGHTLY_RETRO_STATUSES,
  readNightlyRetroRuns,
  type NightlyRetroJournalRead,
  type NightlyRetroJournalRow,
} from '../learn/retro/store.js';

/** Items one call may emit; one per adverse status the journal records. */
export const NIGHTLY_RETRO_BACKLOG_MAX_ITEMS = 2;
const NIGHTLY_RETRO_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const NIGHTLY_RETRO_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const NIGHTLY_RETRO_FUTURE_SKEW_MS = 60_000;
/** In-window journaled rows carrying one adverse status needed before it counts as recurring. */
export const NIGHTLY_RETRO_MIN_ROWS = 3;
/** Distinct UTC days those rows must span — recurring means recorded across days. */
export const NIGHTLY_RETRO_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: journal evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';

export interface NightlyRetroItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default NIGHTLY_RETRO_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default NIGHTLY_RETRO_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /**
   * Injected journal read (tests); skips the readNightlyRetroRuns call when
   * set. An explicit null means the evidence is withheld (degraded
   * journal), never zero-filled rows.
   */
  journal?: NightlyRetroJournalRead | null;
}

/** One adverse-status cell of in-window journaled runs. */
export interface NightlyRetroStatusCell {
  status: 'unavailable' | 'busy';
  /** In-window journaled rows that recorded this status. */
  rows: number;
  /** Distinct UTC days those rows fall on. */
  days: Set<string>;
  /** ISO bounds of the cell's rows; null when none carried a usable timestamp (cannot happen post-validation). */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface NightlyRetroFold {
  /** Validated in-window journaled attempts folded. */
  runs: number;
  /** In-window 'completed' runs — the healthy baseline the prompts quote. */
  completed: number;
  /** Journal rows skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** Per-adverse-status cells, strongest recorded evidence first. */
  cells: NightlyRetroStatusCell[];
}

const ADVERSE_STATUSES: ReadonlySet<string> = new Set(['unavailable', 'busy']);

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: fold validated journal rows into per-status adverse cells. Only
 * rows inside the window count; the window totals (runs, completed) are
 * the denominator the prompts quote so "3 failed nights" reads against
 * "N nights journaled". Cells keep every adverse status — the items
 * layer applies the recurring bars. A status outside the journal
 * contract cannot reach here (the reader validates), but the fold
 * re-checks defensively so an unvalidated caller's rows never fold.
 */
export function foldNightlyRetroRows(
  rows: readonly NightlyRetroJournalRow[],
  opts: { nowMs: number; windowMs?: number },
): NightlyRetroFold {
  const windowMs = opts.windowMs ?? NIGHTLY_RETRO_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const byStatus = new Map<'unavailable' | 'busy', NightlyRetroStatusCell>();
  const fold: NightlyRetroFold = { runs: 0, completed: 0, skippedRows: 0, cells: [] };

  for (const row of rows) {
    const atMs = Date.parse(row.at);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + NIGHTLY_RETRO_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.runs += 1;
    const iso = new Date(atMs).toISOString();
    if (row.status === 'completed') {
      fold.completed += 1;
      continue;
    }
    if (!ADVERSE_STATUSES.has(row.status) || !(NIGHTLY_RETRO_STATUSES as readonly string[]).includes(row.status)) continue;
    const status = row.status as 'unavailable' | 'busy';
    const cell = byStatus.get(status) ?? { status, rows: 0, days: new Set<string>(), firstSeen: null, lastSeen: null };
    cell.rows += 1;
    cell.days.add(utcDayOf(atMs));
    cell.firstSeen = cell.firstSeen === null ? iso : (iso < cell.firstSeen ? iso : cell.firstSeen);
    cell.lastSeen = cell.lastSeen === null ? iso : (iso > cell.lastSeen ? iso : cell.lastSeen);
    byStatus.set(status, cell);
  }

  fold.cells = [...byStatus.values()].sort((a, b) =>
    b.rows - a.rows || b.days.size - a.days.size || a.status.localeCompare(b.status));
  return fold;
}

/** What one adverse status means and where its machinery lives. */
interface StatusMeta {
  /** Short label used in the title. */
  label: string;
  /** Item title. */
  title: string;
  /** What the nightly lost while ending this way. */
  consequence: string;
  /** Where the failing machinery lives and what to check first. */
  pointers: string;
}

const STATUS_META: Record<'unavailable' | 'busy', StatusMeta> = {
  'unavailable': {
    label: 'the nightly retro run',
    title: 'Nightly retro mining keeps failing',
    consequence: 'the due-night run threw inside its state transaction — unsafe or corrupt retro-proposals.json, a malformed or oversized retro-input line, a conflicting or future-dated observation, a retention-bound breach or a failed private write — so that night\'s priors, lessons and proposals were never mined',
    pointers: 'runNightlyRetro in src/core/learn/retro/nightly.ts wraps the whole transaction in one catch that returns \'unavailable\' without recording which step threw (deliberately — error text can carry private data); the candidate throw sites are updateNightlyState and readNightlyState in src/core/learn/retro/store.ts (unsafe directory, corrupt state, inconsistent snapshot, lost lock, output bounds), reconcile\'s observation checks in nightly.ts, readNightlyInputs\'s contract over retro-input/jobs.jsonl and review-blocks.jsonl, and the ensureNightlyInputs producer feeds in src/core/learn/retro/feed.ts; reproduce with the same inputs under a scratch HOME and check which read or write refuses',
  },
  'busy': {
    label: 'the nightly retro state lock',
    title: 'Nightly retro keeps losing its state lock',
    consequence: 'updateNightlyState could not acquire .retro-nightly.lock under ~/.ashlr/learn, so the due night was skipped without mining — another process held the lock at that moment',
    pointers: 'acquireLocalStoreLock in src/core/fleet/local-store-lock.ts takes the lock with a zero timeout inside updateNightlyState (src/core/learn/retro/store.ts); recurring busy rows mean either two Verse processes run the sweep timer at once or a leaked lock file survives its owner — check for a second `ashlr verse` instance, a crashed writer that never released, and whether the lock path resolves under the same learnHome the journal records',
  },
};

const NO_CHANGE = 'If the window has rolled forward, the status recovered on its own, the failure was a one-off the operator or a restart already absorbed, the cause is pinned ops machinery or owner-side state this repo does not own (host permissions, disk or store health outside the repository), or the cause is owner-only — report no-change and name the evidence.';

function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: NightlyRetroFold, journal: NightlyRetroJournalRead): string {
  const notes: string[] = [];
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (journal.invalidRows > 0) notes.push(`${journal.invalidRows} journal line(s) failed the journal contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

function statusPrompt(cell: NightlyRetroStatusCell, fold: NightlyRetroFold, journal: NightlyRetroJournalRead): string {
  const meta = STATUS_META[cell.status];
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  return [
    `Phantom's nightly retro journal keeps recording '${cell.status}' — ${meta.consequence} — the self-improvement mining this backlog exists for.`,
    '',
    `${cell.rows} of ${fold.runs} in-window journaled nightly retro run(s) ended '${cell.status}' across ${daySpan}${seenText(cell.firstSeen, cell.lastSeen)} ${fold.completed} in-window run(s) completed.${journal.truncated ? ' The bounded journal tail read dropped older rows, so these counts are a lower bound.' : ''}${coverageNote(fold, journal)}`,
    '',
    `The evidence is ~/.ashlr/learn/nightly-retro.jsonl — one journaled row per terminal runNightlyRetro attempt ({v:1, at, status}, plus jobs/reviews/proposals counts on 'completed'), appended fire-and-forget by recordNightlyRetroRun (src/core/learn/retro/store.ts) and read back by readNightlyRetroRuns under a bounded tail read. Until this journal the {status, jobs, reviews, proposals} result reached only the sweep timer's onNightly observability callback — which production never wires — so a night that threw inside the state transaction was indistinguishable from a quiet one and retried silently forever. Routine gate outcomes ('disabled', 'not-due') write no row: they are schedule position, not run evidence.`,
    '',
    `Find why the nightly retro keeps ending '${cell.status}': ${meta.pointers}. A run that fails every due night means priors, lessons and proposals silently stop updating — the mined recurring-failure findings this pipeline exists to produce. Fix what lives in this repository's retro store, inputs and feeds; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function statusItem(cell: NightlyRetroStatusCell, fold: NightlyRetroFold, journal: NightlyRetroJournalRead, repo: string): CloudBacklogItem {
  const meta = STATUS_META[cell.status];
  return {
    id: `nightly-retro-${cell.status}`,
    title: meta.title.slice(0, MAX_TITLE_CHARS),
    prompt: statusPrompt(cell, fold, journal),
    area: 'nightly-retro',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for nightly retro runs that keep ending 'unavailable' or
 * 'busy' across due nights. Total: a withheld journal read, another
 * repository, or any unexpected failure yields no items rather than
 * throwing into discovery.
 */
export async function nightlyRetroBacklogItems(opts: NightlyRetroItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readNightlyRetroRuns().catch(() => null);
    // Withheld evidence (degraded journal) or no journaled runs stay quiet.
    if (journal === null || journal.state !== 'read') return [];

    const fold = foldNightlyRetroRows(journal.rows, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });
    const recurring = fold.cells.filter((cell) => cell.rows >= NIGHTLY_RETRO_MIN_ROWS && cell.days.size >= NIGHTLY_RETRO_MIN_DAYS);
    if (recurring.length === 0) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? NIGHTLY_RETRO_BACKLOG_MAX_ITEMS, NIGHTLY_RETRO_ITEM_HARD_MAX));
    return recurring.slice(0, limit).map((cell) => statusItem(cell, fold, journal, repo));
  } catch {
    return [];
  }
}
