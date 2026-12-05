/**
 * improve.experiment.v1 journal recurring evidence → self-improvement
 * backlog items.
 *
 * experiments.ts (src/core/improve/experiments.ts) is the recursive
 * self-improvement strategy's governed middle for RUNTIME policy
 * surfaces — routing weights, prompt fragments, skill cards and loop
 * parameters (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET
 * -2026-11.md, "Proposed interfaces"): a candidate registers with
 * pinned base/candidate digests, earns exposure only through guarded
 * transitions (proposed → evaluating → shadow → canary → expanded,
 * with contained/closed/failed exits), and reaches live allocation
 * solely through the atomic active-policy pointer a separate
 * activation writer publishes. Every accepted transition appends one
 * row to the digest-chained journal at $ASHLR_HOME/improve/
 * experiments.jsonl (improve.experiment-journal.v1), and the pointer
 * lives beside it as active-policy.json (improve.active-policy.v1).
 *
 * Until now the journal had NO reader outside its own writers and
 * tests: readExperimentJournal/readActivePolicy verify the chain and
 * pointer fail-closed for the writers themselves, but nothing folded
 * what the journal records into work. The harness-* feeds beside this
 * one cover the OLDER self-modification track (learn/harness-* —
 * config-only envelopes A/B-tested on held-out tasks, journaled to
 * the authority ledger); this feed covers the NEW runtime-policy
 * track, whose evidence never reaches that ledger at all. Four
 * recorded conditions of the new track were invisible to
 * `phm improve discover`:
 *
 *  - Terminal adverse transitions. 'failed' rows (fail-eval verdicts
 *    and explicit fails) and 'contained' rows (guardrail breaches,
 *    expired evidence, Stop/Pause containment — the safety exit
 *    firing) recur per experiment kind; 'closed' rows from the live
 *    states canary/expanded are live withdrawals — a deployed
 *    candidate's exposure ended — the most expensive failure mode the
 *    track has, mirroring the harness feed's adoption-rolled-back
 *    cell. Pre-live 'closed' rows are deliberate retirements and stay
 *    neutral, exactly like the harness feed skipping 'adopt' verdicts.
 *
 *  - Stalled non-terminal experiments. The latest journal row per id
 *    still sitting in proposed/evaluating/shadow/canary with no
 *    transition inside EXPERIMENT_STALLED_MS means the pipeline
 *    stalled: an eval bound but never verdicted, a shadow window that
 *    never completed, a canary cohort that never concluded, or a
 *    registration nobody advanced. 'expanded' is the deployed goal
 *    state — a policy staying live is not a stall — and 'contained'
 *    already surfaced through its event cell, so neither counts.
 *
 *  - Live exposure nothing allocates. A latest record sitting in
 *    canary or expanded authorizes allocation.candidatePermille of
 *    eligible work for the candidate policy — and a verified
 *    active-policy pointer publishes the expanded experiment's
 *    candidate digest as the live policy — yet no dispatch, daemon,
 *    routing or fleet path
 *    reads the authorization: authorizedCandidatePermille, the
 *    pointer and the record's exposure fields reach only the
 *    writers' own verification, the read-only status view and this
 *    feed. The strategy's allocator (a stable task-ID assignment of
 *    the declared permille) was never built, so granted exposure is
 *    recorded, never allocated: a canary cohort can never gather
 *    real completedPerArm evidence and an activated policy changes
 *    nothing live.
 *
 *  - Store health. A journal readExperimentJournal cannot verify —
 *    corrupt chain, unreadable, not a file, over the 8 MiB cap — means
 *    the whole experiment track is blind (every guarded write fails
 *    closed on journal-<state>), and an active-policy pointer that
 *    cannot verify while the journal reads intact-or-absent is a live
 *    authorization claim nobody can prove. 'missing' is the honest
 *    empty source — a host that never ran an experiment — and emits
 *    nothing.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal and pointer are read through the module's
 *    own verified readers; nothing is written, no transition is
 *    planned or applied, and no network is touched. A missing
 *    journal yields no items; a degraded read yields the health item
 *    and nothing else — corrupt evidence never becomes guessed cells.
 *  - Rows count only as the writers' contract records them: the
 *    journal reader chain-verifies every row (schema, seq, prev
 *    digests, per-id continuity, record validation) before this feed
 *    sees it, so a tampered or truncated journal reads 'corrupt' and
 *    emits the health item rather than folded rows. Event cells key
 *    on the row's from→to transition and the record's kind — all
 *    inside the writer's closed vocabularies — never on free text.
 *    An id that ever reached canary/expanded and later records
 *    contained→failed is post-live bookkeeping of an already-counted
 *    withdrawal, never a pre-live failure — the fold tracks live ids
 *    across the whole journal, window or not.
 *  - Recurring means recorded across days for the event cells: a
 *    cell emits only at EXPERIMENT_MIN_ROWS adverse rows across
 *    EXPERIMENT_MIN_DAYS distinct UTC days inside the 7-day window —
 *    one failed eval proves nothing (a crashed verifier legitimately
 *    loses one). Stalled, unallocated-exposure and health cells are
 *    current-state evidence like the harness-queue feed's: they emit
 *    on the recorded state itself, no recurrence bar, because a stall,
 *    an authorization nobody consumes or a broken store is already the
 *    adverse condition.
 *  - Fleet machinery only: the journal describes this install's
 *    improve plane and carries no repository column, so items emit
 *    only when the backlog target's repository name is 'phantom' —
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply.
 *  - Dedup is downstream: item ids hash the cell identity — outcome,
 *    kind, experiment id or store condition, never counts,
 *    timestamps or outcome text — so a refresh re-derives the same
 *    ids and a recovered cell simply stops re-adding.
 *  - Journal-recorded text (outcome reasons, metric names) is
 *    untrusted: scrubbed, flattened and capped before it reaches a
 *    prompt, and experiment ids are named only when they satisfy the
 *    writer's own bounded identifier shape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  EXPERIMENT_ID_RE,
  activePolicyPath,
  authorizedCandidatePermille,
  experimentJournalPath,
  readActivePolicy,
  readExperimentJournal,
  type ActivePolicyPointer,
  type ExperimentJournalRead,
  type ExperimentJournalRow,
  type ExperimentKind,
  type ExperimentState,
} from './experiments.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; event cells are bounded by kind × outcome, stalled cells by live experiments. */
export const EXPERIMENT_BACKLOG_MAX_ITEMS = 8;
const EXPERIMENT_ITEM_HARD_MAX = 25;
/** The window every fold anchors on: the fleet's recurring-evidence week. */
export const EXPERIMENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Future-skew ceiling on journal `at` stamps, the sibling feeds'
 * one-minute tolerance for same-host clock drift: a row stamped
 * further ahead than the evaluation time is corrupt or replayed
 * evidence and never reaches a cell.
 */
