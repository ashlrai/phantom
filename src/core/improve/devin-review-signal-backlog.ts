/**
 * <devin home>/review-signals.jsonl Devin review-observation journal →
 * self-improvement backlog items.
 *
 * Every applied merge-autopilot review observation — `phm land auto
 * --apply` (armed by PHANTOM_MERGE_AUTOPILOT=1) classifying each open
 * fleet PR and calling fleetDevinReview (src/core/devin/pr-review.ts)
 * on every actable head — runs recordDevinReviewSignal
 * (src/core/devin/review-signal.ts), which appends one row per
 * observation to this single append-only file under devinHome():
 *
 *   {v:1, at, repo, number, headSha, key, state, reason?,
 *    findingsCount, findingsSampled, engine, model, family, seatId}
 *
 * state is the journaled subset of DevinReviewSignal — 'triggered'
 * (the review gate fired: a fresh trigger was accepted, or a 'duplicate'
 * refusal resolved to an already-'triggered' key) or 'refused' (the
 * gate declined; reason is the DevinPrReviewReason label). The dry-run
 * 'planned' prediction never journals — only a real gate call is an
 * observation. findingsCount is the recorded devin-ai-integration[bot]
 * item count pinned to headSha, or null when the findings fetch
 * failed — unknown stays null, never 0; findingsSampled is how many
 * item bodies the bounded sample carried (≤20 by
 * readDevinReviewFindings). Item bodies and paths are NEVER journaled.
 * engine/model/family/seatId are the FleetMergeStateV1 producer
 * attribution (LandingProducer in src/core/fleet/fleet-types.ts), each
 * null when the record carried none — an absent producer is 'unknown',
 * never guessed.
 *
 * Until now the journal had no reader at all: it exists so the
 * recurring review-gate refusals, the findings-fetch failures and the
 * per-producer review load accumulate as self-improvement evidence
 * instead of evaporating after each sweep — the sibling
 * devinReviewBacklogItems feed folds the trigger journal
 * (pr-reviews.jsonl) for attempt outcomes; this feed folds the
 * observation journal for what the gate actually saw and what the
 * verified head drew. devinReviewSignalBacklogItems carries it into
 * discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail at the writer's own soft append bound
 *    (REVIEW_SIGNAL_JOURNAL_MAX_BYTES); nothing is written and no lock,
 *    process or network is touched. A missing or unreadable file
 *    yields no items; a malformed line is skipped, never guessed.
 *  - Rows count only under the writer's contract: v === 1, the
 *    owner/name repo pattern, a safe-integer PR number, the 40-64 hex
 *    headSha, a parseable `at`, the 'triggered'/'refused' state
 *    vocabulary, `key` exactly the devinPrReviewKey lowercase
 *    `repo#number@headSha` identity, reason present only on 'refused'
 *    rows as bounded text, findingsCount null or a nonnegative safe
 *    integer consistent with findingsSampled (a null count implies a
 *    zero sample; a positive sample implies a count at least the
 *    sample size), and the four producer fields null or bounded
 *    control-free text. Malformed lines and off-contract rows are
 *    counted, never guessed.
 *  - Adverse only: 'triggered' rows with findingsCount 0 are the
 *    healthy path and never form cells. Cells are —
 *      * 'refused-<reason>' per DevinPrReviewReason that recurs:
 *        quota-exhausted, request-failed, missing-auth, unknown-plan,
 *        daily-cap, invalid-pr and duplicate. 'disabled' is a designed
 *        hold (reviews deliberately off) and never emits; a 'refused'
 *        row whose reason is absent or outside the closed vocabulary
 *        folds into 'refused-other' with its reason tallies quoted.
 *        'duplicate' deserves its own note: fleetDevinReview reports
 *        'triggered' for a duplicate refusal whenever a 'triggered'
 *        row exists for the key in pr-reviews.jsonl, so a journaled
 *        refused:duplicate means an earlier 'requested' row exists
 *        but no 'triggered' outcome — the first attempt failed,
 *        quota-refused or died mid-flight, and the dedupe now refuses
 *        that head forever: silent review-coverage holes.
 *      * 'findings-unknown': 'triggered' rows whose findings fetch
 *        returned null, recurring — the review fired but the
 *        devin-bot item read keeps failing.
 *      * 'producer-findings': per producer tuple (engine, model,
 *        family, seatId — each 'unknown' when null), 'triggered'
 *        rows with findingsCount >= 1 recurring across days and PRs.
 *        Devin review findings are advisory bot observations, so the
 *        item asks whether they name recurring real defects worth a
 *        routing or prompt adjustment for that producer — association
 *        evidence, never causation, and shadow observations never
 *        steered those runs.
 *  - Recurring means distinct and across days: a cell emits only when
 *    its in-window evidence rows reach DEVIN_REVIEW_SIGNAL_MIN_ROWS
 *    across DEVIN_REVIEW_SIGNAL_MIN_DAYS distinct UTC days AND
 *    DEVIN_REVIEW_SIGNAL_MIN_PRS distinct pull requests inside the
 *    7-day window — one stubborn PR or one bad day (the writer
 *    refuses every later same-day attempt after the first
 *    quota-exhausted row, so a single exhaustion event fans out)
 *    is not a pattern.
 *  - Repo attribution is exact owner/name, case-insensitive: the
 *    journal's repo field is the reviewed pull request's repository
 *    and the fold keeps only rows naming the discovery target —
 *    observations of another repository's pull requests are that
 *    repo's evidence, not this one's.
 *  - Oversize is stated, never hidden: the file has no rotation and
 *    past REVIEW_SIGNAL_JOURNAL_MAX_BYTES the writer silently skips
 *    appends — reviews keep running while the observation evidence
 *    goes dark. readLedgerTail's truncated flag is exactly that
 *    condition (its bound IS the writer's bound), so an oversize
 *    journal emits its own item for the fleet's own repository — the
 *    journal describes this install's Devin integration and carries
 *    no repo column for the file-level condition.
 *  - Truncation is stated, never hidden: when the bounded tail cut
 *    older bytes the counts are a lower bound — though at this bound
 *    truncation also means the oversize item above.
 *  - Dedup is downstream. The item id hashes the cell identity
 *    (kind + repo — the producer tuple for producer cells — never
 *    the counts or timestamps), so a refresh re-derives the same ids
 *    and appendUserBacklogItems adds only what is new; a cell that
 *    recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are
 *    quoted only as recorded, journal strings are scrubbed, flattened
 *    and capped before they are quoted, producer fields render
 *    'unknown' when null, and the brief carries the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { devinHome, REVIEW_SIGNAL_JOURNAL_MAX_BYTES } from '../devin/store.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell space is the refused kinds, findings-unknown, producer cells and oversize. */
