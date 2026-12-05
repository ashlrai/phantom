/**
 * Decide-option telemetry → self-improvement backlog items.
 *
 * recordEvent (src/core/metrics/telemetry.ts) appends one schema-v1 row per
 * telemetry event to $ASHLR_HOME/metrics/events.jsonl — the Phantom home's
 * metrics dir, resolved by ashlrHome() ($ASHLR_HOME when absolute, else
 * ~/.ashlr). The `decision` kind records one `decide({question, options})`
 * call per row (src/core/decide/options.ts): `choice` — one of the caller's
 * options or the literal "unknown", the contract's honest cannot-tell
 * verdict — `options` (how many were offered), `confidence`, `ms` and
 * `attempts` (the contract's one built-in retry), attributed by the usual
 * sessionId/agent/model/repo fields plus `taskType`, which the producer
 * fills with the caller's `use` label ('cli' for `phm decide`,
 * 'empty-job-class' for the fleet's unmatched-empty-job classifier). The
 * `model` field is present only when a model actually answered; a row
 * without one means every attempt failed before a reply arrived.
 *
 * Until now the journal's only content folds were the sibling telemetry
 * feeds — telemetryQualityBacklogItems folds pr.* quality evidence,
 * telemetryCaptureBacklogItems tallies per-kind capture coverage, and
 * toolCalledBacklogItems folds tool.called failure recurrence. None reads
 * what the decision rows SAY: which `use` surfaces keep ending "unknown"
 * and whether the unknowns are unreachable-router evidence (no model
 * field) or a model that was asked and declined. `decision` is the one
 * kind with an in-tree producer, so its rows are also the liveness proof
 * the capture fold counts — but liveness is not health: a decide surface
 * whose calls keep resolving to "unknown" is degraded machinery (a
 * question its context cannot answer, a router with no verified cheap
 * model, a reply format the model cannot produce) that looked like
 * ordinary per-call noise in a journal nobody folded, never work.
 *
 * decisionBacklogItems carries the same recorded evidence into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling feeds beside it.
 *
 * Beyond the unknown recurrence bars the fold also tallies the answered
 * calls' recorded `confidence` — the decide contract finishes every
 * "unknown" verdict at 0, so the reading lives on answered rows only —
 * and quotes its mean and lowest value in each prompt: the model's own
 * certainty in the option it picked, evidence for whether a use's
 * answers are confident picks or guesses.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's bounded
 *    no-follow tail at TELEMETRY_JOURNAL_MAX_BYTES — the same bound and
 *    reader the sibling telemetry feeds use; nothing is written and no
 *    network is touched. A missing journal is the writer's normal
 *    first-run/unused state and yields no items; an unreadable or
 *    non-file path emits nothing here because the sibling
 *    telemetryQualityBacklogItems already emits the journal-health item
 *    for the same path — one journal, one health signal.
 *  - Rows count only under the writer's contract. A journal line parses
 *    only as a recordEvent row — schema v1, a bounded id, an ISO ts, the
 *    closed kind vocabulary, the attribution field set and the per-kind
 *    required fields validInput enforces — via the sibling fold's own
 *    parseTelemetryQualityText, so this feed and the sibling folds can
 *    never disagree about what a valid row is. Malformed lines are
 *    counted as invalid rows and skipped, never folded; they are stated
 *    in prompts as coverage, not re-flagged (the sibling's corrupt-lines
 *    item owns that signal at its own bar).
 *  - Windowed and replay-safe. Only decision rows whose ts falls inside
 *    the 7-day window (plus the sibling skew tolerance) fold; event ids
 *    dedupe exactly as rollup() dedupes them, so a replayed receipt
 *    cannot inflate a use's counts. "unknown" is the writer's honest
 *    cannot-tell verdict — quoted as recorded, never reinterpreted; the
 *    question and context text are never in the journal by contract, so
 *    nothing here can leak them.
 *  - Recurring means unknown across days at a rate that cannot be a
 *    transient burst: a use cell emits only when its in-window decisions
 *    reach DECISION_MIN_CALLS, its "unknown" rows reach
 *    DECISION_MIN_UNKNOWNS, unknowns are at least
 *    DECISION_MIN_UNKNOWN_SHARE of calls, and the rows span at least
 *    DECISION_MIN_DAYS distinct UTC days — a few manual `phm decide`
 *    calls or a one-day router outage stays quiet. The bars are the
 *    same shape the sibling tool-called feed applies to failures.
 *  - Fleet machinery only. The journal describes this install's agents,
 *    so items emit only for the fleet's own repository ('phantom'
 *    last-segment match, the same rule the sibling machinery feeds
 *    apply); self-improvement pointed at another repository inherits
 *    nothing.
 *  - Dedup is downstream. The item id embeds a hash of the use label —
 *    never the tallies or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; a use whose
 *    decisions recover simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, first/last-seen bounds are stated, a truncated
 *    tail read is named a lower bound, journal strings are scrubbed,
 *    flattened and capped before they reach a prompt, and the brief
 *    names the journal, the writer, the "unknown" verdicts it covers and
 *    the usual no-change escape.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ashlrHome, CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import type { TelemetryEvent } from '../metrics/telemetry.js';
import { readLedgerTail, type LedgerTailRead } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  parseTelemetryQualityText,
  TELEMETRY_JOURNAL_MAX_BYTES,
} from './telemetry-quality-backlog.js';

/** Items one call may emit; use cells are bounded by the limit and hard cap. */
export const DECISION_BACKLOG_MAX_ITEMS = 8;
const DECISION_ITEM_HARD_MAX = 25;
/** Evidence window: seven days, the same convention the sibling telemetry feeds anchor on. */
export const DECISION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Future-skew allowance on journal timestamps, same convention the sibling folds tolerate. */
const DECISION_FUTURE_SKEW_MS = 60_000;
/** In-window decisions a use needs before its unknown share means anything. */
export const DECISION_MIN_CALLS = 10;
/** "unknown" rows a use needs in-window before recurrence is claimed. */
export const DECISION_MIN_UNKNOWNS = 4;
/** Unknowns must be at least this share of the cell's calls — half or more could not be decided. */
export const DECISION_MIN_UNKNOWN_SHARE = 0.5;
/** Distinct UTC days the calls must span — recurring means recorded across days. */
export const DECISION_MIN_DAYS = 2;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded strings are untrusted text; flatten, scrub and cap before use. */
const FIELD_MAX = 160;
/** The fleet's own repository label: decision evidence is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** The `use` bucket for decision rows that recorded no taskType attribution. */
export const DECISION_UNLABELED_USE = '(unlabeled use)';
/** Distinct model attributions tracked per use before the rest is summarized. */
const MODEL_SAMPLES_MAX = 6;