export const EXPERIMENT_FUTURE_SKEW_MS = 60_000;
/** Adverse transition rows one recurring cell needs inside the window… */
export const EXPERIMENT_MIN_ROWS = 3;
/** …spread across at least this many distinct UTC days. */
export const EXPERIMENT_MIN_DAYS = 2;
/**
 * A non-terminal experiment whose latest journal row is older than
 * this has gone a full evidence week without a transition — the eval
 * never verdicted, the shadow window never completed, the canary
 * cohort never concluded, or nobody advanced the registration. The
 * journal records no per-state deadlines, so the bound is the fold's
 * own window: anything quieter than a week is indistinguishable from
 * an experiment simply waiting its turn.
 */
export const EXPERIMENT_STALLED_MS = 7 * 24 * 60 * 60 * 1000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Journal-recorded text is bounded by the record schema; flatten, scrub and cap anyway. */
const FIELD_MAX = 160;
/** The fleet's own repository label: experiment evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name both vocabularies record: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();

/**
 * The live exposure states: canary and expanded are the only states
 * that may hold candidatePermille > 0 (the record validator enforces
 * it). A transition OUT of one of these into a non-live recorded
 * state ends live candidate exposure — the live-withdrawn cell.
 */
const LIVE_STATES: ReadonlySet<ExperimentState> = new Set(['canary', 'expanded']);
/**
 * The recorded states a live experiment can exit into — contained,
 * closed or failed. canary → expanded stays live (the success
 * progression) and expanded has no forward exit, so membership here
 * is exactly "live exposure ended".
 */
const LIVE_EXITS: ReadonlySet<ExperimentState> = new Set(['contained', 'closed', 'failed']);
/**
 * Non-terminal states that count as stalled when quiet past
 * EXPERIMENT_STALLED_MS. 'expanded' is the deployed goal state — a
 * policy staying live is not a stall — and 'contained' already
 * surfaced through its event cell; 'closed'/'failed' are terminal.
 */
const STALLED_STATES: ReadonlySet<ExperimentState> = new Set(['proposed', 'evaluating', 'shadow', 'canary']);

/** The adverse transition cells this feed emits, disjoint by construction. */
export type ExperimentOutcomeKind = 'live-withdrawn' | 'contained' | 'failed';

export interface ExperimentBacklogItemsOptions {
  /** Backlog target in owner/name form; the journal describes the fleet repo only. */
  repo: string;
  /** Journal override (default: experimentJournalPath() — $ASHLR_HOME/improve/experiments.jsonl). */
  journalPath?: string;
  /** Pointer override (default: activePolicyPath() — $ASHLR_HOME/improve/active-policy.json). */
  pointerPath?: string;
  /** Most items one call emits (default EXPERIMENT_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and stall bound (default: now). */
  now?: Date;
}