export const DEVIN_REVIEW_SIGNAL_BACKLOG_MAX_ITEMS = 8;
const DEVIN_REVIEW_SIGNAL_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the sibling fleet-evidence convention. */
export const DEVIN_REVIEW_SIGNAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on record timestamps, the sibling folds' clock-drift tolerance. */
const DEVIN_REVIEW_SIGNAL_FUTURE_SKEW_MS = 60_000;
/** Adverse rows a cell needs inside the window before its recurrence counts. */
export const DEVIN_REVIEW_SIGNAL_MIN_ROWS = 3;
/** Distinct UTC days those rows must span — recurring means recorded across days. */
export const DEVIN_REVIEW_SIGNAL_MIN_DAYS = 2;
/** Distinct pull requests those rows must name — one stubborn PR is not a pattern. */
export const DEVIN_REVIEW_SIGNAL_MIN_PRS = 2;
/** The fleet's own repository label: oversize evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are unbounded text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** Reason labels quoted inside one prompt. */
const MAX_PROMPT_TALLIES = 4;
/** Example PR references quoted inside one prompt. */
const MAX_EXAMPLES = 3;
/** readDevinReviewFindings samples at most this many item bodies per observation. */
const FINDINGS_SAMPLE_MAX = 20;
/** Producer-attribution fields are the writer's bounded() output: null or ≤120 control-free chars. */
const PRODUCER_FIELD_MAX = 120;

/** The cell kinds the fold emits; healthy 'triggered' rows with zero findings never form cells. */
export type DevinReviewSignalCellKind =
  | 'refused-quota-exhausted'
  | 'refused-request-failed'
  | 'refused-missing-auth'
  | 'refused-unknown-plan'
  | 'refused-daily-cap'
  | 'refused-invalid-pr'
  | 'refused-duplicate'
  | 'refused-other'
  | 'findings-unknown'
  | 'producer-findings';

/** One validated journal row. */
export interface DevinReviewSignalRow {
  atMs: number;
  utcDay: string;
  /** The reviewed pull request's repository, owner/name as recorded. */
  repo: string;
  repoKey: string;
  /** The pull request number. */
  number: number;
  headSha: string;
  /** `${repo}#${number}@${headSha}` lowercased — the writer's dedupe identity. */
  key: string;
  state: 'triggered' | 'refused';
  /** The recorded DevinPrReviewReason label on 'refused' rows, or null. */
  reason: string | null;
  /** The recorded devin-bot item count on headSha, or null when the fetch failed. */
  findingsCount: number | null;
  /** How many item bodies the bounded sample carried (≤ FINDINGS_SAMPLE_MAX). */
  findingsSampled: number;
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
}

export interface DevinReviewSignalItemsOptions {
  /** Backlog target in owner/name form; cells emit only for rows whose repo names it. */
  repo: string;
  /** Journal override (default: join(devinHome(), 'review-signals.jsonl') — the writer's own path). */
  journalPath?: string;
  /** Most items one call emits (default DEVIN_REVIEW_SIGNAL_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default DEVIN_REVIEW_SIGNAL_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

const REPO_LABEL = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HEAD_SHA = /^[a-fA-F0-9]{40,64}$/;
const STATES = new Set(['triggered', 'refused']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Bounded no-control text: the writer's identity fields never carry control characters. */
function boundedText(value: unknown, max: number): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > max) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** A producer field: absent or null reads as no attribution; anything else must be the writer's bounded text. */
function producerField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return boundedText(value, PRODUCER_FIELD_MAX) ? value : undefined;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/**
 * Pure: validate one parsed journal line against the writer's record
 * contract — every field recordDevinReviewSignal emits plus the
 * identity, vocabulary and count/sample consistency requirements the
 * observation means. Anything else is not a journal row.
 */