export interface DecisionItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Most items one call emits (default DECISION_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Evidence window in ms (default DECISION_WINDOW_MS). */
  windowMs?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
  /** Journal path override (default: join(ashlrHome(), 'metrics', 'events.jsonl'), metricsFile()'s resolution). */
  journalPath?: string;
  /**
   * Injected journal read (tests); skips the readLedgerTail call when set.
   * An explicit non-'read' state withholds the evidence — missing stays
   * quiet and every other state yields nothing because the sibling
   * telemetry-quality feed owns the journal-health item for this path.
   */
  journal?: LedgerTailRead;
}

// ---------------------------------------------------------------------------
// Fold — per-use decision tallies inside the window
// ---------------------------------------------------------------------------

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Journal-recorded strings are untrusted text; flatten runs of whitespace before use. */
function flatText(value: string): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
}

function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(flatText(value)).slice(0, max);
}

/** One `use` surface's slice of the in-window decision rows. */
export interface DecisionCell {
  /** The recorded `use` label (the row's taskType attribution), or DECISION_UNLABELED_USE. */
  use: string;
  /** Contract-valid decision rows for this use inside the window. */
  calls: number;
  /** Rows whose choice verdict was "unknown" — the contract's cannot-tell answer. */
  unknowns: number;
  /** Unknown rows carrying no model field — no attempt produced a reply. */
  unknownNoModel: number;
  /** Rows carrying no model field at all (a subset of unknowns by the writer's contract). */
  noModel: number;
  /** Rows whose attempts reached the contract's one built-in retry. */
  retries: number;
  /** Retried rows that still ended "unknown". */
  unknownRetries: number;
  /**
   * Answered (non-"unknown") calls — the rows that carry a real
   * confidence reading. The decide contract finishes every "unknown"
   * verdict at confidence 0, so the field is folded over answered calls
   * only: it is the model's own recorded certainty in the option it
   * picked, quoted so a surface whose answers are guesses reads
   * differently from one whose answers are confident.
   */
  answered: number;
  /** Sum of the recorded `confidence` over answered calls, for the prompt's mean. */
  confidenceSum: number;
  /** Lowest recorded `confidence` over answered calls; null when none answered. */
  confidenceMin: number | null;
  /** Distinct UTC days the calls fall on. */
  days: Set<string>;
  firstSeen: string;
  lastSeen: string;
  /** Longest recorded ms inside the cell, when any row carried one. */
  maxMs: number | null;
  /** Sum of the offered `options` counts, for the prompt's average. */
  optionsSum: number;
  /** Model attributions on rows that carried one, capped at MODEL_SAMPLES_MAX; overflow counted. */
  models: Map<string, number>;
  modelOverflow: number;
}

