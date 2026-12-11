/**
 * Retro sweep outcome journal → self-improvement backlog items.
 *
 * runSweep (src/core/learn/retro/sweep.ts) returns
 * {created, candidates, modelRefined, unavailable} — the completed sweep's
 * outcome — but until now only POST /api/verse/learning/lessons/sweep
 * callers ever saw it: the hourly sweep-timer and the stale-GET kick both
 * discard the result, and retro-sweep.json persists cursors only
 * ({v, sweptAt, lastCreated, modelCalls}). recordRetroSweep now appends one
 * learn.retro-sweep.v1 row per COMPLETED sweep to
 * ~/.ashlr/learn/retro-sweeps.jsonl — the same outcome the result carries —
 * and readRetroSweeps (src/core/learn/retro/store.ts) folds it back under a
 * bounded tail read.
 *
 * The gap this closes: a sweep whose sources keep failing — the authority
 * ledger unreadable, the cloud or Devin stores throwing, the retro store
 * refusing writes — produced created:0 with a fresh sweptAt, which is
 * indistinguishable from "no task ends happened". The learning pipeline
 * could stall silently forever: no retros, no suggested knowledge, and no
 * surface that ever turned the recurring source failure into work.
 * retroSweepBacklogItems carries the journal into discoverBacklog like the
 * sibling backlog feeds, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the evidence sources beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readRetroSweeps — the same
 *    bounded, no-follow tail read the knowledge-runs log uses — over
 *    ~/.ashlr/learn/retro-sweeps.jsonl. Nothing is written and no network
 *    is touched. A missing journal (no completed sweep yet) or a degraded
 *    one (unsafe/unreadable) yields no items: unknown stays unknown,
 *    never zero-filled.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a learn.retro-sweep.v1 row — finite sweptAt, non-negative
 *    safe-integer counts, and an unavailable list drawn entirely from
 *    RETRO_SWEEP_SOURCES, the closed vocabulary runSweep's guards and
 *    store-failure pushes emit. Malformed lines are counted as invalid
 *    rows and skipped, never folded.
 *  - Recurring means recorded across days. A source cell emits only at
 *    RETRO_SWEEP_MIN_ROWS in-window sweep rows carrying it across
 *    RETRO_SWEEP_MIN_DAYS distinct UTC days inside the 7-day window —
 *    the fleet's RECURRING_FAILURES convention the sibling feeds apply —
 *    so one bad afternoon or a single failed store write never queues a
 *    session. Sweeps run at most hourly, so three degraded sweeps
 *    genuinely span days.
 *  - Partial-evidence labels count too. 'execution-feedback-partial'
 *    (the feedback view returned incomplete) and 'execution-proposal-join'
 *    (a failed case's trajectory→proposal join was incomplete, so its
 *    negative join was withheld) are degradation the sweep itself flags;
 *    recurring occurrences mean retros are being withheld or folded from
 *    partial evidence, which is machinery evidence like a hard failure.
 *  - Fleet machinery only. The sweep's sources are this install's own
 *    stores, so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds the source label only —
 *    never the tallies or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; a source that
 *    recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, first/last-seen bounds are stated, a truncated
 *    tail read is named a lower bound, and the brief names the journal,
 *    the writer, the sweep and the usual no-change escape naming the
 *    pinned/owner-side causes (the stores the sources read are this
 *    repo's own; ops-side host state and owner-only decisions are not).
 */
import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readRetroSweeps,
  RETRO_SWEEP_SOURCES,
  type RetroSweepJournalRead,
  type RetroSweepJournalRow,
  type RetroSweepSource,
} from '../learn/retro/store.js';

/** Items one call may emit; cells are bounded by the closed source vocabulary. */
export const RETRO_SWEEP_BACKLOG_MAX_ITEMS = 8;
const RETRO_SWEEP_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling feeds anchor on. */
export const RETRO_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const RETRO_SWEEP_FUTURE_SKEW_MS = 60_000;
/** In-window sweep rows carrying one source needed before it counts as recurring. */
export const RETRO_SWEEP_MIN_ROWS = 3;
/** Distinct UTC days those rows must span — recurring means recorded across days. */
export const RETRO_SWEEP_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: sweep evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';