export function parseDevinReviewSignalEntry(value: unknown): DevinReviewSignalRow | null {
  if (!isRecord(value)) return null;
  if (value['v'] !== 1) return null;
  const repo = value['repo'];
  if (typeof repo !== 'string' || !REPO_LABEL.test(repo)) return null;
  const number = value['number'];
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return null;
  const headSha = value['headSha'];
  if (typeof headSha !== 'string' || !HEAD_SHA.test(headSha)) return null;
  const key = value['key'];
  // The writer always sets key = devinPrReviewKey(repo, number, headSha)
  // — the lowercased repo#number@headSha identity the dedupe scans on.
  if (key !== `${repo.toLowerCase()}#${number}@${headSha.toLowerCase()}`) return null;
  const at = value['at'];
  const atMs = typeof at === 'string' ? Date.parse(at) : NaN;
  if (!Number.isFinite(atMs)) return null;
  const state = value['state'];
  if (typeof state !== 'string' || !STATES.has(state)) return null;
  const reason = value['reason'];
  // The writer spreads reason only on 'refused' rows; a 'triggered' row
  // carrying one is off-contract, and a 'refused' reason must be bounded text.
  if (state === 'triggered' ? reason !== undefined : !(reason === undefined || boundedText(reason, PRODUCER_FIELD_MAX))) return null;
  const findingsCount = value['findingsCount'];
  if (!(findingsCount === null || (typeof findingsCount === 'number' && Number.isSafeInteger(findingsCount) && findingsCount >= 0))) return null;
  const findingsSampled = value['findingsSampled'];
  if (typeof findingsSampled !== 'number' || !Number.isSafeInteger(findingsSampled) || findingsSampled < 0 || findingsSampled > FINDINGS_SAMPLE_MAX) return null;
  // readDevinReviewFindings' contract: no fetch (null) or zero matches
  // samples nothing; a positive sample always sits under a count at
  // least its size. A 'refused' observation never read findings at all
  // — the writer only fetches them on 'triggered' — so its count is
  // always null.
  if (state === 'refused' && findingsCount !== null) return null;
  if (findingsCount === null ? findingsSampled !== 0 : findingsSampled > 0 && (findingsCount as number) < findingsSampled) return null;
  if (findingsSampled === 0 && findingsCount !== null && findingsCount !== 0) return null;
  const engine = producerField(value['engine']);
  const model = producerField(value['model']);
  const family = producerField(value['family']);
  const seatId = producerField(value['seatId']);
  if (engine === undefined || model === undefined || family === undefined || seatId === undefined) return null;
  return {
    atMs,
    utcDay: utcDayOf(atMs),
    repo,
    repoKey: repo.toLowerCase(),
    number,
    headSha,
    key,
    state: state as DevinReviewSignalRow['state'],
    reason: typeof reason === 'string' ? reason : null,
    findingsCount: findingsCount as number | null,
    findingsSampled,
    engine,
    model,
    family,
    seatId,
  };
}

/**
 * Pure: parse one journal file's text into validated rows plus the
 * count of lines that were not on-contract records — malformed JSON
 * and off-contract rows are counted, never guessed.
 */
export function parseDevinReviewSignalJournal(text: string): { rows: DevinReviewSignalRow[]; invalidRows: number } {
  const rows: DevinReviewSignalRow[] = [];
  let invalidRows = 0;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseDevinReviewSignalEntry(value);
    if (row === null) { invalidRows += 1; continue; }
    rows.push(row);
  }
  return { rows, invalidRows };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-cell in-window fold before the recurring bars apply. */
export interface DevinReviewSignalCellFold {
  kind: DevinReviewSignalCellKind;
  /** In-window evidence rows carrying the cell's signal. */
  rows: number;
  /** Distinct UTC days. */
  days: Set<string>;
  /** Distinct pull request numbers. */
  prs: Set<number>;
  /** Example `repo#number` references — the observations that keep recurring. */
  examples: string[];
  /** Recorded reason labels across a refused cell's rows ('(none)' when absent). */
  reasons: Map<string, number>;
  firstMs: number | null;
  lastMs: number | null;
}