export interface DecisionFold {
  /** Contract-valid in-window events folded. */
  events: number;
  /** decision rows skipped: outside the window or future-dated beyond skew. */
  skippedRows: number;
  /** Per-use cells, strongest adverse evidence first. */
  cells: DecisionCell[];
}

/**
 * Pure: does one use cell meet the recurring bars? Enough calls for an
 * unknown share to mean anything, enough unknowns to be recurrence, at
 * least half undecidable, across the cell's distinct days — the same bar
 * shape the sibling tool-called fold applies to ok:false failures.
 */
function cellRecurring(calls: number, unknowns: number): boolean {
  return calls >= DECISION_MIN_CALLS
    && unknowns >= DECISION_MIN_UNKNOWNS
    && unknowns / calls >= DECISION_MIN_UNKNOWN_SHARE;
}

/**
 * Pure: fold validated in-window events into per-use decision cells. Only
 * decision rows contribute — every other kind is contract-checked by the
 * shared parser and simply not decision evidence. A cell emits when its
 * whole-use slice meets the recurring bars; the cell's own days must span
 * DECISION_MIN_DAYS.
 */
export function foldDecisionEvents(
  events: readonly TelemetryEvent[],
  opts: { nowMs: number; windowMs?: number },
): DecisionFold {
  const windowMs = opts.windowMs ?? DECISION_WINDOW_MS;
  const windowStart = opts.nowMs - windowMs;
  const byUse = new Map<string, DecisionCell>();
  const fold: DecisionFold = { events: 0, skippedRows: 0, cells: [] };

  // rollup()'s replay dedupe (the Map keeps the last row per id) applies
  // before windowing, so a replayed receipt cannot inflate a use's counts.
  for (const e of [...new Map(events.map((ev) => [ev.id, ev])).values()]) {
    if (e.kind !== 'decision') continue;
    const atMs = Date.parse(e.ts);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > opts.nowMs + DECISION_FUTURE_SKEW_MS) {
      fold.skippedRows += 1;
      continue;
    }
    fold.events += 1;

    const iso = new Date(atMs).toISOString();
    const utcDay = utcDayOf(atMs);
    const use = e.taskType ?? DECISION_UNLABELED_USE;
    let cell = byUse.get(use);
    if (cell === undefined) {
      cell = {
        use, calls: 0, unknowns: 0, unknownNoModel: 0, noModel: 0,
        retries: 0, unknownRetries: 0, answered: 0, confidenceSum: 0, confidenceMin: null,
        days: new Set<string>(),
        firstSeen: iso, lastSeen: iso, maxMs: null, optionsSum: 0,
        models: new Map(), modelOverflow: 0,
      };
      byUse.set(use, cell);
    }
    cell.calls += 1;
    cell.optionsSum += e.options;
    const unknown = e.choice === 'unknown';
    if (unknown) cell.unknowns += 1;
    else {
      cell.answered += 1;
      cell.confidenceSum += e.confidence;
      cell.confidenceMin = cell.confidenceMin === null ? e.confidence : Math.min(cell.confidenceMin, e.confidence);
    }
    const model = e.model;
    const hasModel = model !== undefined && model !== '';
    if (!hasModel) {
      cell.noModel += 1;
      if (unknown) cell.unknownNoModel += 1;
    } else {
      const seen = cell.models.get(model);
      if (seen !== undefined) cell.models.set(model, seen + 1);
      else if (cell.models.size >= MODEL_SAMPLES_MAX) cell.modelOverflow += 1;
      else cell.models.set(model, 1);
    }
    if (e.attempts >= 2) {
      cell.retries += 1;
      if (unknown) cell.unknownRetries += 1;
    }
    cell.days.add(utcDay);
    cell.firstSeen = iso < cell.firstSeen ? iso : cell.firstSeen;
    cell.lastSeen = iso > cell.lastSeen ? iso : cell.lastSeen;
    if (cell.maxMs === null || e.ms > cell.maxMs) cell.maxMs = e.ms;
  }

  const recurring = [...byUse.values()].filter((cell) =>
    cell.days.size >= DECISION_MIN_DAYS && cellRecurring(cell.calls, cell.unknowns));
  recurring.sort((a, b) => b.unknowns - a.unknowns || b.calls - a.calls || a.use.localeCompare(b.use));
  fold.cells = recurring;
  return fold;
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE = 'If the window has rolled forward, the use\'s decisions recovered on their own, the unknowns were a one-off burst (a router outage, a provider incident, a single bad question batch) the later rows absorbed, the "unknown" verdicts are the contract working as designed on genuinely unanswerable questions, the missing model field traces to pinned ops machinery or owner-side state this repo does not own — report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the journal, its writer and its existing readers are named so the session can reproduce the fold. */
const EVIDENCE = 'The evidence is metrics/events.jsonl under the Phantom state directory ($ASHLR_HOME when absolute, else ~/.ashlr — ashlrHome()\'s resolution; ensurePrivateDirectory makes the dirs 0700 and recordEvent writes the file 0600 with O_APPEND|O_NOFOLLOW): the append-only telemetry journal src/core/metrics/telemetry.ts recordEvent writes one v1 row per session/usage/tool.called/decision/pr event into. decision rows are written by the option form of `decide` (src/core/decide/options.ts — `phm decide` records use \'cli\', the fleet\'s unmatched-empty-job classifier records use \'empty-job-class\' behind ASHLR_EMPTY_DECIDE, and `phm metrics record` can record rows by hand) plus any future caller that passes a `use` label; the row contract (choice verdict, options count, confidence, measured ms, attempts, the use label as taskType, model only when a model answered) is fixed in telemetry.ts\'s validInput regardless of producer. Its readers until this feed were scoring.ts\'s rollup (which skips decision rows outright), gatherProposals\' manual metrics-quality proposal, the sibling telemetryQualityBacklogItems/telemetryCaptureBacklogItems/toolCalledBacklogItems folds (pr.* quality cells, per-kind capture coverage, per-tool failure recurrence) — none of which folded what the decision rows say about per-use unknown recurrence, so a decide surface whose calls kept ending "unknown" never became scheduled work until decisionBacklogItems carried the journal into discoverBacklog for `phm improve discover` and the scheduler\'s autoDiscover.';

