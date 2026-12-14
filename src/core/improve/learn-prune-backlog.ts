/**
 * Learn-store retention prunes → self-improvement backlog items.
 *
 * The learn store keeps two bounded corpora: retros/<id>.json capped at
 * MAX_RETROS = 500 (pruneRetros drops the oldest past it after every
 * productive sweep) and knowledge.json capped at MAX_NOTES = 400
 * (pruneNotes drops the oldest REJECTED, then the oldest PENDING, inside
 * every updateKnowledge write — enqueueCandidates, decideKnowledge and
 * proposeAgentsMd all pass through it). Both bounds are deliberate, but
 * until now a prune pass left no trace anywhere: the dropped retro or
 * suggested lesson simply stopped existing. A review queue or sweep
 * cadence outpacing retention — pending candidates piling up faster than
 * the owner's Verse decisions drain them, or new task ends arriving
 * faster than 500 retros of history — looked identical to a quiet store,
 * and the lost evidence (an unreviewed lesson suggestion, a retrospective
 * record) could never be counted, let alone become work.
 *
 * store.ts now journals every prune pass that actually dropped records to
 * ~/.ashlr/learn/pruned.jsonl — one learn.pruned.v1 row per pass
 * ({at, kind: 'retros'|'notes', dropped, items[]}, with exact per-status
 * pending/rejected tallies on notes rows because the item sample is
 * capped). learnPruneBacklogItems carries that journal into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue the silent-loss evidence exactly like the sibling
 * knowledge feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read through readLearnPruned — the same
 *    bounded, no-follow tail read the sibling learn journals use — over
 *    ~/.ashlr/learn/pruned.jsonl. Nothing is written and no network is
 *    touched. A missing journal (no prune ever recorded — the expected
 *    state while both corpora sit under their caps) yields no items; a
 *    degraded one yields no items either: unknown stays unknown, never
 *    zero-filled.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a learn.pruned.v1 row — dated `at`, kind inside
 *    LEARN_PRUNE_KINDS, a positive safe-integer `dropped`, a bounded
 *    items array, and on notes rows exact pending/rejected tallies that
 *    account for every dropped record. Malformed lines are counted as
 *    invalid rows and skipped, never folded.
 *  - Pending drops are the evidence; rejected drops are housekeeping.
 *    A notes row's `pending` count is suggested lessons destroyed before
 *    any owner decision — the loss this feed exists to name. `rejected`
 *    drops are the designed first prune target (already-decided records)
 *    and ride the prompt as context only; they never drive a cell.
 *    Retro drops are retrospective records destroyed past MAX_RETROS —
 *    each one's candidates were already extracted, so the loss is the
 *    record itself (cause charts, the Lessons retro list, re-derivation),
 *    not pending lessons.
 *  - Recurring means recorded loss, not one quiet week. Each cell emits
 *    at its own in-window dropped bar — pending notes at
 *    LEARN_PRUNE_MIN_PENDING, retros at LEARN_PRUNE_MIN_RETROS inside the
 *    7-day window — because a prune pass should be rare: crossing the bar
 *    means the corpus is shedding recorded learn evidence faster than
 *    review or retention absorbs it. First/last-seen bounds and the day
 *    span are quoted; a truncated tail read is named a lower bound.
 *  - Fleet machinery only. The learn store describes this install's own
 *    lesson machinery, so items emit only for the fleet's own repository
 *    ('phantom' last-segment match, the same rule the sibling knowledge
 *    feeds apply); self-improvement pointed at another repository
 *    inherits nothing.
 *  - Dedup is downstream. The item id hashes only the cell kind — never
 *    the counts, dates or record ids — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; a shrinking
 *    loss rate does not spawn twin items, and a store that stops pruning
 *    simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as journaled, example snippets are already store-scrubbed and
 *    are re-flattened and capped here, and the brief names the journal,
 *    the writers, the retention constants and the this-repository levers
 *    — with the usual no-change escape naming the designed-retention and
 *    owner-only causes.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  LEARN_PRUNE_KINDS,
  readLearnPruned,
  type LearnPruneItem,
  type LearnPruneJournalRead,
  type LearnPruneJournalRow,
} from '../learn/retro/store.js';
import { scrubSecrets } from '../util/scrub.js';

/** The fold's window: drops older than this are outside the recurrence horizon. */
export const LEARN_PRUNE_WINDOW_MS = 7 * 86_400_000;
/** Pending-note drops emitting a cell inside the window — unreviewed lessons destroyed. */
export const LEARN_PRUNE_MIN_PENDING = 3;
/** Retro drops emitting a cell inside the window — retrospective records destroyed. */
export const LEARN_PRUNE_MIN_RETROS = 10;
/** Items one call may emit; the cell space is the two prune kinds. */
export const LEARN_PRUNE_MAX_ITEMS = 2;
export const LEARN_PRUNE_ITEM_HARD_MAX = 4;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: learn-store evidence is this repo's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
const MAX_FIELD_CHARS = 96;
/** Example record snippets quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_EXAMPLES = 4;
/** End-kind / repo / source tallies quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 6;

export interface LearnPruneItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /**
   * Injected journal read (tests); skips the readLearnPruned call when set.
   * An explicit null means the read failed — withheld evidence, never an
   * empty journal. Same contract as the sibling learn feeds.
   */
  read?: LearnPruneJournalRead | null;
  /** Clock anchoring the window and day spans (default: now). */
  now?: Date;
  /** Most items one call emits (default LEARN_PRUNE_MAX_ITEMS, hard-capped). */
  limit?: number;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** Journal-recorded text is unbounded; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number = MAX_FIELD_CHARS): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const parseMs = (value: string | null | undefined): number | null => {
  if (typeof value !== 'string' || value === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

// ---------------------------------------------------------------------------
// Fold — the in-window journal rows into per-kind loss tallies
// ---------------------------------------------------------------------------

/** One dropped record's prompt-facing summary inside a cell. */
export interface PrunedRecordRow {
  id: string;
  /** The record's own class: note status or retro endKind. */
  kind: string;
  /** Scrubbed, flattened lesson snippet (notes only). */
  snippet: string | null;
  /** The record's own timestamp in ms, or null when unparseable. */
  atMs: number | null;
  /** Pending notes only: the re-suggestion count the note carried. */
  seen: number | null;
  /** Recorded repo scope/name, or null. */
  repo: string | null;
  /** Recorded provenance label, or 'unknown'. */
  source: string;
}

export interface LearnPruneCell {
  kind: 'pending-notes' | 'retros';
  /** Journal rows carrying this kind inside the window. */
  rows: number;
  /** Exact in-window dropped tally (pending notes / all retros). */
  dropped: number;
  /** In-window rejected-note drops riding as context (notes cells only). */
  rejected: number;
  /** Pending-note drops whose seen count shows re-suggestion (notes cells only). */
  resuggested: number;
  /** Distinct UTC days the drops were recorded on. */
  days: string[];
  /** First/last journaled prune instant in ms. */
  firstSeenMs: number;
  lastSeenMs: number;
  /** Sampled dropped records for prompt examples (capped per row). */
  records: PrunedRecordRow[];
  /** Kind tallies for the prompt (retros: endKind; notes: repo/source). */
  endKinds: Map<string, number>;
  repos: Map<string, number>;
  sources: Map<string, number>;
}

interface CellAccum {
  kind: 'pending-notes' | 'retros';
  rows: number;
  dropped: number;
  rejected: number;
  resuggested: number;
  days: Set<string>;
  firstSeenMs: number;
  lastSeenMs: number;
  records: PrunedRecordRow[];
  endKinds: Map<string, number>;
  repos: Map<string, number>;
  sources: Map<string, number>;
}

function newCell(kind: 'pending-notes' | 'retros'): CellAccum {
  return {
    kind, rows: 0, dropped: 0, rejected: 0, resuggested: 0,
    days: new Set(), firstSeenMs: Infinity, lastSeenMs: -Infinity,
    records: [], endKinds: new Map(), repos: new Map(), sources: new Map(),
  };
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function itemToRow(item: LearnPruneItem): PrunedRecordRow {
  return {
    id: item.id,
    kind: item.kind,
    snippet: typeof item.text === 'string' && item.text !== '' ? fieldText(item.text, 160) : null,
    atMs: parseMs(item.at),
    seen: typeof item.seen === 'number' && Number.isSafeInteger(item.seen) && item.seen >= 0 ? item.seen : null,
    repo: typeof item.repo === 'string' && item.repo !== '' ? item.repo : null,
    source: typeof item.source === 'string' && item.source !== '' ? item.source : 'unknown',
  };
}

function finishCell(cell: CellAccum): LearnPruneCell {
  return {
    kind: cell.kind,
    rows: cell.rows,
    dropped: cell.dropped,
    rejected: cell.rejected,
    resuggested: cell.resuggested,
    days: [...cell.days].sort(),
    firstSeenMs: cell.firstSeenMs,
    lastSeenMs: cell.lastSeenMs,
    records: cell.records,
    endKinds: cell.endKinds,
    repos: cell.repos,
    sources: cell.sources,
  };
}

/**
 * Pure: fold validated in-window journal rows into the two loss cells.
 * Notes rows contribute their exact `pending` tally (rejected rides as
 * context); retros rows contribute `dropped`. Rows outside the window or
 * with unparseable timestamps never count.
 */
export function foldLearnPrunes(rows: readonly LearnPruneJournalRow[], nowMs: number): LearnPruneCell[] {
  const cells: LearnPruneCell[] = [];
  const notes = newCell('pending-notes');
  const retros = newCell('retros');
  for (const row of rows) {
    const atMs = parseMs(row.at);
    if (atMs === null || atMs > nowMs || nowMs - atMs > LEARN_PRUNE_WINDOW_MS) continue;
    const cell = row.kind === 'notes' ? notes : retros;
    cell.rows += 1;
    cell.firstSeenMs = Math.min(cell.firstSeenMs, atMs);
    cell.lastSeenMs = Math.max(cell.lastSeenMs, atMs);
    cell.days.add(new Date(atMs).toISOString().slice(0, 10));
    if (row.kind === 'notes') {
      cell.dropped += row.pending ?? 0;
      cell.rejected += row.rejected ?? 0;
      // The pending count is exact but the item sample is capped — resuggested
      // tallies only the sampled pending records, a floor the prompt names.
      for (const item of row.items) {
        if (item.kind !== 'pending') continue;
        const rec = itemToRow(item);
        cell.records.push(rec);
        if (rec.seen !== null && rec.seen > 1) cell.resuggested += 1;
        bump(cell.repos, rec.repo ?? '(any repo)');
        bump(cell.sources, rec.source);
      }
    } else {
      cell.dropped += row.dropped;
      for (const item of row.items) {
        const rec = itemToRow(item);
        cell.records.push(rec);
        bump(cell.endKinds, rec.kind);
        bump(cell.repos, rec.repo ?? '(any repo)');
        bump(cell.sources, rec.source);
      }
    }
  }
  if (notes.dropped >= LEARN_PRUNE_MIN_PENDING) cells.push(finishCell(notes));
  if (retros.dropped >= LEARN_PRUNE_MIN_RETROS) cells.push(finishCell(retros));
  return cells;
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is ~/.ashlr/learn/pruned.jsonl — one learn.pruned.v1 row per retention prune pass that actually dropped records ({at, kind: \'retros\'|\'notes\', dropped, items[]}; notes rows also carry exact pending/rejected tallies because the item sample is capped at 25). It is appended by recordLearnPrune (src/core/learn/retro/store.ts), called from pruneRetros — which unlinks the oldest retros past MAX_RETROS = 500 after every productive sweep — and from updateKnowledge, which runs pruneNotes on every knowledge.json write (enqueueCandidates, decideKnowledge, proposeAgentsMd): the oldest REJECTED notes drop first, then the oldest PENDING, past MAX_NOTES = 400; approved notes are never pruned. Until this journal a prune pass left no trace — the dropped retro or suggested lesson simply stopped existing, so retention outpacing review or sweep inflow looked identical to a quiet store.';

const REPRO = 'Reproduce the fold by reading ~/.ashlr/learn/pruned.jsonl as JSONL and validating each line as a learn.pruned.v1 row ({v:1, at, kind inside [retros, notes], dropped positive safe integer, items bounded, notes rows pending+rejected===dropped}), then summing pending (notes) and dropped (retros) inside the window. The writers and contracts this repository owns are src/core/learn/retro/store.ts (recordLearnPrune, readLearnPruned, pruneNotes inside updateKnowledge, pruneRetros, MAX_RETROS/MAX_NOTES), src/core/learn/retro/knowledge.ts (enqueueCandidates — the pending inflow — and decideKnowledge — the drain), src/core/learn/retro/sweep.ts (the sweep that calls pruneRetros and enqueues candidates) and src/core/learn/retro/extract.ts (the candidate producer whose output volume sets the inflow).';

const NO_CHANGE = 'If the journal shows the loss was a bounded burst the store has since absorbed (no prune rows since — the corpora sit under their caps again), the pending drops were low-value duplicates the owner would have rejected anyway (check the quoted snippets\' seen counts — a note seen once is weaker evidence than one re-suggested across retros), or the right fix is an owner-only act (reviewing the pending queue faster is a Verse decision only the owner takes; raising a retention cap is a deliberate capacity choice, not a bug) — report no-change and name the evidence.';

interface UsageTally {
  text: string;
  count: number;
}

function tallyOf(map: Map<string, number>, max: number): UsageTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text, count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

const tallyText = (tallies: readonly UsageTally[]): string =>
  tallies.map((t) => `'${t.text}' ×${t.count}`).join(', ');

const exampleText = (records: readonly PrunedRecordRow[]): string => {
  const shown = records.slice(0, MAX_PROMPT_EXAMPLES);
  const parts = shown.map((row) => {
    const base = row.snippet ?? row.id;
    const display = base.length > 110 ? `${base.slice(0, 109)}…` : base;
    const seen = row.seen !== null && row.seen > 1 ? `, seen ×${row.seen}` : '';
    return `'${display}' (${row.kind}${seen})`;
  });
  const rest = records.length - shown.length;
  return rest > 0 ? `${parts.join('; ')}; and ${rest} more` : parts.join('; ');
};

const seenText = (firstMs: number, lastMs: number): string => {
  const first = new Date(firstMs).toISOString();
  const last = new Date(lastMs).toISOString();
  return first === last ? `on ${first.slice(0, 10)}` : `between ${first.slice(0, 10)} and ${last.slice(0, 10)}`;
};

function pendingNotesPrompt(cell: LearnPruneCell, journalNote: string): string {
  const days = cell.days.length;
  const tallies = {
    repos: tallyOf(cell.repos, MAX_PROMPT_TALLIES),
    sources: tallyOf(cell.sources, MAX_PROMPT_TALLIES),
  };
  const resuggestedText = cell.resuggested > 0
    ? ` ${cell.resuggested} of the sampled pending drops had been re-suggested by later retros (seen > 1 — a floor over the capped item sample).`
    : '';
  return [
    `Phantom's learn store is destroying unreviewed knowledge suggestions — ${cell.dropped} pending note(s) were pruned from knowledge.json across ${cell.rows} prune pass(es) ${seenText(cell.firstSeenMs, cell.lastSeenMs)} spanning ${days} UTC day(s)${journalNote}, the self-improvement work this backlog exists for.`,
    '',
    `pruneNotes drops the oldest PENDING notes once knowledge.json passes MAX_NOTES = 400 (rejected notes drop first, approved never); each pending drop is a suggested lesson the retro sweep produced that no owner decision ever saw — the ${cell.dropped} lost here${cell.rejected > 0 ? `, beside ${cell.rejected} rejected note(s) dropped as designed housekeeping` : ''}.${resuggestedText} Repo scope: ${tallyText(tallies.repos)}; provenance: ${tallyText(tallies.sources)}. Examples: ${exampleText(cell.records)}`,
    '',
    EVIDENCE,
    '',
    `Find why pending suggestions are outpacing review-and-retention: whether extract.ts candidate production is flooding the queue with low-value or duplicate suggestions (a note's seen count shows re-suggestion — recurring unapproved lessons may mean the extractor re-derives what review already declined), whether the pending queue's effective inflow genuinely exceeds what the owner's Verse review cadence drains, or whether pruneNotes' oldest-createdAt order is shedding high-seen recurring lessons while fresh single-seen notes survive — a this-repository fix could prune by lowest seen/recency instead, raise MAX_NOTES, or tighten candidate dedupe at enqueue. The queue itself is visible in Growth ▸ Lessons and \`phm improve knowledge\`. Fix the cause in this repository's lesson machinery; reviewing notes faster is an owner-only Verse act. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

function retrosPrompt(cell: LearnPruneCell, journalNote: string): string {
  const days = cell.days.length;
  const tallies = {
    kinds: tallyOf(cell.endKinds, MAX_PROMPT_TALLIES),
    repos: tallyOf(cell.repos, MAX_PROMPT_TALLIES),
    sources: tallyOf(cell.sources, MAX_PROMPT_TALLIES),
  };
  return [
    `Phantom's learn store is shedding retrospective records — ${cell.dropped} retro(s) were pruned from retros/ across ${cell.rows} prune pass(es) ${seenText(cell.firstSeenMs, cell.lastSeenMs)} spanning ${days} UTC day(s)${journalNote}, the self-improvement work this backlog exists for.`,
    '',
    `pruneRetros unlinks the oldest retros once the store passes MAX_RETROS = 500, after every sweep that created new ones; each dropped retro is a task-end record whose candidates were already extracted — the loss is the record itself (recurring-cause charts, the Lessons retro list, re-derivation on re-sweep). End-kind tally: ${tallyText(tallies.kinds)}; repo: ${tallyText(tallies.repos)}; source: ${tallyText(tallies.sources)}. Examples: ${exampleText(cell.records)}`,
    '',
    EVIDENCE,
    '',
    `Find why the retro corpus is outpacing its retention bound: whether the sweep's new-retro inflow (bounded at 40 per sweep, cursor-deduped per source key) genuinely exceeds 500 records of useful history — in which case raising MAX_RETROS or tightening what counts as a distinct sourceKey are this-repository levers — or whether pruneRetros is firing on a corpus that should never have reached the cap (check whether source keys are deduplicating: a sweep re-creating retros for the same task ends would inflate the corpus and make pruning routine). Dropping old retros is designed retention, not a bug — the question is whether the rate says the bound or the inflow is wrong. Fix the cause in this repository's lesson machinery. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

function pruneItem(cell: LearnPruneCell, repo: string, journalNote: string): CloudBacklogItem {
  const pending = cell.kind === 'pending-notes';
  const noun = cell.dropped === 1 ? 'record' : 'records';
  const title = pending
    ? `${cell.dropped} unreviewed knowledge ${cell.dropped === 1 ? 'note' : 'notes'} pruned from the learn store`
    : `${cell.dropped} retro ${noun} pruned from the learn store`;
  return {
    id: `learn-prune-${sha(`learn-prune:${cell.kind}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: pending ? pendingNotesPrompt(cell, journalNote) : retrosPrompt(cell, journalNote),
    area: 'learn-prune',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

// ---------------------------------------------------------------------------
// Public fold
// ---------------------------------------------------------------------------

/**
 * Backlog items for the learn-store retention-loss evidence: pending
 * knowledge notes pruned before any owner decision, and retros pruned past
 * MAX_RETROS. Total: a failed journal read, another repository, or any
 * unexpected failure yields no items rather than throwing into discovery.
 */
export async function learnPruneBacklogItems(opts: LearnPruneItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const read = opts.read !== undefined
      ? opts.read
      : await readLearnPruned().catch(() => null);
    // A failed read withholds every row: no journal proven, no loss proven.
    if (read === null || read.state !== 'read') return [];
    const journalNote = read.truncated
      ? ' (the bounded journal tail read dropped older rows, so these counts are a lower bound)'
      : '';
    const invalidNote = read.invalidRows > 0
      ? ` ${read.invalidRows} malformed journal line(s) were skipped as invalid rows.`
      : '';
    const cells = foldLearnPrunes(read.rows.filter((r) => (LEARN_PRUNE_KINDS as readonly string[]).includes(r.kind)), nowMs);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? LEARN_PRUNE_MAX_ITEMS, LEARN_PRUNE_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => pruneItem(cell, repo, `${journalNote}${invalidNote}`));
  } catch {
    return [];
  }
}