/** Per-producer in-window fold over 'triggered' rows, evidence rows marked separately. */
export interface DevinReviewSignalProducerFold {
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
  /** Every in-window 'triggered' row for this producer — the denominator. */
  triggered: number;
  /** Triggered rows whose findings fetch recorded a clean zero. */
  clean: number;
  /** Triggered rows whose findings fetch failed (findingsCount null). */
  unknown: number;
  /** Triggered rows with findingsCount >= 1 — the evidence rows. */
  findingsRows: number;
  /** Distinct UTC days across the findings-bearing rows. */
  days: Set<string>;
  /** Distinct pull request numbers across the findings-bearing rows. */
  prs: Set<number>;
  /** Example `repo#number` references across the findings-bearing rows. */
  examples: string[];
  /** Tally of recorded findingsCount values across the findings-bearing rows. */
  findingCounts: Map<number, number>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface DevinReviewSignalFold {
  /** In-window on-contract rows for the target repository — the share denominator. */
  rows: number;
  /** Refused-kind and findings-unknown cells keyed by cell kind. */
  cells: Map<DevinReviewSignalCellKind, DevinReviewSignalCellFold>;
  /** Producer folds keyed by the engine/model/family/seatId tuple, over 'triggered' rows. */
  producers: Map<string, DevinReviewSignalProducerFold>;
  /** Non-blank lines the writer's contract rejected. */
  invalidRows: number;
  /** Parsed rows outside the window. */
  outsideWindow: number;
  /** Parsed rows naming another repository. */
  otherRepo: number;
}

const bump = (map: Map<string, number>, key: string): void => {
  map.set(key, (map.get(key) ?? 0) + 1);
};

const touch = (cell: { firstMs: number | null; lastMs: number | null }, atMs: number): void => {
  cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
  cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
};

/** The DevinPrReviewReason → cell-kind map; 'disabled' is a designed hold and maps to nothing. */
const REFUSED_KIND_OF: Record<string, DevinReviewSignalCellKind> = {
  'quota-exhausted': 'refused-quota-exhausted',
  'request-failed': 'refused-request-failed',
  'missing-auth': 'refused-missing-auth',
  'unknown-plan': 'refused-unknown-plan',
  'daily-cap': 'refused-daily-cap',
  'invalid-pr': 'refused-invalid-pr',
  'duplicate': 'refused-duplicate',
};

const refusedKindOf = (reason: string | null): DevinReviewSignalCellKind =>
  REFUSED_KIND_OF[reason ?? ''] ?? 'refused-other';

/** 'disabled' is the one refusal that is a designed hold — the closed set the fold skips entirely. */
const DESIGNED_REFUSAL = 'disabled';

/** Unit separator: producer tuples are four nullable strings, so the key needs an unambiguous join. */
const PRODUCER_SEP = '\u001f';

const producerKeyOf = (row: DevinReviewSignalRow): string =>
  [row.engine, row.model, row.family, row.seatId].map((v) => v ?? '').join(PRODUCER_SEP);

const exampleOf = (row: DevinReviewSignalRow): string => `${row.repo}#${row.number}`;

const addExample = (examples: string[], example: string): void => {
  if (examples.length < MAX_EXAMPLES * 2 && !examples.includes(example)) examples.push(example);
};

const newSignalCell = (kind: DevinReviewSignalCellKind): DevinReviewSignalCellFold => ({
  kind, rows: 0, days: new Set(), prs: new Set(), examples: [], reasons: new Map(), firstMs: null, lastMs: null,
});

const newProducerFold = (row: DevinReviewSignalRow): DevinReviewSignalProducerFold => ({
  engine: row.engine, model: row.model, family: row.family, seatId: row.seatId,
  triggered: 0, clean: 0, unknown: 0, findingsRows: 0,
  days: new Set(), prs: new Set(), examples: [], findingCounts: new Map(), firstMs: null, lastMs: null,
});

/**
 * Pure: fold journal text into cells for one repository. Rows outside
 * the window, rows naming another repository, 'disabled' refusals and
 * healthy 'triggered' rows (findingsCount 0) never join a cell.
 */
export function foldDevinReviewSignalRows(
  text: string,
  opts: { nowMs: number; windowMs?: number; repo: string },
): DevinReviewSignalFold {
  const parsed = parseDevinReviewSignalJournal(text);
  const fold: DevinReviewSignalFold = { rows: 0, cells: new Map(), producers: new Map(), invalidRows: parsed.invalidRows, outsideWindow: 0, otherRepo: 0 };
  const windowMs = opts.windowMs ?? DEVIN_REVIEW_SIGNAL_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const until = opts.nowMs + DEVIN_REVIEW_SIGNAL_FUTURE_SKEW_MS;
  const targetRepo = opts.repo.trim().toLowerCase();
  const cell = (kind: DevinReviewSignalCellKind): DevinReviewSignalCellFold => {
    let found = fold.cells.get(kind);
    if (found === undefined) {
      found = newSignalCell(kind);
      fold.cells.set(kind, found);
    }
    return found;
  };
  for (const row of parsed.rows) {
    if (row.atMs < windowStart || row.atMs > until) { fold.outsideWindow += 1; continue; }
    if (row.repoKey !== targetRepo) { fold.otherRepo += 1; continue; }
    fold.rows += 1;
    if (row.state === 'refused') {
      // 'disabled' is the designed hold — reviews deliberately off —
      // and never evidence no matter how often it recurs.
      if (row.reason === DESIGNED_REFUSAL) continue;
      const kind = refusedKindOf(row.reason);
      const target = cell(kind);
      target.rows += 1;
      target.days.add(row.utcDay);
      target.prs.add(row.number);
      addExample(target.examples, exampleOf(row));
      bump(target.reasons, row.reason ?? '(none)');
      touch(target, row.atMs);
      continue;
    }
    // 'triggered': every row feeds its producer's denominator; only a
    // null findings fetch or a nonzero count is evidence.
    const pKey = producerKeyOf(row);
    let producer = fold.producers.get(pKey);
    if (producer === undefined) {
      producer = newProducerFold(row);
      fold.producers.set(pKey, producer);
    }
    producer.triggered += 1;
    if (row.findingsCount === null) {
      producer.unknown += 1;
      const target = cell('findings-unknown');
      target.rows += 1;
      target.days.add(row.utcDay);
      target.prs.add(row.number);
      addExample(target.examples, exampleOf(row));
      touch(target, row.atMs);
      continue;
    }
    if (row.findingsCount === 0) {
      producer.clean += 1;
      continue;
    }
    producer.findingsRows += 1;
    producer.days.add(row.utcDay);
    producer.prs.add(row.number);
    addExample(producer.examples, exampleOf(row));
    producer.findingCounts.set(row.findingsCount, (producer.findingCounts.get(row.findingsCount) ?? 0) + 1);
    touch(producer, row.atMs);
  }
  for (const found of fold.cells.values()) found.examples = found.examples.slice(0, MAX_EXAMPLES);
  for (const producer of fold.producers.values()) producer.examples = producer.examples.slice(0, MAX_EXAMPLES);
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

export interface DevinReviewSignalTally {
  /** Sanitized recorded text. */
  text: string;
  count: number;
}

export interface DevinReviewSignalProducer {
  engine: string | null;
  model: string | null;
  family: string | null;
  seatId: string | null;
}

export interface DevinReviewSignalCell {
  kind: DevinReviewSignalCellKind;
  /** In-window evidence rows carrying the cell's signal. */
  rows: number;
  /** Sorted distinct UTC days. */
  days: string[];
  /** Distinct pull request numbers. */
  prs: number;
  /** In-window on-contract rows for the repository overall. */
  records: number;
  /** Example `repo#number` references. */
  examples: string[];
  /** Reason-label tallies across a refused cell's rows, most frequent first. */
  reasons: DevinReviewSignalTally[];
  /** The producer tuple a 'producer-findings' cell groups by; null otherwise. */
  producer: DevinReviewSignalProducer | null;
  /** Producer cells only: every in-window 'triggered' row for the producer. */
  triggered: number | null;
  /** Producer cells only: 'triggered' rows whose findings fetch recorded a clean zero. */
  clean: number | null;
  /** Producer cells only: 'triggered' rows whose findings fetch failed. */
  unknownFindings: number | null;
  /** Producer cells only: tally of recorded findingsCount values. */
  findingCounts: DevinReviewSignalTally[];
  firstSeen: string | null;
  lastSeen: string | null;
  /** True when the bounded tail cut older bytes: counts are a lower bound. */
  lowerBound: boolean;
}

function tallyOf(map: ReadonlyMap<string | number, number>, max: number): DevinReviewSignalTally[] {
  return [...map.entries()]
    .map(([text, count]) => ({ text: String(text), count }))
    .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
    .slice(0, max);
}

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const meetsBars = (rows: number, days: ReadonlySet<string>, prs: ReadonlySet<number>): boolean =>
  rows >= DEVIN_REVIEW_SIGNAL_MIN_ROWS && days.size >= DEVIN_REVIEW_SIGNAL_MIN_DAYS && prs.size >= DEVIN_REVIEW_SIGNAL_MIN_PRS;

/** Fixed-kind severity order; producer cells rank last, sorted by findings rows. */
const KIND_RANK: Record<DevinReviewSignalCellKind, number> = {
  'refused-quota-exhausted': 0,
  'refused-request-failed': 1,
  'refused-missing-auth': 2,
  'refused-unknown-plan': 3,
  'refused-daily-cap': 4,
  'refused-invalid-pr': 5,
  'refused-duplicate': 6,
  'refused-other': 7,
  'findings-unknown': 8,
  'producer-findings': 9,
};

/**
 * Pure: recurring cells — a group at the row/day/PR bars.
 * 'producer-findings' cells additionally quote the producer's full
 * 'triggered' denominator so the findings share reads honestly.
 */
export function devinReviewSignalCells(fold: DevinReviewSignalFold, lowerBound = false): DevinReviewSignalCell[] {
  const cells: DevinReviewSignalCell[] = [];
  for (const found of fold.cells.values()) {
    if (!meetsBars(found.rows, found.days, found.prs)) continue;
    cells.push({
      kind: found.kind,
      rows: found.rows,
      days: [...found.days].sort(),
      prs: found.prs.size,
      records: fold.rows,
      examples: found.examples,
      reasons: tallyOf(found.reasons, MAX_PROMPT_TALLIES),
      producer: null,
      triggered: null,
      clean: null,
      unknownFindings: null,
      findingCounts: [],
      firstSeen: isoOrNull(found.firstMs),
      lastSeen: isoOrNull(found.lastMs),
      lowerBound,
    });
  }
  for (const producer of fold.producers.values()) {
    if (!meetsBars(producer.findingsRows, producer.days, producer.prs)) continue;
    cells.push({
      kind: 'producer-findings',
      rows: producer.findingsRows,
      days: [...producer.days].sort(),
      prs: producer.prs.size,
      records: fold.rows,
      examples: producer.examples,
      reasons: [],
      producer: {
        engine: producer.engine,
        model: producer.model,
        family: producer.family,
        seatId: producer.seatId,
      },
      triggered: producer.triggered,
      clean: producer.clean,
      unknownFindings: producer.unknown,
      findingCounts: tallyOf(producer.findingCounts, MAX_PROMPT_TALLIES),
      firstSeen: isoOrNull(producer.firstMs),
      lastSeen: isoOrNull(producer.lastMs),
      lowerBound,
    });
  }
  return cells.sort((a, b) =>
    KIND_RANK[a.kind] - KIND_RANK[b.kind]
    || b.rows - a.rows
    || a.kind.localeCompare(b.kind));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <devin home>/review-signals.jsonl — devinHome() in src/core/devin/store.ts resolves <ashlr home>/devin (ashlrHome in src/core/cloud/store.ts honors $ASHLR_HOME or ~/.ashlr). recordDevinReviewSignal in src/core/devin/review-signal.ts appends one {v:1, at, repo, number, headSha, key, state, reason?, findingsCount, findingsSampled, engine, model, family, seatId} row per applied merge-autopilot review observation: state \'triggered\' or \'refused\' (the dry-run \'planned\' prediction never journals), findingsCount the devin-ai-integration[bot] item count pinned to headSha or null when the findings fetch failed, and engine/model/family/seatId the merge-state record\'s producer attribution (each null when the record carried none — \'unknown\', never guessed). The only caller is the merge autopilot\'s advisory review gate in src/core/fleet/merge-autopilot.ts under --apply. Until this feed the journal had no reader at all: it exists so recurring gate refusals, findings-fetch failures and per-producer review load accumulate as self-improvement evidence instead of evaporating after each sweep.';

const REPRO = 'Reproduce the fold by reading <devin home>/review-signals.jsonl directly, keeping on-contract rows whose `at` lands inside the window and whose repo names the target case-insensitively, classing \'refused\' rows by their recorded reason (\'disabled\' is a designed hold and never evidence; a refused \'duplicate\' means an earlier \'requested\' row exists for the key but no \'triggered\' outcome, so the head\'s review was never actually requested and the dedupe refuses it forever), \'triggered\' rows with findingsCount null as findings-fetch failures, and \'triggered\' rows with findingsCount >= 1 grouped by the recorded producer tuple. The writer is src/core/devin/review-signal.ts; the gate that produces the signals is fleetDevinReview in src/core/devin/pr-review.ts, called from src/core/fleet/merge-autopilot.ts; the trigger path and its refusal vocabulary are this repository\'s own.';

const NO_CHANGE = 'If the window has rolled forward, the refusals reflect a provider incident or billing state only Mason can change, the findings were bot noise rather than recurring defects, the producer mix has changed, or the verified heads are drawing clean reviews now — report no-change and name the evidence.';

const fieldText = (value: string, max = FIELD_MAX): string =>
  scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);

const tallyText = (tallies: readonly DevinReviewSignalTally[]): string =>
  tallies.map((t) => `'${fieldText(t.text, 80)}' ×${t.count}`).join(', ');

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, 4).join(', ');
  return days.length > 4 ? `${shown} (+${days.length - 4} more)` : shown;
};