function seenText(firstSeen: string, lastSeen: string): string {
  return firstSeen === lastSeen
    ? ` First recorded ${firstSeen}.`
    : ` First recorded ${firstSeen}, last ${lastSeen}.`;
}

function coverageNote(fold: DecisionFold, invalidRows: number, truncated: boolean): string {
  const notes: string[] = [];
  if (truncated) notes.push('the bounded journal tail read dropped older rows, so every count is a lower bound');
  if (fold.skippedRows > 0) notes.push(`${fold.skippedRows} journal row(s) fell outside the window and were not folded`);
  if (invalidRows > 0) notes.push(`${invalidRows} journal line(s) failed the recordEvent contract and were not folded`);
  return notes.length > 0 ? ` ${notes.join('; ')}.` : '';
}

function modelsText(cell: DecisionCell): string {
  if (cell.models.size === 0) return '';
  const parts = [...cell.models.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([model, n]) => `'${fieldText(model, 80)}' (${n})`);
  const overflow = cell.modelOverflow > 0 ? `, and ${cell.modelOverflow} other model attribution(s)` : '';
  return ` Models that answered: ${parts.join(', ')}${overflow}.`;
}

function cellCounts(cell: DecisionCell): string {
  const share = cell.calls > 0 ? Math.round((cell.unknowns / cell.calls) * 100) : 0;
  const daySpan = cell.days.size === 1 ? 'one UTC day' : `${cell.days.size} distinct UTC days`;
  return `${cell.calls} in-window decisions, ${cell.unknowns} ending "unknown" (${share}%) across ${daySpan}`;
}