const utcDayOf = (atMs: number): string => new Date(atMs).toISOString().slice(0, 10);

/** Journal-recorded text is unbounded; flatten, scrub and cap before use. */
function fieldText(value: string, max = FIELD_MAX): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

/**
 * Pure: classify one journal row's from→to transition into an adverse
 * outcome cell, or null when it is not foldable evidence. The cells
 * are disjoint: a transition out of a live state (canary/expanded)
 * into any non-live recorded state — contained, closed or failed — is
 * 'live-withdrawn' and counts nowhere else; a 'contained' or 'failed'
 * landing from a pre-live state is its own cell; every other row —
 * registrations, eval bindings, verdicts, canary grants, expansions,
 * pre-live closes — is neutral progression and folds nothing.
 */
export function classifyExperimentTransition(
  row: Pick<ExperimentJournalRow, 'from' | 'to'>,
): ExperimentOutcomeKind | null {
  if (row.from !== null && LIVE_STATES.has(row.from) && LIVE_EXITS.has(row.to)) {
    return 'live-withdrawn';
  }
  if (row.to === 'contained') return 'contained';
  if (row.to === 'failed') return 'failed';
  return null;
}

/** One validated adverse transition inside the window. */
export interface ExperimentEventRow {
  atMs: number;
  utcDay: string;
  outcome: ExperimentOutcomeKind;
  kind: ExperimentKind;
  /** The experiment id — counted for distinct ids, named only when identifier-shaped. */
  id: string;
}

/** One (outcome, kind) cell's adverse track inside the window. */
export interface ExperimentEventTrack {
  rows: number;
  days: Set<string>;
  ids: Set<string>;
  firstMs: number;
  lastMs: number;
}

const newTrack = (): ExperimentEventTrack => ({
  rows: 0,
  days: new Set(),
  ids: new Set(),
  firstMs: Number.POSITIVE_INFINITY,
  lastMs: Number.NEGATIVE_INFINITY,
});

function trackRow(track: ExperimentEventTrack, row: ExperimentEventRow): void {
  track.rows += 1;
  track.days.add(row.utcDay);
  if (track.ids.size < 32) track.ids.add(row.id);
  track.firstMs = Math.min(track.firstMs, row.atMs);
  track.lastMs = Math.max(track.lastMs, row.atMs);
}

/** One fold cell: the adverse outcome, the policy-surface kind and the row track. */
export interface ExperimentEventCell {
  outcome: ExperimentOutcomeKind;
  kind: ExperimentKind;
  track: ExperimentEventTrack;
}

/** The fold's output: dedupe key → cell. */
export type ExperimentEventFold = Map<string, ExperimentEventCell>;

const cellKey = (outcome: ExperimentOutcomeKind, kind: ExperimentKind): string => `${outcome} ${kind}`;

/**
 * Pure: classify and window journal rows into (outcome, kind) cells.
 * Rows outside the window — before its start or past the evaluation
 * time plus the sibling feeds' future skew — contribute nothing, and
 * rows whose timestamp does not parse are skipped (the journal
 * validates `at` at write, but a hand-built fixture can still carry
 * one; unknown stays unknown).
 *
 * Post-live bookkeeping never lands in a pre-live cell: an id that
 * ever reached canary or expanded — in or out of the window — and
 * later records contained→failed is a withdrawn live experiment
 * finishing its decline, already counted by the live-withdrawn row
 * that ended its exposure, not a candidate that failed before live
 * exposure. `liveIds` is accumulated over every row in journal order
 * before the window check so an out-of-window expansion still marks
 * the id.
 */
export function foldExperimentRows(
  rows: readonly ExperimentJournalRow[],
  nowMs: number,
  windowMs: number = EXPERIMENT_WINDOW_MS,
): ExperimentEventFold {
  const fold: ExperimentEventFold = new Map();
  const liveIds = new Set<string>();
  const windowStart = nowMs - windowMs;
  const until = nowMs + EXPERIMENT_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (LIVE_STATES.has(row.to)) liveIds.add(row.id);
    const atMs = Date.parse(row.at);
    if (!Number.isFinite(atMs) || atMs < windowStart || atMs > until) continue;
    const outcome = classifyExperimentTransition(row);
    if (outcome === null) continue;
    if (outcome !== 'live-withdrawn' && liveIds.has(row.id)) continue;
    const utcDay = utcDayOf(atMs);
    const key = cellKey(outcome, row.record.kind);
    let cell = fold.get(key);
    if (cell === undefined) {
      cell = { outcome, kind: row.record.kind, track: newTrack() };
      fold.set(key, cell);
    }
    trackRow(cell.track, { atMs, utcDay, outcome, kind: row.record.kind, id: row.id });
  }
  return fold;
}

/** One stalled non-terminal experiment: latest state plus its last activity. */
export interface ExperimentStalled {
  id: string;
  state: ExperimentState;
  kind: ExperimentKind;
  lastMs: number;
  /** Journal-recorded outcome reason on the record, when one exists — quoted scrubbed. */
  reason: string | null;
}