const seenText = (cell: DevinReviewSignalCell): string => {
  if (cell.firstSeen === null || cell.lastSeen === null) return '';
  return cell.firstSeen === cell.lastSeen
    ? ` Recorded ${cell.firstSeen}.`
    : ` Recorded ${cell.firstSeen} through ${cell.lastSeen}.`;
};

const boundText = (cell: DevinReviewSignalCell): string =>
  cell.lowerBound ? ' A bounded tail cut older bytes, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const shareText = (cell: DevinReviewSignalCell): string =>
  cell.records > 0 ? ` (${Math.round((cell.rows / cell.records) * 100)}% of the ${cell.records} in-window signal rows)` : '';

/** 'unknown' for a null producer field — the merge-state record carried no attribution. */
const producerFieldText = (value: string | null): string => value === null ? 'unknown' : `'${fieldText(value, 80)}'`;

const producerLabel = (producer: DevinReviewSignalProducer): string =>
  `engine ${producerFieldText(producer.engine)}, model ${producerFieldText(producer.model)}, family ${producerFieldText(producer.family)}, seat ${producerFieldText(producer.seatId)}`;

/** Compact `engine/model[/family[/seat]]` form for titles — 'unknown' where the record carried none. */
const producerTitleLabel = (producer: DevinReviewSignalProducer): string =>
  [producer.engine, producer.model, producer.family, producer.seatId]
    .map((v) => (v === null ? 'unknown' : fieldText(v, 40)))
    .join('/');