function breakdownText(cell: DecisionCell): string {
  const parts: string[] = [];
  const modelDeclined = cell.unknowns - cell.unknownNoModel;
  if (cell.unknownNoModel > 0) {
    parts.push(`${cell.unknownNoModel} unknown(s) carried no model field — every attempt failed before a reply arrived, so the router call itself never produced an answer`);
  }
  if (modelDeclined > 0) {
    parts.push(`${modelDeclined} unknown(s) were answered "unknown" by a model — it replied but could not pick one of the offered options from the question and context`);
  }
  if (cell.retries > 0) {
    parts.push(`${cell.retries} call(s) needed the contract's one built-in retry (${cell.unknownRetries} of them still ended "unknown")`);
  }
  if (cell.noModel > cell.unknownNoModel) {
    parts.push(`${cell.noModel - cell.unknownNoModel} further row(s) carried no model field`);
  }
  const avgOptions = cell.calls > 0 ? Math.round((cell.optionsSum / cell.calls) * 10) / 10 : 0;
  parts.push(`the calls offered an average of ${avgOptions} option(s)`);
  if (cell.answered > 0 && cell.confidenceMin !== null) {
    const mean = Math.round((cell.confidenceSum / cell.answered) * 100) / 100;
    const lowest = Math.round(cell.confidenceMin * 100) / 100;
    parts.push(`${cell.answered} answered call(s) recorded mean confidence ${mean} (lowest ${lowest}) — the model's own certainty in the option it picked, quoted as recorded`);
  }
  if (cell.maxMs !== null) parts.push(`longest recorded decision ${Math.round(cell.maxMs)} ms`);
  return parts.join('; ') + '.';
}