/**
 * Pure: fold the journal's latest row per id into stalled cells —
 * non-terminal, non-expanded states whose last transition is older
 * than EXPERIMENT_STALLED_MS. `expanded` is the deployed goal state
 * and `contained` already surfaced through its event cell, so neither
 * stalls; terminal states never do. The newest row per id wins because
 * the journal appends in seq order — a later transition un-stalls the
 * experiment by construction.
 */
export function foldStalledExperiments(
  rows: readonly ExperimentJournalRow[],
  nowMs: number,
  stalledMs: number = EXPERIMENT_STALLED_MS,
): ExperimentStalled[] {
  const lastById = new Map<string, ExperimentJournalRow>();
  for (const row of rows) lastById.set(row.id, row);
  const out: ExperimentStalled[] = [];
  for (const row of lastById.values()) {
    if (!STALLED_STATES.has(row.to)) continue;
    const atMs = Date.parse(row.at);
    if (!Number.isFinite(atMs) || atMs > nowMs + EXPERIMENT_FUTURE_SKEW_MS) continue;
    if (nowMs - atMs < stalledMs) continue;
    const reason = typeof row.record.outcome.reason === 'string' && row.record.outcome.reason !== ''
      ? fieldText(row.record.outcome.reason)
      : null;
    out.push({ id: row.id, state: row.to, kind: row.record.kind, lastMs: atMs, reason });
  }
  // Oldest stall first — the longest-quiet experiment is the most stalled.
  out.sort((a, b) => a.lastMs - b.lastMs || a.id.localeCompare(b.id));
  return out;
}

/** One experiment whose latest journaled record still holds live candidate exposure. */
export interface ExperimentLiveExposure {
  id: string;
  /** 'canary' or 'expanded' — the only states that may hold candidatePermille > 0. */
  state: 'canary' | 'expanded';
  kind: ExperimentKind;
  /** authorizedCandidatePermille — the live candidate share the record grants. */
  permille: number;
  /** Last journal transition time in ms; NaN when the row's stamp does not parse. */
  lastMs: number;
}

/**
 * Pure: fold the journal's latest row per id into live-exposure cells —
 * records still sitting in canary or expanded, the states whose
 * allocation.candidatePermille authorizes a share of eligible work.
 * These are exactly the experiments the stall fold deliberately skips
 * ('expanded' is the deployed goal state, and a fresh canary has not
 * yet had its week), so without this fold a granted exposure that
 * nothing allocates produces no signal at all: the state machine
 * recorded the share as live, but no dispatch, daemon, routing or
 * fleet path reads authorizedCandidatePermille or the active-policy
 * pointer — the strategy's task-ID allocator was never built, so a
 * canary cohort can never gather real completedPerArm evidence and an
 * activated policy changes nothing. Expanded sorts before canary,
 * then higher permille, then id — deterministic across refreshes.
 */
export function foldLiveExposureExperiments(
  rows: readonly ExperimentJournalRow[],
): ExperimentLiveExposure[] {
  const lastById = new Map<string, ExperimentJournalRow>();
  for (const row of rows) lastById.set(row.id, row);
  const out: ExperimentLiveExposure[] = [];
  for (const row of lastById.values()) {
    if (!LIVE_STATES.has(row.to)) continue;
    out.push({
      id: row.id,
      state: row.to as 'canary' | 'expanded',
      kind: row.record.kind,
      permille: authorizedCandidatePermille(row.record),
      lastMs: Date.parse(row.at),
    });
  }
  out.sort((a, b) =>
    (a.state === b.state ? 0 : a.state === 'expanded' ? -1 : 1) ||
    b.permille - a.permille ||
    a.id.localeCompare(b.id));
  return out;
}