const KIND_CLAIM: Record<Exclude<DevinReviewSignalCellKind, 'producer-findings'>, string> = {
  'refused-quota-exhausted': 'the Devin review gate keeps refusing observations on quota or billing grounds — provider-side exhaustion',
  'refused-request-failed': 'the Devin review gate keeps refusing observations on request failures — a lock, journal or API error',
  'refused-missing-auth': 'the Devin review gate keeps refusing observations on missing auth — the connected client cannot be resolved',
  'refused-unknown-plan': 'the Devin review gate keeps refusing observations on unknown plan capacity — the weekly-capacity evidence is missing or unusable',
  'refused-daily-cap': 'the Devin review gate keeps refusing observations on the configured daily cap — review demand exceeds review.maxPerDay',
  'refused-invalid-pr': 'the Devin review gate keeps refusing observations on invalid PR references — the autopilot is feeding it rows it cannot parse',
  'refused-duplicate': 'the Devin review gate keeps refusing observations as duplicate — earlier requests for those heads never reached \'triggered\', so the dedupe refuses them forever',
  'refused-other': 'the Devin review gate keeps refusing observations for reasons outside the closed vocabulary',
  'findings-unknown': 'the Devin review findings fetch keeps failing — reviews trigger but the devin-bot item read returns nothing',
};