function decisionPrompt(cell: DecisionCell, fold: DecisionFold, invalidRows: number, truncated: boolean, windowDays: number): string {
  return [
    `Phantom's decide telemetry keeps recording '${fieldText(cell.use, 80)}' decisions that end "unknown" — the self-improvement signal this backlog exists for.`,
    '',
    `${cellCounts(cell)} inside the ${windowDays}-day window${seenText(cell.firstSeen, cell.lastSeen)} ${breakdownText(cell)}${modelsText(cell)}${coverageNote(fold, invalidRows, truncated)}`,
    '',
    `"unknown" is the decide contract's honest cannot-tell verdict, not a guess and not an error count: decide({question, options}) asks the router's cheapest verified model to pick one listed option or say it cannot tell, retries once on an unusable reply, and returns "unknown" rather than invent an answer — the question and context text are never journaled. One unknown is a fair outcome on a genuinely unanswerable question; this share recurring across days means the use's questions are not answerable from the context its callers pass, the router has no reachable verified cheap model for these calls, or the model keeps failing the reply contract — working as recorded, never a hidden failure tally.`,
    '',
    EVIDENCE,
    '',
    `Find why '${fieldText(cell.use, 80)}' keeps ending "unknown": locate the use's call sites (the 'use' label is the caller's own — 'cli' is \`phm decide\`, 'empty-job-class' is the fleet's unmatched-empty-job classifier in src/core/fleet/empty-jobs.ts, and any other label names its own caller in src/), check whether the unknowns cluster on the no-model rows (the router gateway never produced a reply — a routing or availability gap) or the model-answered rows (the model declined — a question/context quality or model-capability gap), and whether the retried rows show a reply-format problem the model cannot satisfy. If the unknowns were a transient burst the window has since absorbed, genuinely unanswerable questions the contract correctly refused, or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function unlabeledPrompt(cell: DecisionCell, fold: DecisionFold, invalidRows: number, truncated: boolean, windowDays: number): string {
  return [
    `Phantom's decide telemetry keeps recording decisions that end "unknown" — the self-improvement signal this backlog exists for.`,
    '',
    `${cellCounts(cell)} inside the ${windowDays}-day window${seenText(cell.firstSeen, cell.lastSeen)} ${breakdownText(cell)}${modelsText(cell)}${coverageNote(fold, invalidRows, truncated)}`,
    '',
    `These rows carried no \`use\` label, so no caller name is recorded — they came from \`phm metrics record\` or a producer that did not pass one. "unknown" is the decide contract's honest cannot-tell verdict, not a guess and not an error count: decide({question, options}) asks the router's cheapest verified model to pick one listed option or say it cannot tell, retries once on an unusable reply, and returns "unknown" rather than invent an answer — the question and context text are never journaled. One unknown is a fair outcome on a genuinely unanswerable question; this share recurring across days means the questions are not answerable from the context passed, the router has no reachable verified cheap model, or the model keeps failing the reply contract — working as recorded, never a hidden failure tally.`,
    '',
    EVIDENCE,
    '',
    `Find why these unlabeled decisions keep ending "unknown": the rows' sessionId/agent attribution and the journal tail itself show which surface recorded them (the 'use' label is the caller's own — 'cli' is \`phm decide\`, 'empty-job-class' is the fleet's unmatched-empty-job classifier, and any other label names its own caller in src/), check whether the unknowns cluster on the no-model rows (the router gateway never produced a reply — a routing or availability gap) or the model-answered rows (the model declined — a question/context quality or model-capability gap), and whether the retried rows show a reply-format problem. If the unknowns were a transient burst the window has since absorbed, genuinely unanswerable questions the contract correctly refused, or pinned ops machinery — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function decisionItem(cell: DecisionCell, fold: DecisionFold, invalidRows: number, truncated: boolean, windowDays: number, repo: string): CloudBacklogItem {
  const share = cell.calls > 0 ? Math.round((cell.unknowns / cell.calls) * 100) : 0;
  const labeled = cell.use !== DECISION_UNLABELED_USE;
  const title = labeled
    ? `Decide '${fieldText(cell.use, 80)}' keeps ending 'unknown' (${cell.unknowns} of ${cell.calls} calls, ${share}%)`
    : `Decide calls keep ending 'unknown' (${cell.unknowns} of ${cell.calls} calls, ${share}%)`;
  return {
    id: `decision-${sha(`use:${cell.use}`)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: labeled
      ? decisionPrompt(cell, fold, invalidRows, truncated, windowDays)
      : unlabeledPrompt(cell, fold, invalidRows, truncated, windowDays),
    area: 'agent-quality',
    priority: 2,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/**
 * Backlog items for decide-option telemetry's recurring "unknown"
 * evidence. Total: a withheld journal read, another repository, or any
 * unexpected failure yields no items rather than throwing into discovery
 * — journal health and corruption are the sibling quality feed's items,
 * not this one's.
 */
export async function decisionBacklogItems(opts: DecisionItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const journalPath = opts.journalPath ?? join(ashlrHome(), 'metrics', 'events.jsonl');
    const journal = opts.journal !== undefined
      ? opts.journal
      : await readLedgerTail(journalPath, TELEMETRY_JOURNAL_MAX_BYTES).catch((): LedgerTailRead => ({ state: 'unreadable' }));
    if (journal.state !== 'read') return [];

    const { events, invalidRows } = parseTelemetryQualityText(journal.text);
    const fold = foldDecisionEvents(events, {
      nowMs: (opts.now ?? new Date()).getTime(),
      windowMs: opts.windowMs,
    });

    const items: CloudBacklogItem[] = [];
    const limit = Math.max(1, Math.min(opts.limit ?? DECISION_BACKLOG_MAX_ITEMS, DECISION_ITEM_HARD_MAX));
    const windowDays = Math.round((opts.windowMs ?? DECISION_WINDOW_MS) / 86_400_000);
    for (const cell of fold.cells.slice(0, limit)) {
      items.push(decisionItem(cell, fold, invalidRows, journal.truncated, windowDays, repo));
    }
    return items;
  } catch {
    return [];
  }
}