export interface RetroSweepItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default RETRO_SWEEP_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default RETRO_SWEEP_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /**
   * Injected journal read (tests); skips the readRetroSweeps call when set.
   * An explicit null means the evidence is withheld (degraded journal),
   * never zero-filled rows.
   */
  journal?: RetroSweepJournalRead | null;
}

/** One unavailable-source cell of in-window completed sweeps. */
export interface RetroSweepSourceCell {
  source: RetroSweepSource;
  /** In-window sweep rows that recorded this source unavailable. */
  rows: number;
  /** Distinct UTC days those rows fall on. */
  days: Set<string>;
  /** ISO bounds of the cell's rows; null when none carried a usable timestamp (cannot happen post-validation). */
  firstSeen: string | null;
  lastSeen: string | null;
}

export interface RetroSweepFold {
  /** Validated in-window sweep rows folded. */
  sweeps: number;
  /** Journal rows skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** Retros persisted across the in-window sweeps. */
  created: number;
  /** Suggested-knowledge candidates enqueued across the in-window sweeps. */
  candidates: number;
  /** Per-source cells, strongest recorded evidence first. */
  cells: RetroSweepSourceCell[];
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: fold validated journal rows into per-source unavailable cells.
 * Only rows inside the window count; the window totals (sweeps, created,
 * candidates) are the denominator the prompts quote so "3 degraded sweeps"
 * reads against "N sweeps ran". Cells keep every source — the items layer
 * applies the recurring bars.
 */
export function foldRetroSweepRows(
  rows: readonly RetroSweepJournalRow[],
  opts: { nowMs: number; windowMs?: number },
): RetroSweepFold {
  const windowMs = opts.windowMs ?? RETRO_SWEEP_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const bySource = new Map<RetroSweepSource, RetroSweepSourceCell>();
  const fold: RetroSweepFold = { sweeps: 0, skippedRows: 0, created: 0, candidates: 0, cells: [] };

  for (const row of rows) {
    const atMs = Date.parse(row.sweptAt);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + RETRO_SWEEP_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.sweeps += 1;
    fold.created += row.created;
    fold.candidates += row.candidates;
    const iso = new Date(atMs).toISOString();
    for (const label of new Set(row.unavailable)) {
      // Rows are contract-validated upstream; re-check so the pure fold never
      // trusts an unvalidated caller's labels.
      if (!(RETRO_SWEEP_SOURCES as readonly string[]).includes(label)) continue;
      const source = label as RetroSweepSource;
      const cell = bySource.get(source) ?? { source, rows: 0, days: new Set<string>(), firstSeen: null, lastSeen: null };
      cell.rows += 1;
      cell.days.add(utcDayOf(atMs));
      cell.firstSeen = cell.firstSeen === null ? iso : (iso < cell.firstSeen ? iso : cell.firstSeen);
      cell.lastSeen = cell.lastSeen === null ? iso : (iso > cell.lastSeen ? iso : cell.lastSeen);
      bySource.set(source, cell);
    }
  }

  fold.cells = [...bySource.values()].sort((a, b) =>
    b.rows - a.rows || b.days.size - a.days.size || a.source.localeCompare(b.source));
  return fold;
}

/** What one unavailable label means and where its machinery lives. */
interface SourceMeta {
  /** Short label used in the title. */
  label: string;
  /** What the sweep could not do while the source was unavailable. */
  consequence: string;
  /** Where the failing machinery lives and what to check first. */
  pointers: string;
}

const SOURCE_META: Record<RetroSweepSource, SourceMeta> = {
  'ledger': {
    label: 'the authority ledger',
    consequence: 'the ledger read threw or its hash chain verified broken, so no fleet ends — gate refusals, owner-lane verdicts, merges, post-merge results, reverts, PR closes — were swept this pass',
    pointers: 'readLedger and its chain verification live in src/core/authority/ledger.ts over the ledger store; check whether the ledger file is unreadable, oversized for its bounded read, or genuinely chain-broken, and whether the chain-break cause is a torn write this repo\'s writers should prevent',
  },
  'inbox': {
    label: 'the proposals inbox',
    consequence: 'decidedProposals() threw, so rejected and failed inbox proposals produced no retros this pass',
    pointers: 'the bounded decided-proposal reads are listProposalsDetailed in src/core/inbox/store.ts (rejected ≤600 files/16 MiB, failed ≤200 files/4 MiB in loadDefaultRetroSweepDeps); check for an oversized or corrupt inbox file, a permissions change under the state dir, or a schema drift the bounded reader rejects',
  },
  'cloud': {
    label: 'the cloud task store',
    consequence: 'cloudTasks() threw, so cloud task ends (merged, closed, failed, expired) produced no retros this pass',
    pointers: 'listCloudTasks in src/core/cloud/store.ts reads the cloud task files; check for an unreadable or oversized task file, a store-path change, or a record shape the reader rejects',
  },
  'devin': {
    label: 'the Devin task store',
    consequence: 'devinTasks() threw, so Devin task ends produced no retros this pass',
    pointers: 'listDevinTasks in src/core/devin/store.ts reads the Devin task files the same way the cloud lane does; check for the same store-health causes plus whether the optional dep wiring in loadDefaultRetroSweepDeps still resolves',
  },
  'leader': {
    label: 'the Leader action log',
    consequence: 'leaderActions() threw, so vetoed, refused and failed Leader actions produced no retros this pass',
    pointers: 'listLeaderActions in src/core/vision/leader-apply.ts reads the action log; check for an unreadable or oversized log and whether veto/refused/failed rows still carry the fields retroFromLeader reads',
  },
  'outside-pr': {
    label: 'the outside-PR outcome journal',
    consequence: 'the outsidePrJournal read returned unreadable/not-file or threw, so outside-PR merges, reverts and unmerged closes produced no retros this pass',
    pointers: 'the dep tail-reads <runs>/metrics/outside-pr-outcomes.jsonl through readLedgerTail (src/core/router/outcomes.ts) and folds it with parseOutsidePrOutcomeJournal (src/core/fleet/outside-pr-outcome-ledger.ts); check whether the hourly improve sync (src/core/fleet/outside-outcome-sync.ts) still appends rows, whether ASHLR_RUNS_DIR resolves to the runs dir the sync writes, and whether the journal turned non-regular or its rows stopped parsing',
  },
  'execution-feedback': {
    label: 'the execution-feedback snapshot',
    consequence: 'executionFeedback() threw, so exact terminal-attempt failures produced no execution retros this pass',
    pointers: 'readExecutionFeedbackSnapshot in src/core/fleet/execution-feedback.ts assembles the snapshot from the attempt and trajectory stores; check which underlying store threw and whether the snapshot contract (view.cases, correlations) still matches what runSweep folds',
  },
  'execution-feedback-partial': {
    label: 'a partial execution-feedback view',
    consequence: 'the feedback view returned incomplete (view.complete false), so the sweep folded partial evidence — some terminal attempts may be missing from this pass',
    pointers: 'readExecutionFeedbackSnapshot in src/core/fleet/execution-feedback.ts sets view.complete from its source reads; find which source degrades completeness and whether the sweep should treat persistent partial views as unavailable outright',
  },
  'execution-proposal-join': {
    label: 'the execution→proposal join',
    consequence: 'one or more failed execution cases lacked a complete trajectory→proposal join, so their negative join was withheld — no retro was written rather than a wrong one',
    pointers: 'runSweep withholds retroFromExecutionFailure for failed cases whose correlations entry lacks proposalJoinComplete; check readExecutionFeedbackSnapshot\'s correlation build and whether proposal ids still resolve through loadProposal after inbox schema or retention changes',
  },
  'retro-store': {
    label: 'the retro store',
    consequence: 'saveRetro threw, so computed retros were not persisted and the sweep stopped at the first failure — later ends waited for the next pass',
    pointers: 'saveRetro writes through writePrivateJson under ~/.ashlr/learn/retros; check directory permissions (0700), disk space, the private-file write path, and whether a single malformed retro crashes every subsequent save',
  },
  'knowledge-store': {
    label: 'the knowledge store',
    consequence: 'enqueueCandidates threw, so persisted retros\' suggested-knowledge notes were not queued for review this pass',
    pointers: 'enqueueCandidates in src/core/learn/retro/knowledge.ts updates knowledge.json through updateKnowledge; check the same private-store causes as retro-store plus whether note validation rejects every candidate the extractors now produce',
  },
};

const NO_CHANGE = 'If the window has rolled forward, the source recovered on its own, the failure was a one-off the operator or a restart already absorbed, the cause is pinned ops machinery or owner-side state this repo does not own (host permissions, disk or store health outside the repository), or the cause is owner-only — report no-change and name the evidence.';

function seenText(firstSeen: string | null, lastSeen: string | null): string {
  if (firstSeen === null || lastSeen === null) return '';
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: RetroSweepFold, journal: RetroSweepJournalRead): string {
  const notes: string[] = [];
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (journal.invalidRows > 0) notes.push(`${journal.invalidRows} journal line(s) failed the learn.retro-sweep.v1 contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

function sourcePrompt(cell: RetroSweepSourceCell, fold: RetroSweepFold, journal: RetroSweepJournalRead): string {
  const meta = SOURCE_META[cell.source];
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  return [
    `Phantom's retro sweep journal keeps recording '${cell.source}' unavailable — ${meta.consequence} — the self-improvement work this backlog exists for.`,
    '',
    `${cell.rows} of ${fold.sweeps} in-window completed sweep(s) recorded '${cell.source}' across ${daySpan}${seenText(cell.firstSeen, cell.lastSeen)} The sweeps still completed: ${fold.created} retro(s) and ${fold.candidates} knowledge candidate(s) were produced across all in-window sweeps.${journal.truncated ? ' The bounded journal tail read dropped older rows, so these counts are a lower bound.' : ''}${coverageNote(fold, journal)}`,
    '',
    `The evidence is ~/.ashlr/learn/retro-sweeps.jsonl — one learn.retro-sweep.v1 row per completed sweep ({sweptAt, created, candidates, modelRefined, unavailable}), appended by recordRetroSweep (src/core/learn/retro/store.ts) at the end of runSweep (src/core/learn/retro/sweep.ts) and read back by readRetroSweeps under a bounded tail read. Until this journal the outcome reached only POST /api/verse/learning/lessons/sweep callers; the hourly sweep-timer and the stale-GET kick discard it, and retro-sweep.json keeps cursors only, so a sweep whose sources kept failing looked identical to a quiet window.`,
    '',
    `Find why '${cell.source}' keeps failing: ${meta.pointers}. A source that fails every sweep means the learning pipeline is running degraded every pass — retros for that end kind are silently missing and suggested knowledge is not being queued. Fix what lives in this repository's sweep sources and stores; if the cause is ops-pinned machinery, host state or owner-only — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function sourceItem(cell: RetroSweepSourceCell, fold: RetroSweepFold, journal: RetroSweepJournalRead, repo: string): CloudBacklogItem {
  const meta = SOURCE_META[cell.source];
  const title = `Retro sweep keeps failing on ${meta.label}`;
  return {
    id: `retro-sweep-${cell.source}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: sourcePrompt(cell, fold, journal),
    area: 'retro-sweep',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for retro-sweep sources that keep recording unavailable
 * across completed sweeps. Total: a withheld journal read, another
 * repository, or any unexpected failure yields no items rather than
 * throwing into discovery.
 */
export async function retroSweepBacklogItems(opts: RetroSweepItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readRetroSweeps().catch(() => null);
    // Withheld evidence (degraded journal) or no completed sweeps stay quiet.
    if (journal === null || journal.state !== 'read') return [];

    const fold = foldRetroSweepRows(journal.rows, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });
    const recurring = fold.cells.filter((cell) => cell.rows >= RETRO_SWEEP_MIN_ROWS && cell.days.size >= RETRO_SWEEP_MIN_DAYS);
    if (recurring.length === 0) return [];

    const limit = Math.max(1, Math.min(opts.limit ?? RETRO_SWEEP_BACKLOG_MAX_ITEMS, RETRO_SWEEP_ITEM_HARD_MAX));
    return recurring.slice(0, limit).map((cell) => sourceItem(cell, fold, journal, repo));
  } catch {
    return [];
  }
}