function signalPrompt(cell: DevinReviewSignalCell): string {
  const examples = cell.examples.length === 0 ? '' : ` Example pull requests: ${cell.examples.join(', ')}.`;
  const reasons = cell.reasons.length === 0 ? '' : ` Recorded reasons: ${tallyText(cell.reasons)}.`;
  if (cell.kind === 'producer-findings') {
    const producer = cell.producer;
    if (producer === null) return '';
    const counts = cell.findingCounts.length === 0 ? '' : ` Recorded finding counts: ${tallyText(cell.findingCounts)}.`;
    const split = `Of the producer's ${cell.triggered} in-window 'triggered' observations, ${cell.rows} recorded at least one finding, ${cell.clean} recorded a clean zero and ${cell.unknownFindings} had a failed findings fetch.`;
    return [
      `Phantom's Devin review-observation journal keeps recording devin-ai-integration[bot] findings on pull requests attributed to one producer — ${cell.rows} findings-bearing observation(s) across ${cell.days.length} UTC day(s) (${daysText(cell.days)}) and ${cell.prs} distinct pull request(s)), the self-improvement work this backlog exists for.`,
      '',
      `Producer attribution: ${producerLabel(producer)}. ${split}${counts}${examples}${shareText(cell)}${seenText(cell)}${boundText(cell)}`,
      '',
      EVIDENCE,
      '',
      `Find whether the findings name recurring real defects this producer repeats — missing tests, convention violations, scope creep, broken contracts — worth a routing, prompt or lane adjustment, or bot noise the fleet should discount. The merge-state producer attribution comes from the FleetMergeStateV1 record (LandingProducer in src/core/fleet/fleet-types.ts); engine/model/family/seatId nulls render 'unknown' and were never guessed. Findings are advisory devin-ai-integration[bot] observations pinned to the verified head — they never changed merge classification or gates, and shadow selections never steered those runs, so read them as association evidence, not causation. Check the newest rows' finding counts and the PRs they name before proposing any weight or routing change; per-producer outcome tallies also live in \`phm fleet router-weights\` and \`phm skills list --outcomes\`.`,
      '',
      `If the findings are informational, the producer mix has changed, or the same heads are no longer drawing findings, report no-change and name the evidence. ${NO_CHANGE}`,
      '',
      REPRO,
    ].join('\n');
  }
  const claim = KIND_CLAIM[cell.kind];
  const observation = cell.kind === 'findings-unknown'
    ? "a 'triggered' observation whose findingsCount is null — the review fired but readDevinReviewFindings returned null"
    : `a 'refused' observation carrying reason '${cell.kind === 'refused-other' ? '(unlabeled or off-vocabulary)' : cell.kind.slice('refused-'.length)}'`;
  return [
    `Phantom's Devin review-observation journal keeps recording ${claim} — ${cell.rows} adverse row(s) across ${cell.days.length} UTC day(s) (${daysText(cell.days)}) and ${cell.prs} distinct pull request(s), the self-improvement work this backlog exists for.`,
    '',
    `Each row is one recordDevinReviewSignal observation for the merge autopilot's advisory review gate: ${observation}.${reasons}${examples}${shareText(cell)}${seenText(cell)}${boundText(cell)}`,
    '',
    EVIDENCE,
    '',
    cell.kind === 'refused-quota-exhausted'
      ? `Find why the review gate keeps hitting quota exhaustion: triggerDevinPrReviewOnce refuses 'quota-exhausted' before the API call when the weekly-capacity projection shows no remaining headroom or a quota-exhausted attempt already landed that local day — so each journaled row is a distinct day-level exhaustion event, and recurrence across days means the Devin plan's review quota is chronically exhausted. Check readPublishedDevinWeekly (src/core/devin/weekly-capacity.ts) freshness and whether the autopilot's review demand exceeds the plan; provider billing and plan changes are owner-only — name them rather than working around them.`
      : cell.kind === 'refused-request-failed'
        ? `Find why review observations keep failing: 'request-failed' covers the journal lock being unavailable ('journal-unavailable' from acquireLocalStoreLock in src/core/fleet/local-store-lock.ts), the writer's outer catch ('unavailable' — including the sibling pr-reviews.jsonl oversize throw journalRows raises past its own read bound), and API-side trigger failures. The signal journal keeps only the reason label, so correlate with the pr-reviews.jsonl 'failed' rows the sibling devin-review feed folds and check which side — local lock/journal contention or the Devin API — the failures cluster on.`
        : cell.kind === 'refused-missing-auth'
          ? `Find why the review gate keeps missing auth: fleetDevinReview's connectedClient() resolution (src/core/devin/service.ts, the keychain/secret path in src/core/devin/secret.ts) is returning an error, so no review can be requested at all. Check whether the Devin connection file under the devin home is present and valid; credential setup and rotation are owner-only — name them rather than working around them.`
          : cell.kind === 'refused-unknown-plan'
            ? `Find why plan capacity keeps reading unknown: readPublishedDevinWeekly returns null or a null/non-finite remaining, so the gate cannot prove headroom and refuses every observation. Check the weekly-capacity measurement publisher and the consumption-connection state under the devin home (src/core/devin/weekly-capacity.ts, src/core/devin/store.ts); a measurement that stopped landing is this repository's evidence-capture gap to fix.`
            : cell.kind === 'refused-daily-cap'
              ? `Find why review demand keeps exceeding the daily cap: review.maxPerDay (default 5, src/core/devin/pr-review.ts and the devin config) refuses every actable head past the cap each local day, so recurrence across days means the fleet's open-PR review demand structurally exceeds the configured bound. Decide whether the cap should rise for the fleet's PR volume (a config change this repository owns) or whether the autopilot should stop re-asking heads whose reviews already landed — check the dedupe path before changing the cap.`
              : cell.kind === 'refused-invalid-pr'
                ? `Find why the autopilot keeps feeding unparseable PR references: 'invalid-pr' means parseDevinPrRef rejected the repo/number or the headSha failed the 40-64 hex check — the merge-autopilot row construction (src/core/fleet/merge-autopilot.ts classifyRecord) or the FleetMergeStateV1 records it reads are supplying malformed identity. This is a caller bug shape, not a provider problem: find which field goes bad and fix the producer of the bad rows.`
                : cell.kind === 'refused-duplicate'
                  ? `Find why review coverage keeps holing: a journaled refused 'duplicate' means triggerDevinPrReviewOnce saw a 'requested' row for the key but fleetDevinReview found no 'triggered' outcome for it in pr-reviews.jsonl — the first attempt failed, quota-refused or died mid-flight, and the dedupe now refuses that PR head forever, so those heads will never get a Devin review. Check whether the dedupe should treat a 'requested' row followed by 'failed'/'quota-exhausted' — or one stale past an orphan bound — as retryable rather than 'duplicate' (src/core/devin/pr-review.ts journalRows + the duplicate check); the sibling devin-review feed names the same hole as 'orphaned-request' from the trigger journal's side.`
                  : cell.kind === 'findings-unknown'
                    ? `Find why the findings fetch keeps failing: these are 'triggered' observations — the review itself fired — whose readDevinReviewFindings call (src/core/devin/pr-review.ts) returned null: the host token fetch, the transport GET on /repos/{repo}/pulls/{n}/comments|reviews, or a non-200/non-array response. The review load is healthy; only the findings evidence is dark. Check the autopilot's HostMergeDeps token/transport wiring in src/core/fleet/merge-autopilot.ts and whether the failures cluster on one repository or one error shape.`
                    : `Find why the review gate keeps refusing for reasons outside the closed DevinPrReviewReason vocabulary: 'refused-other' collects 'refused' rows whose reason is absent or unrecognized — off-contract rows the parser still accepts as bounded text, or a future writer vocabulary this fold predates. Read the raw rows' reason labels in ${'review-signals.jsonl'} and decide whether a new reason deserves its own cell kind here.`,
    '',
    `Fix what lives here — the capacity gate's accuracy, the dedupe's treatment of unresolved requests, the findings fetch's error handling, the auth/plan evidence path, or the caller feeding bad PR references.${cell.kind.startsWith('refused-') && cell.kind !== 'refused-other' ? ' If the refusal reflects a provider plan cap only Mason can change, name it as owner-only.' : ''} ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

const TITLES: Record<DevinReviewSignalCellKind, string> = {
  'refused-quota-exhausted': 'Devin review observations keep refused on quota exhaustion',
  'refused-request-failed': 'Devin review observations keep refused on request failures',
  'refused-missing-auth': 'Devin review observations keep refused on missing auth',
  'refused-unknown-plan': 'Devin review observations keep refused on unknown plan capacity',
  'refused-daily-cap': 'Devin review observations keep refused on the daily review cap',
  'refused-invalid-pr': 'Devin review observations keep refused on invalid PR references',
  'refused-duplicate': 'Devin review observations keep refused as duplicate — earlier requests never completed',
  'refused-other': 'Devin review observations keep refused for unrecognized reasons',
  'findings-unknown': 'Devin review findings fetch keeps failing',
  'producer-findings': 'Devin review findings keep landing on one producer\'s PRs',
};

const AREAS: Record<DevinReviewSignalCellKind, string> = {
  'refused-quota-exhausted': 'devin-review-signal-quota',
  'refused-request-failed': 'devin-review-signal-failed',
  'refused-missing-auth': 'devin-review-signal-auth',
  'refused-unknown-plan': 'devin-review-signal-plan',
  'refused-daily-cap': 'devin-review-signal-daily-cap',
  'refused-invalid-pr': 'devin-review-signal-invalid-pr',
  'refused-duplicate': 'devin-review-signal-duplicate',
  'refused-other': 'devin-review-signal-other',
  'findings-unknown': 'devin-review-signal-findings-unknown',
  'producer-findings': 'devin-review-signal-producer',
};

/** The cell's dedupe identity: the kind for fixed cells, the producer tuple for producer cells. */
const cellIdentityOf = (cell: DevinReviewSignalCell): string =>
  cell.kind === 'producer-findings' && cell.producer !== null
    ? `producer:${[cell.producer.engine, cell.producer.model, cell.producer.family, cell.producer.seatId].join('\u001f')}`
    : cell.kind;

function devinReviewSignalItem(cell: DevinReviewSignalCell, repo: string): CloudBacklogItem {
  const id = `devin-review-signal-${cell.kind}-${createHash('sha256').update(`review-signals:${repo.trim().toLowerCase()}:${cellIdentityOf(cell)}`).digest('hex').slice(0, 16)}`;
  const title = cell.kind === 'producer-findings' && cell.producer !== null
    ? `Devin review findings keep landing on ${producerTitleLabel(cell.producer)} PRs`
    : TITLES[cell.kind];
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: signalPrompt(cell),
    area: AREAS[cell.kind],
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name the fleet-repo gate matches: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

function oversizePrompt(): string {
  return [
    `Phantom's Devin review-observation journal has outgrown its soft append bound — recordDevinReviewSignal now silently skips every append, so merge-autopilot review observations are no longer accumulating as self-improvement evidence even though the reviews themselves still run.`,
    '',
    `review-signals.jsonl is append-only with no rotation: past ${REVIEW_SIGNAL_JOURNAL_MAX_BYTES} bytes fileSize() trips the writer's bound check and recordDevinReviewSignal returns false before appending — the gate call, the findings fetch and the sweep all continue unaffected; only the evidence capture goes dark, invisibly, because the writer is deliberately best-effort. The file records this install's Devin review observations across every repository the fleet merge-state directory covers — the merge autopilot's advisory gate alone — so the condition is install-wide, not one repo's evidence.`,
    '',
    EVIDENCE,
    '',
    `Find why the journal reached its bound and fix the growth or the bound: rows are small but append once per actable PR per applied sweep with no compaction — check whether the retained tail still serves any reader (until this feed none existed; the fold reads a bounded tail so older bytes are already invisible to it), whether REVIEW_SIGNAL_JOURNAL_MAX_BYTES in src/core/devin/store.ts should rise or the file should rotate like the sibling journals do. The writer and its bound are this repository's own.`,
    '',
    `If the file was already truncated or rotated by hand and the newest tail reads clean, report no-change and name the evidence. ${NO_CHANGE}`,
    '',
    REPRO,
  ].join('\n');
}