const WINDOW_DAYS = Math.round(EXPERIMENT_WINDOW_MS / 86_400_000);
const STALLED_DAYS = Math.round(EXPERIMENT_STALLED_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const NO_CHANGE = 'If the window has rolled forward, the experiments have since transitioned or closed, the journal has been repaired, or the cause is owner-only (a deliberate pause, Stop/Pause, credentials, billing) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the improve.experiment.v1 journal at $ASHLR_HOME/improve/experiments.jsonl (or ~/.ashlr/improve/experiments.jsonl) — the digest-chained, append-only record of every accepted runtime-policy experiment transition, written by registerExperiment/advanceExperiment (src/core/improve/experiments.ts) and verified whole-chain by readExperimentJournal before this feed sees a row — plus the sibling active-policy.json pointer verified by readActivePolicy. The state machine (proposed → evaluating → shadow → canary → expanded, with contained/closed/failed exits) is the recursive-self-improvement strategy\'s governed middle for routing weights, prompt fragments, skill cards and loop parameters (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md, "Proposed interfaces"). The harness-* backlog feeds cover the older learn/harness-* self-modification track and its authority-ledger rows — this journal never reaches that ledger, so until now no reader folded the runtime-policy track\'s own verdicts, stalls or store health into work.';

const truncationNote = (truncated: boolean): string =>
  truncated ? ' The journal read was capped, so these counts cover only what was retained — treat every tally as a lower bound.' : '';

const meetsBar = (track: ExperimentEventTrack): boolean =>
  track.rows >= EXPERIMENT_MIN_ROWS && track.days.size >= EXPERIMENT_MIN_DAYS;

/** Cells sorted by recorded rows then key — deterministic across refreshes. */
function sortedCells(fold: ExperimentEventFold): ExperimentEventCell[] {
  const outcomeOrder = new Map<ExperimentOutcomeKind, number>([
    ['live-withdrawn', 0],
    ['failed', 1],
    ['contained', 2],
  ]);
  return [...fold.values()]
    .sort((a, b) => b.track.rows - a.track.rows
      || (outcomeOrder.get(a.outcome) ?? 9) - (outcomeOrder.get(b.outcome) ?? 9)
      || a.kind.localeCompare(b.kind));
}

/** What each experiment kind means inside a prompt — the policy surface the candidate tried to move. */
function kindText(kind: ExperimentKind): string {
  switch (kind) {
    case 'routing': return 'routing policy (lane/tier/model weights and priors)';
    case 'prompt': return 'prompt policy (system-prompt fragments and instructions)';
    case 'skill': return 'learned-skill policy (which verified skill cards may inject)';
    case 'loop': return 'loop policy (self-improvement cadence, budgets and thresholds)';
  }
}

interface OutcomeInfo {
  /** What the tally counts, for the prompt's first paragraph. */
  noun: string;
  /** The investigation guidance tail. */
  guidance: string;
}

const OUTCOME_INFO: Record<ExperimentOutcomeKind, OutcomeInfo> = {
  'live-withdrawn': {
    noun: 'runtime-policy experiments whose live candidate exposure ended — a canary or expanded experiment transitioned to contained, closed or failed',
    guidance: 'Each row is a transition out of canary or expanded — the only states that may hold candidatePermille > 0 — into a non-live state: the deployed self-change stopped receiving work. A canary containment is the guardrail working once; recurring withdrawals mean the pipeline keeps shipping candidates live traffic then punishes: check whether the canary cohort floors, the metric bound or the guardrail breach threshold are calibrated to the metric\'s noise, whether expand grants exposure the cohort evidence cannot support, and which experiment kind dominates — a routing withdrawal and a prompt withdrawal fail differently. The active-policy pointer should already refuse a non-expanded experiment, so a withdrawn expanded policy also means checking whether active-policy.json still authorizes a digest the journal no longer backs.',
  },
  'failed': {
    noun: 'runtime-policy experiments that ended \'failed\' before live exposure — fail-eval verdicts and explicit fails from proposed/evaluating/shadow/contained',
    guidance: 'Each row is a terminal \'failed\' transition from a pre-live state: the paired eval never produced an improved/noninferior verdict (fail-eval), or an operator/guard failed the experiment outright. Recurring pre-live failures mean the eval or intake pipeline keeps dying before a candidate earns shadow: check what drives begin-evaluation and record-eval (the pass^k eval report binding — datasetDigest, verifierDigest, reportId must all match or the transition refuses), whether verifier authors keep colliding with candidate authors, and whether one experiment kind dominates the failures — a routing eval that cannot separate candidate from base fails differently from a prompt one.',
  },
  'contained': {
    noun: 'runtime-policy experiments contained before live exposure — guardrail breaches, expired evidence or Stop/Pause freezes from evaluating/shadow',
    guidance: 'Each row is a \'contained\' transition from a pre-live state: the safety exit fired on guardrail breaches, expired evidence or a Stop/Pause hold. Containment is designed — the question is whether it keeps firing on the same kind of evidence: check whether guardrail breach counts are being recorded honestly (open-canary/expand refuse on any nonzero breach), whether evidence is expiring because windows are declared shorter than the fleet can fill them, and whether the hold that froze these was deliberate and ended. Recurring containment of one kind says that policy surface\'s candidates keep failing their own guardrails.',
  },
};

function cellTitle(candidate: ExperimentEventCell): string {
  const { outcome, kind } = candidate;
  const titles: Record<ExperimentOutcomeKind, string> = {
    'live-withdrawn': `Runtime-policy experiments keep losing live exposure on ${kindText(kind)}`,
    'failed': `Runtime-policy experiments keep failing before live exposure on ${kindText(kind)}`,
    'contained': `Runtime-policy experiments keep being contained before live exposure on ${kindText(kind)}`,
  };
  return titles[outcome];
}

const listedIds = (ids: readonly string[]): string => {
  const clean = ids.filter((id) => EXPERIMENT_ID_RE.test(id)).map((id) => fieldText(id, 64));
  const shown = clean.slice(0, 5);
  const rest = ids.length - shown.length;
  return shown.join(', ') + (rest > 0 ? `, and ${rest} more` : '');
};

function cellPrompt(candidate: ExperimentEventCell, truncated: boolean): string {
  const { outcome, kind, track } = candidate;
  const info = OUTCOME_INFO[outcome];
  const span = `${track.rows} adverse transition(s) across ${track.days.size} distinct UTC day(s) (${daySpan(track.firstMs, track.lastMs)}-day span, first ${new Date(track.firstMs).toISOString()}, last ${new Date(track.lastMs).toISOString()})`;
  const ids = track.ids.size > 0 ? ` Experiments recorded: ${listedIds([...track.ids])}.` : '';
  return [
    `Phantom's improve.experiment.v1 runtime-policy track — the guarded pipeline that moves routing, prompt, skill-card and loop policy candidates from registered digests through eval, shadow and canary to live allocation — keeps recording ${info.noun} for ${kindText(kind)}.`,
    '',
    `Inside the ${WINDOW_DAYS}-day window the journal recorded ${span}.${ids}${truncationNote(truncated)}`,
    '',
    EVIDENCE,
    '',
    `The recurring surface is ${kindText(kind)}. ${info.guidance} If the window has rolled forward or the pattern traces to a deliberate, ended intervention — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function itemId(outcome: ExperimentOutcomeKind, kind: ExperimentKind, repo: string): string {
  const hash = createHash('sha256').update(`experiment:${outcome}:${kind}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `improve-exp-${outcome}-${hash}`;
}

function makeCellItem(candidate: ExperimentEventCell, repo: string, truncated: boolean): CloudBacklogItem {
  const priority: 2 | 3 = candidate.outcome === 'live-withdrawn' ? 2 : 3;
  return {
    id: itemId(candidate.outcome, candidate.kind, repo),
    title: cellTitle(candidate).slice(0, MAX_TITLE_CHARS),
    prompt: cellPrompt(candidate, truncated),
    area: 'improve-experiment',
    priority,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function stalledPrompt(stalled: readonly ExperimentStalled[], nowMs: number): string {
  const oldest = stalled[0]!;
  const listed = stalled.slice(0, 5).map((s) => {
    const id = EXPERIMENT_ID_RE.test(s.id) ? fieldText(s.id, 64) : '<unprintable id>';
    const age = `${Math.max(1, Math.round((nowMs - s.lastMs) / 86_400_000))}d`;
    return `${id} (${s.state}, ${kindText(s.kind)}, quiet ${age}${s.reason !== null ? `, recorded reason "${s.reason}"` : ''})`;
  });
  const rest = stalled.length - Math.min(5, stalled.length);
  return [
    `Phantom's improve.experiment.v1 runtime-policy track has ${stalled.length} experiment(s) stalled in a non-terminal state with no journal transition in ${STALLED_DAYS}+ days — work registered into the governed pipeline that never flowed through it.`,
    '',
    `The journal records no per-state deadlines, so the bar is the evidence window itself: a full week without a transition while awaiting evaluation, a shadow window or a canary cohort means the pipeline — not the experiment — is what stalled. Stalled: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}. Oldest quiet since ${new Date(oldest.lastMs).toISOString()}.`,
    '',
    EVIDENCE,
    '',
    `For each stalled experiment check what stage it died at: 'proposed'/'evaluating' means the eval binding or the pass^k report consumption never ran; 'shadow' means the observation window never closed; 'canary' means the cohort never reached its per-arm floor — on an idle fleet that can be honest starvation rather than breakage, so check fleet volume before calling it a defect. If the experiments have since transitioned — the journal moved on — report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

const JOURNAL_UNHEALTHY_STATES = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);

function journalPrompt(state: string, detail: string): string {
  return [
    `Phantom's improve.experiment.v1 experiment journal — the digest-chained record every runtime-policy experiment transition appends to — cannot be read as a verified chain: ${detail}.`,
    '',
    `readExperimentJournal fails closed on this state, so registerExperiment and advanceExperiment refuse every write (journal-${state}), readActivePolicy cannot verify the active-policy pointer against it, and this feed itself folds nothing — the whole runtime-policy experiment track is blind until the file is repaired or removed. A 'corrupt' chain means a row failed schema, digest, prev-link or per-id continuity validation: a hand edit, a truncated append, or a writer bug. 'too-large' means the journal passed its 8 MiB bound.`,
    '',
    EVIDENCE,
    '',
    `Find out why the file cannot be verified: inspect $ASHLR_HOME/improve/experiments.jsonl permissions and tail (it is written append-only at mode 0600), look for a partial last line from an interrupted append, and check whether anything wrote to the file outside registerExperiment/advanceExperiment. If the chain is unrecoverable the safest repair is to move the file aside — experiment history is audit evidence, but a corrupt chain authorizes nothing either way, and the track resumes on a fresh journal. Run the affected suite. ${NO_CHANGE}`,
  ].join('\n');
}

function policyPrompt(detail: string): string {
  return [
    `Phantom's improve.active-policy.v1 pointer — the atomic record that authorizes one expanded runtime-policy experiment's candidate digest for live allocation — exists but cannot be verified: ${detail}.`,
    '',
    `readActivePolicy verifies the pointer against the journal on every read: the named experiment must exist, sit in 'expanded' on an intact chain, and match the pinned record and policy digests. A pointer that fails while the journal itself reads fine is a live authorization claim nobody can prove — either it names an experiment that never expanded, was contained or closed since, or its digest drifted from the journaled record. Consumers of the pointer must treat this as no active policy (fail-closed), so a candidate that should be live is not — or worse, stale exposure bookkeeping lingers.`,
    '',
    EVIDENCE,
    '',
    `Find out which side is wrong: read the pointer's experimentId and compare it against the journal's latest record for that id (phm improve experiment status, or readExperimentJournal directly). If the experiment was contained or closed after activation, the pointer is stale — it should be removed or rewritten through writeActivePolicy's guarded path, never hand-edited. If the journal record's digest moved, the pointer pinned a superseded record. Run the affected suite. ${NO_CHANGE}`,
  ].join('\n');
}

function liveExposurePrompt(
  live: readonly ExperimentLiveExposure[],
  pointer: ActivePolicyPointer | null,
): string {
  const listed = live.slice(0, 8).map((e) => {
    const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
    const permille = `${e.permille}‰ (${(e.permille / 10).toFixed(1)}% of eligible work)`;
    const since = Number.isFinite(e.lastMs)
      ? `, live since ${new Date(e.lastMs).toISOString()}`
      : '';
    return `${id} (${kindText(e.kind)}, ${e.state}, ${permille}${since})`;
  });
  const rest = live.length - Math.min(8, live.length);
  const pointerNote = pointer !== null
    ? ` The verified active-policy pointer names ${EXPERIMENT_ID_RE.test(pointer.experimentId) ? fieldText(pointer.experimentId, 64) : '<unprintable id>'} — activated ${pointer.activatedAt} by ${fieldText(pointer.activatedBy, 64)}, authorizing policyDigest ${pointer.policyDigest.slice(0, 12)}…`
    : '';
  return [
    `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure — canary or expanded records whose allocation.candidatePermille authorizes a share of eligible work for the candidate policy — but no allocation path consumes the authorization.`,
    '',
    `Live exposure: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.${pointerNote}`,
    '',
    EVIDENCE,
    '',
    `The journal and pointer verified — this is granted exposure, not corrupt evidence. The gap is the consumer: authorizedCandidatePermille and readActivePolicy (src/core/improve/experiments.ts) have no reader that assigns work — the deterministic assignment core now exists (src/core/improve/activation.ts: experimentArmForTask, readExperimentAssignment, planExperimentAssignments, surfaced read-only as 'phm improve experiment assign'), but nothing in dispatch, the daemon, routing or fleet calls it, so no queue line or job ever carries the ab=/arm= labels it emits and no cohort is ever actually assigned. The strategy's step 4 — 'assign a stable randomized canary of eligible public tasks by task ID' (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md, "Shadow, canary, expand") — is therefore still unmet end to end: a canary cohort can never gather real completedPerArm evidence (expand refuses 'underpowered-canary' without it) and an expanded, activated policy changes nothing live.`,
    '',
    `Verify the claim still holds before changing anything: search src/ and contrib/ for readers of readExperimentAssignment, planExperimentAssignments, experimentArmForTask, 'improve.experiment-assignment' and the activation module outside src/core/improve/ and src/cli/improve.ts — if a dispatch, queuegen or daemon path now resolves arms and stamps the ab=/arm= labels (or applies the candidate policy digest) for eligible tasks, the authorization is allocated and this item is stale; report no-change and name the consumer. Otherwise the work is the writer the strategy specifies: a dispatch-side path that resolves each eligible task's arm through activation.ts and stamps the returned labels — the per-assignment records the expand event's completedPerArm counts are then measured from by the existing ab/arm outcome fold — or, if the exposure was granted ahead of that machinery, contain or close the experiment through the guarded transitions so authorized work stops pretending to be allocated. ${NO_CHANGE}`,
  ].join('\n');
}

const fixedItemId = (cell: string, repo: string): string => {
  const hash = createHash('sha256').update(`experiment:${cell}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `improve-exp-${cell}-${hash}`;
};

function makeFixedItem(cell: 'journal' | 'policy', title: string, prompt: string, repo: string, priority: 2 | 3): CloudBacklogItem {
  return {
    id: fixedItemId(cell, repo),
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'improve-experiment',
    priority,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the improve.experiment.v1 journal's recurring
 * adverse evidence and store health. Total: any read failure yields
 * the health item or nothing — never a throw into discovery.
 */
export async function experimentBacklogItems(opts: ExperimentBacklogItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const journalPath = opts.journalPath ?? experimentJournalPath();
    const pointerPath = opts.pointerPath ?? activePolicyPath();

    const journal: ExperimentJournalRead = readExperimentJournal(journalPath);
    const items: CloudBacklogItem[] = [];

    // Store health first: a journal that cannot be verified blinds the
    // whole track — emit that one item and nothing else, since no row
    // can be trusted enough to fold.
    if (JOURNAL_UNHEALTHY_STATES.has(journal.state)) {
      const detail = journal.state === 'too-large'
        ? 'the file exceeds the 8 MiB journal bound'
        : journal.state === 'corrupt'
          ? 'a row failed schema, digest-chain or per-id continuity validation'
          : journal.state === 'not-file'
            ? 'the path is not a regular file'
            : 'the file could not be opened or read';
      items.push(makeFixedItem(
        'journal',
        'The improve.experiment.v1 journal cannot be verified — the runtime-policy track is blind',
        journalPrompt(journal.state, detail),
        repo,
        2,
      ));
      return items.slice(0, Math.max(1, Math.min(opts.limit ?? EXPERIMENT_BACKLOG_MAX_ITEMS, EXPERIMENT_ITEM_HARD_MAX)));
    }

    // Active-policy pointer health: only when the journal itself reads
    // (or is absent — an orphaned pointer still cannot verify). A
    // broken journal already emitted its own item above. The pointer
    // item is priority 2 and leads the list so a full event-cell slate
    // can never crowd it out of the cap.
    const pointerItems: CloudBacklogItem[] = [];
    const pointer = readActivePolicy(pointerPath, journalPath);
    if (pointer.state === 'corrupt') {
      const detail = journal.state === 'missing'
        ? 'the journal is absent, so the pointer has no chain to verify against'
        : 'the journal reads intact but the pointer fails verification — it names an experiment that is not expanded, is unknown to the journal, or pins a digest the record no longer matches';
      pointerItems.push(makeFixedItem(
        'policy',
        'The improve.active-policy.v1 pointer cannot be verified — live policy authorization is unproven',
        policyPrompt(detail),
        repo,
        2,
      ));
    }

    // Event cells: recurring adverse transitions inside the window.
    // journal.state is 'read' or 'missing' here — 'missing' yields zero
    // rows and therefore zero cells, the honest empty source. The
    // journal read is whole-file bounded (8 MiB) — 'too-large' already
    // returned above — so no truncation note applies to rows.
    const rows = journal.state === 'read' ? journal.rows : [];
    const fold = foldExperimentRows(rows, nowMs);
    const candidates: ExperimentEventCell[] = [];
    for (const cell of sortedCells(fold)) {
      if (!meetsBar(cell.track)) continue;
      candidates.push(cell);
    }
    for (const cell of candidates) items.push(makeCellItem(cell, repo, false));

    // Live exposure nothing allocates: a latest record in canary or
    // expanded — or a verified pointer on top — authorizes a share of
    // eligible work, yet no consumer assigns it. Current-state
    // evidence like the pointer-health cell: it leads the item list
    // (priority 2) so a full event-cell slate can never crowd it out.
    const liveItems: CloudBacklogItem[] = [];
    const live = foldLiveExposureExperiments(rows);
    if (live.length > 0) {
      liveItems.push({
        id: fixedItemId('unallocated', repo),
        title: `Runtime-policy live exposure is authorized but never allocated (${live.length} experiment(s))`.slice(0, MAX_TITLE_CHARS),
        prompt: liveExposurePrompt(live, pointer.state === 'read' ? pointer.pointer : null),
        area: 'improve-experiment',
        priority: 2,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
    }

    // Stalled non-terminal experiments: current-state evidence, no
    // recurrence bar — a stall is already the adverse condition.
    const stalled = foldStalledExperiments(rows, nowMs);
    if (stalled.length > 0) {
      items.push({
        id: fixedItemId('stalled', repo),
        title: `Runtime-policy experiments keep stalling mid-pipeline (${stalled.length} non-terminal, quiet ${STALLED_DAYS}d+)`.slice(0, MAX_TITLE_CHARS),
        prompt: stalledPrompt(stalled, nowMs),
        area: 'improve-experiment',
        priority: 3,
        ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
      });
    }

    const limit = Math.max(1, Math.min(opts.limit ?? EXPERIMENT_BACKLOG_MAX_ITEMS, EXPERIMENT_ITEM_HARD_MAX));
    return [...pointerItems, ...liveItems, ...items].slice(0, limit);
  } catch {
    return [];
  }
}