function oversizeItem(repo: string): CloudBacklogItem {
  return {
    id: `devin-review-signal-journal-oversize-${createHash('sha256').update(`review-signals-oversize:${repo.trim().toLowerCase()}`).digest('hex').slice(0, 16)}`,
    title: 'Devin review-observation journal exceeded its append bound — signal capture stopped'.slice(0, MAX_TITLE_CHARS),
    prompt: oversizePrompt(),
    area: 'devin-review-signal-oversize',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the Devin review-observation journal's recurring
 * adverse evidence plus its oversize condition. Total: any read or
 * fold failure yields no items rather than throwing into discovery.
 */
export async function devinReviewSignalBacklogItems(opts: DevinReviewSignalItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '') return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowMs ?? DEVIN_REVIEW_SIGNAL_WINDOW_MS;
    const journalPath = opts.journalPath ?? join(devinHome(), 'review-signals.jsonl');
    // The tail bound IS the writer's own append bound: truncated means
    // the file passed REVIEW_SIGNAL_JOURNAL_MAX_BYTES and
    // recordDevinReviewSignal now skips every append — the oversize
    // condition — while the retained tail still folds cells as a
    // stated lower bound.
    const read = await readLedgerTail(journalPath, REVIEW_SIGNAL_JOURNAL_MAX_BYTES);
    if (read.state !== 'read') return [];
    const fold = foldDevinReviewSignalRows(read.text, { nowMs, windowMs, repo });
    const cells = devinReviewSignalCells(fold, read.truncated);
    const items: CloudBacklogItem[] = [];
    // Oversize is an install-wide journal-health condition with no repo
    // attribution — emit it only for the fleet's own repository, the
    // sibling convention for repo-less install evidence.
    if (read.truncated && fleetRepoName(repo) === FLEET_REPO_NAME) {
      items.push(oversizeItem(repo));
    }
    const limit = Math.max(1, Math.min(opts.limit ?? DEVIN_REVIEW_SIGNAL_BACKLOG_MAX_ITEMS, DEVIN_REVIEW_SIGNAL_ITEM_HARD_MAX));
    items.push(...cells.slice(0, limit).map((cell) => devinReviewSignalItem(cell, repo)));
    return items.slice(0, DEVIN_REVIEW_SIGNAL_ITEM_HARD_MAX);
  } catch {
    return [];
  }
}
