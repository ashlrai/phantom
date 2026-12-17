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
 * track, whose evidence never reaches that ledger at all. Five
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
 *  - Live exposure the ledger cannot prove allocated. A latest
 *    record sitting in canary or expanded authorizes
 *    allocation.candidatePermille of eligible work for the
 *    candidate policy — and a verified active-policy pointer
 *    publishes the expanded experiment's candidate digest as the
 *    live policy. The arm allocator now exists
 *    (src/core/improve/experiment-stamp.ts, the daemon's off-tick
 *    'experiment-stamp' job): it resolves each queued task's arm
 *    through experimentArmForTask and stamps the ab=/arm= dispatch
 *    labels onto router-queue.md lines, which dispatchd copies onto
 *    every jobs.jsonl row it writes. This cell therefore reads the
 *    jobs ledger's retained tail for rows carrying each live
 *    experiment's ab= label and reports which stage is dry:
 *    exposure with no stamped jobs means the stamp→dispatch channel
 *    is starving (the pass not running, an empty queue, dispatch
 *    beating the stamp, or an idle fleet's honest starvation);
 *    exposure whose arms ARE stamped but reach no policy consumer —
 *    nothing resolves the record's policyDigest or the verified
 *    pointer into behavior a job runs, so both arms execute
 *    identical policy and completedPerArm measures task-mix noise —
 *    is the track's remaining gap for kinds with no landed consumer
 *    ('prompt' and 'routing' now reach one:
 *    experiment-policy-apply.ts appends each stamped 'prompt' job's arm
 *    fragment to its dispatch prompt before launch and writes each
 *    stamped 'routing' job's arm lane hint onto its preferred_lane
 *    queue surfaces); and a ledger that cannot be
 *    read leaves the whole question unverifiable. An authorization
 *    whose measurement channel is dry or whose arms cannot differ is
 *    already the adverse condition — no recurrence bar applies.
 *    Once arms are stamped the cell also resolves each live
 *    experiment's candidate policyDigest against the sibling
 *    improve.policy-document.v1 store (policy-documents.jsonl,
 *    read through readPolicyDocumentStore): a digest no stored
 *    document resolves means the exposure authorizes policy content
 *    the canonical store cannot name — the earlier gap — while a
 *    fully 'stored' resolution isolates the consumer as the only
 *    remaining break, and an unreadable store leaves resolution
 *    'unknown' rather than guessed. The same ledger read also checks
 *    arm-label integrity: every row carrying a live experiment's
 *    ab= label must carry arm=candidate or arm=control — the closed
 *    vocabulary experimentArmForTask emits — and a labeled row whose
 *    arm attribute is missing or foreign is cohort evidence the
 *    outcome fold buckets where completedPerArm can never count it,
 *    so the arm-labels cell reports it as its own item. The same
 *    stamped cohort also carries the expand floor's own evidence:
 *    once the jobs ledger proves readable the cell folds the
 *    router-outcome window (readRouterOutcomes — the same read
 *    experiment-observe.ts makes) into per-arm completed-verdict
 *    counts and reports the two conditions discover could never see
 *    without the manual observe verb — a canary cohort whose arms
 *    BOTH reached allocation.minCompletedPerArm (expand's
 *    completedPerArm precondition is recorded) and a live cohort
 *    where exactly one arm shows zero completed verdicts (in-flight
 *    work, a window-edge artifact or a starving partition — verified,
 *    never guessed). The same stamped cohort is also joined
 *    queue-side through queueStampCoverageFor
 *    (src/core/improve/experiment-observe.ts — the evidence
 *    'phm improve experiment observe <id>' reports as
 *    queue_stamps): a stamped router-queue.md line whose dispatched
 *    job shows execution rows but no ab=<id> row in the jobs tail is
 *    unlabeled_dispatched — the label pair never reached the ledger,
 *    so the outcome is invisible to every arm fold while the
 *    live-exposure cell still counts the labeled share as 'flowing'.
 *    The queue-stamps cell reports that partial loss as its own
 *    item — the queue-side integrity check the arm-labels cell is
 *    for rows that kept ab= but drifted arm= off the stamped
 *    vocabulary.
 *
 *  - Apply-pass write failures. The 'prompt'-kind consumer
 *    (experiment-policy-apply.ts) journals each pass to
 *    metrics/improve-experiment-policy-apply.jsonl; a planned arm
 *    overlay whose tmp+rename write under queue/prompts/ throws
 *    records 'write-failed' — the pass still settles ok and every
 *    cell above still reads flowing (the store resolves, jobs are
 *    stamped, the consumer exists) while the overlays never land and
 *    both arms run identical policy. This feed folds the pass
 *    journal's recurring 'write-failed' rows at the same
 *    rows-across-days bar the event cells use — the one
 *    experiment-machinery failure no source-state signal or
 *    current-state cell can name. The pass journal's other signals
 *    stay owned where they already land: thrown or degraded passes
 *    settle non-clean off-tick outcomes tick-health-backlog folds,
 *    and the src-* source states duplicate the cells above.
 *
 *  - Stamp-pass journal health. The sibling pass journal
 *    (metrics/improve-experiment-stamp.jsonl, written by the same
 *    experiment-pass-journal.ts module) is watched by the cadence
 *    feed for staleness, which per its contract defers a
 *    present-but-unreadable journal to "its own pass-backlog's
 *    degraded-source item". Every one of that journal's signal rows
 *    is already owned — pass-error by tick-health, src-journal-* by
 *    the store-health cell below, src-queue-* by the queue-stamps
 *    cell, src-jobs-* by the live-exposure and metrics-producer
 *    cells — so the only thing this feed adds for it is the
 *    degraded-source item itself: an unreadable or non-file stamp
 *    journal now emits one item instead of going dark. A missing
 *    journal stays the clean empty source.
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
 *  - Recurring means recorded across days for the event cells and
 *    the apply-write cell: a cell emits only at EXPERIMENT_MIN_ROWS
 *    adverse rows across EXPERIMENT_MIN_DAYS distinct UTC days
 *    inside the 7-day window — one failed eval or one unlucky
 *    prompt write proves nothing (a crashed verifier or a busy
 *    filesystem legitimately loses one). The apply-write cell adds
 *    the pass feeds' still-current rule on top: the last sighting
 *    must sit inside the last day and no signal-free pass may have
 *    landed after it. Stalled, live-exposure and health cells are
 *    current-state evidence like the harness-queue feed's: they emit
 *    on the recorded state itself, no recurrence bar, because a stall,
 *    an allocation channel the ledger cannot prove or a broken store
 *    is already the adverse condition.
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
import { basename, dirname, isAbsolute, join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { ledgerJobId } from '../fleet/empty-cause.js';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import {
  ROUTER_OUTCOME_LEDGER_RELATIVE,
  parseJsonObjectLine,
  readLedgerTail,
  readRouterOutcomes,
  type LedgerTailState,
  type RouterOutcome,
} from '../router/outcomes.js';
import {
  EXPERIMENT_ID_RE,
  activePolicyPath,
  authorizedCandidatePermille,
  experimentJournalPath,
  experimentKindHasPolicyConsumer,
  experimentKindIsPerJob,
  readActivePolicy,
  readExperimentJournal,
  type ActivePolicyPointer,
  type ExperimentJournalRead,
  type ExperimentJournalRow,
  type ExperimentKind,
  type ExperimentState,
} from './experiments.js';
import {
  readPolicyDocumentStore,
  type PolicyDocumentStoreRead,
} from './policy-documents.js';
import {
  queueStampCoverageFor,
  type ExperimentQueueStampCoverage,
} from './experiment-observe.js';
import {
  EXPERIMENT_PASS_MAX_DETAIL_CHARS,
  EXPERIMENT_PASS_MAX_SIGNAL_CHARS,
  EXPERIMENT_PASS_MAX_SIGNALS,
  experimentPassJournalPath,
} from './experiment-pass-journal.js';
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
  /** Jobs-ledger override (default: <runsDir>/metrics/jobs.jsonl — $ASHLR_RUNS_DIR or ~/.ashlr-runs). */
  jobsPath?: string;
  /**
   * Runs-dir override for the router-outcome fold behind the arm-progress
   * cell (default: derived from jobsPath when it sits under a metrics/
   * directory, else the same $ASHLR_RUNS_DIR / ~/.ashlr-runs resolution
   * jobsPath uses). The outcome fold reads the whole <runsDir>/metrics
   * ledger family, so it cannot follow an arbitrary jobsPath file.
   */
  runsDir?: string;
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
  /** The candidate arm's policyDigest — the sha256 the exposure authorizes a document for. */
  candidatePolicyDigest: string;
  /** Last journal transition time in ms; NaN when the row's stamp does not parse. */
  lastMs: number;
}

/**
 * Pure: fold the journal's latest row per id into live-exposure cells —
 * records still sitting in canary or expanded, the states whose
 * allocation.candidatePermille authorizes a share of eligible work.
 * These are exactly the experiments the stall fold deliberately skips
 * ('expanded' is the deployed goal state, and a fresh canary has not
 * yet had its week), so without this fold a granted exposure produces
 * no signal at all unless its stamped work reaches the jobs ledger —
 * the live-exposure cell below reads that evidence. Expanded sorts
 * before canary, then higher permille, then id — deterministic across
 * refreshes.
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
      candidatePolicyDigest: row.record.candidate.policyDigest,
      lastMs: Date.parse(row.at),
    });
  }
  out.sort((a, b) =>
    (a.state === b.state ? 0 : a.state === 'expanded' ? -1 : 1) ||
    b.permille - a.permille ||
    a.id.localeCompare(b.id));
  return out;
}

// ---------------------------------------------------------------------------
// Live-exposure stamp evidence (jobs-ledger label fold)
// ---------------------------------------------------------------------------

/**
 * Arm-label anomalies on one live experiment's ab=-labeled ledger rows.
 * experiment-stamp (via activation.ts experimentArmForTask) is the only
 * writer that pairs an improve.experiment.v1 id with arm=, and its
 * vocabulary is closed at 'candidate' | 'control' — 'none' carries no
 * labels at all. A labeled row whose arm attribute is absent, empty,
 * non-string or any other value is evidence the outcome fold
 * (experiment-arms.ts) buckets under an 'other' cell that never counts
 * toward completedPerArm: the cohort silently under-measures and the
 * expand floor can drift out of reach without any adverse journal row.
 */
export interface ExperimentArmAnomaly {
  /** Labeled rows carrying no usable arm= attribute (absent, empty or non-string). */
  missing: number;
  /** Labeled rows whose arm= attribute is a string outside {candidate, control}. */
  unexpected: number;
  /** Distinct unexpected arm= values with their row counts, most frequent first, capped. */
  values: { value: string; rows: number }[];
}

/**
 * The jobs-ledger label fold behind the live-exposure cell.
 * dispatchd's metric() copies each router-queue line's `ab=`/`arm=`
 * attributes onto every jobs.jsonl row it writes for the job
 * (contrib/mac/dispatchd.py), so a row whose `ab` field names a live
 * experiment id is recorded proof the experiment's stamped arm
 * reached ledgered work — the same labels
 * src/core/router/experiment-arms.ts folds into completedPerArm. The
 * `ab` read applies that fold's own JOB_TAG bound
 * (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/): a label the outcome fold
 * cannot see is not allocation evidence here either, so an
 * experiment id past the bound reads as unstamped rather than
 * credited for work its own measurement channel would drop.
 */
export interface ExperimentStampLabelEvidence {
  /** experiment id → distinct job ids observed carrying its `ab=` label. */
  jobsByExperiment: Map<string, Set<string>>;
  /** Rows carrying a live `ab=` label whose job id did not resolve. */
  rowsWithoutJobId: number;
  /** Every row carrying a live `ab=` label, job id resolved or not. */
  labeledRows: number;
  /** Live experiment id → arm-label anomalies on its labeled rows; absent means clean. */
  armAnomalies: Map<string, ExperimentArmAnomaly>;
}

/** The outcome fold's JOB_TAG bound — mirrored so this fold sees exactly what experiment-arms tallies. */
const LIVE_AB_TAG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

/** The stamped arm vocabulary activation.ts emits — the only values a live experiment's labels may carry. */
const STAMPED_ARMS: ReadonlySet<string> = new Set(['candidate', 'control']);
/** Distinct unexpected arm= values one experiment's anomaly record keeps, most frequent first. */
const ARM_ANOMALY_VALUE_CAP = 5;

/**
 * Pure: scan one jobs-ledger text for rows carrying a live
 * experiment's `ab=` label. Only `ab` is matched for the allocation
 * proof — the experiment tag is what reached ledgered work; `arm`
 * travels with it on the same line attributes and is checked against
 * the closed stamped vocabulary, since an unlabeled or mislabeled arm
 * is cohort evidence the outcome fold can never attribute. Malformed
 * lines and rows whose `ab` fails the tag shape or names no live
 * experiment contribute nothing — the unexperimented remainder is
 * never guessed.
 */
export function foldExperimentStampLabels(
  text: string,
  liveIds: ReadonlySet<string>,
): ExperimentStampLabelEvidence {
  const jobsByExperiment = new Map<string, Set<string>>();
  const armAnomalies = new Map<string, ExperimentArmAnomaly & { valueCounts: Map<string, number> }>();
  let rowsWithoutJobId = 0;
  let labeledRows = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const row = parseJsonObjectLine(line);
    if (row === null) continue;
    const ab = row['ab'];
    if (typeof ab !== 'string') continue;
    const tag = ab.trim();
    if (!LIVE_AB_TAG.test(tag) || !liveIds.has(tag)) continue;
    labeledRows += 1;
    const arm = row['arm'];
    if (typeof arm !== 'string' || arm.trim() === '') {
      const anomaly = armAnomalies.get(tag) ?? { missing: 0, unexpected: 0, values: [], valueCounts: new Map() };
      anomaly.missing += 1;
      armAnomalies.set(tag, anomaly);
    } else {
      const value = arm.trim();
      if (!STAMPED_ARMS.has(value)) {
        const anomaly = armAnomalies.get(tag) ?? { missing: 0, unexpected: 0, values: [], valueCounts: new Map() };
        anomaly.unexpected += 1;
        const capped = value.slice(0, FIELD_MAX);
        anomaly.valueCounts.set(capped, (anomaly.valueCounts.get(capped) ?? 0) + 1);
        armAnomalies.set(tag, anomaly);
      }
    }
    const jobId = ledgerJobId(row);
    if (jobId === null) { rowsWithoutJobId += 1; continue; }
    const jobs = jobsByExperiment.get(tag) ?? new Set<string>();
    jobs.add(jobId);
    jobsByExperiment.set(tag, jobs);
  }
  const anomalies = new Map<string, ExperimentArmAnomaly>();
  for (const [id, anomaly] of armAnomalies) {
    anomaly.values = [...anomaly.valueCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, ARM_ANOMALY_VALUE_CAP)
      .map(([value, rows]) => ({ value, rows }));
    anomalies.set(id, { missing: anomaly.missing, unexpected: anomaly.unexpected, values: anomaly.values });
  }
  return { jobsByExperiment, rowsWithoutJobId, labeledRows, armAnomalies: anomalies };
}

/** The bounded jobs-tail read behind the live-exposure cell. */
export interface LiveExposureStampRead {
  state: LedgerTailState;
  /** The tail hit its byte bound — stamped-job counts are a lower bound. */
  truncated: boolean;
  /** Present only when state is 'read'. */
  evidence: ExperimentStampLabelEvidence | null;
}

/**
 * Read the jobs ledger's retained tail once and fold the live
 * experiments' `ab=` labels out of it. 'missing' is the honest empty
 * source — a host whose dispatchd never wrote — and any other
 * non-read state leaves the allocation question unverifiable rather
 * than guessed.
 */
async function readLiveExposureStampEvidence(opts: {
  jobsPath?: string;
  liveIds: ReadonlySet<string>;
}): Promise<LiveExposureStampRead> {
  const jobsPath = opts.jobsPath ?? join(defaultRunsDir(), ROUTER_OUTCOME_LEDGER_RELATIVE);
  const read = await readLedgerTail(jobsPath);
  if (read.state !== 'read') return { state: read.state, truncated: false, evidence: null };
  return {
    state: 'read',
    truncated: read.truncated,
    evidence: foldExperimentStampLabels(read.text, opts.liveIds),
  };
}

/**
 * The runs dir an overridden jobs ledger implies for the outcome fold:
 * the jobsPath contract is <runsDir>/metrics/jobs.jsonl, so an
 * absolute override parented by metrics/ locates its own runs dir;
 * anything else — a relative path or a file elsewhere — cannot
 * identify one and falls back to the default resolution the jobs
 * ledger itself uses.
 */
function experimentRunsDirForJobsPath(jobsPath: string | undefined): string {
  if (jobsPath !== undefined && isAbsolute(jobsPath)) {
    const parent = dirname(jobsPath);
    if (basename(parent) === 'metrics') return dirname(parent);
  }
  return defaultRunsDir();
}

// ---------------------------------------------------------------------------
// Live-exposure policy-document resolution (improve.policy-document.v1 store)
// ---------------------------------------------------------------------------

/**
 * One live experiment's candidate policyDigest resolution against the
 * policy-document store. 'stored' means a verified improve.policy-document.v1
 * document under $ASHLR_HOME/improve/policy-documents.jsonl digests to exactly
 * the record's candidate policyDigest — the canonical referent the digest
 * fields name exists. 'missing' means the store was enumerable ('read' or
 * absent-'missing', which is provably empty) and no entry matches.
 * 'unknown' means the store itself could not be enumerated, so resolution
 * is unverifiable — never guessed.
 */
export type LiveExposureDocState = 'stored' | 'missing' | 'unknown';

/** The policy-document evidence behind the live-exposure cell's flowing case. */
export interface LiveExposurePolicyDocs {
  /** The store read state the resolution was folded from. */
  store: PolicyDocumentStoreRead['state'];
  /** Corrupt store lines skipped during the read (0 unless state is 'read'). */
  corrupt: number;
  /** Live experiment id → candidate policyDigest resolution. */
  candidate: ReadonlyMap<string, LiveExposureDocState>;
}

/**
 * Pure: resolve each live experiment's candidate policyDigest against an
 * already-read policy-document store. A 'read' store answers stored/missing
 * per digest; a 'missing' store file is a provably empty store, so every
 * digest resolves 'missing'; any other store state leaves every resolution
 * 'unknown' rather than guessed. Every returned entry re-verified its digest
 * at store parse time, so 'stored' is verified evidence, not a label match.
 */
export function foldLiveExposurePolicyDocs(
  live: readonly ExperimentLiveExposure[],
  store: PolicyDocumentStoreRead,
): LiveExposurePolicyDocs {
  const resolvable = store.state === 'read' || store.state === 'missing';
  const digests = new Set(store.entries.map((e) => e.digest));
  const candidate = new Map<string, LiveExposureDocState>();
  for (const e of live) {
    candidate.set(
      e.id,
      !resolvable ? 'unknown' : digests.has(e.candidatePolicyDigest) ? 'stored' : 'missing',
    );
  }
  return { store: store.state, corrupt: store.corrupt, candidate };
}

const WINDOW_DAYS = Math.round(EXPERIMENT_WINDOW_MS / 86_400_000);
const STALLED_DAYS = Math.round(EXPERIMENT_STALLED_MS / 86_400_000);
const daySpan = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const NO_CHANGE = 'If the window has rolled forward, the experiments have since transitioned or closed, the journal has been repaired, or the cause is owner-only (a deliberate pause, Stop/Pause, credentials, billing) — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the improve.experiment.v1 journal at $ASHLR_HOME/improve/experiments.jsonl (or ~/.ashlr/improve/experiments.jsonl) — the digest-chained, append-only record of every accepted runtime-policy experiment transition, written by registerExperiment/advanceExperiment (src/core/improve/experiments.ts) and verified whole-chain by readExperimentJournal before this feed sees a row — plus the sibling active-policy.json pointer verified by readActivePolicy. The state machine (proposed → evaluating → shadow → canary → expanded, with contained/closed/failed exits) is the recursive-self-improvement strategy\'s governed middle for routing weights, prompt fragments, skill cards and loop parameters (docs/strategy/RECURSIVE-SELF-IMPROVEMENT-AND-OPEN-FLEET-2026-11.md, "Proposed interfaces"). The harness-* backlog feeds cover the older learn/harness-* self-modification track and its authority-ledger rows — this journal never reaches that ledger, so until now no reader folded the runtime-policy track\'s own verdicts, stalls or store health into work. Allocation evidence is the jobs ledger itself: dispatchd copies each stamped router-queue line\'s ab=/arm= attributes onto every metrics/jobs.jsonl row it writes (contrib/mac/dispatchd.py metric()), and this feed\'s live-exposure cell reads that same bounded tail for rows carrying each live experiment\'s ab= label — checking the arm= attribute against the closed candidate|control vocabulary the stamp emits, since a labeled row with a missing or foreign arm is cohort evidence the outcome fold can never attribute to either arm. When arms are stamped the cell also reads the sibling improve.policy-document.v1 store at $ASHLR_HOME/improve/policy-documents.jsonl through readPolicyDocumentStore — the canonical referent the records\' policyDigest fields name — and reports which live experiments\' candidate digests resolve \'stored\', \'missing\' or \'unknown\'.';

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

interface LiveExposureAssessment {
  priority: 2 | 3;
  title: string;
  prompt: string;
}

/**
 * The live-exposure cell, assessed against the jobs ledger's retained
 * tail and the policy-document store's arm-digest resolution. The arm
 * allocator exists (experiment-stamp.ts, daemon-wired), so the question
 * is no longer whether exposure is allocated in principle but whether
 * stamped work reaches recorded jobs — and, once it does, whether the
 * policy the arms differ on even exists as a stored document and then
 * reaches job behavior. Three honest cases: 'starving' (the ledger
 * reads but some live experiment shows zero stamped jobs), 'flowing'
 * (every live experiment has stamped jobs — measurement works; the
 * remaining gap is a missing policy document upstream, a missing
 * application consumer downstream for kinds without one, or an
 * unreadable store that leaves resolution 'unknown') and
 * 'unverifiable' (the ledger itself could not be read). Null means the
 * flowing case found no gap: stamped + stored + every live kind has a
 * landed consumer.
 */
function liveExposureAssessment(
  live: readonly ExperimentLiveExposure[],
  pointer: ActivePolicyPointer | null,
  stamp: LiveExposureStampRead,
  docs: LiveExposurePolicyDocs,
): LiveExposureAssessment | null {
  const stampedCount = (e: ExperimentLiveExposure): number =>
    stamp.evidence?.jobsByExperiment.get(e.id)?.size ?? 0;
  const listed = live.slice(0, 8).map((e) => {
    const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
    const permille = `${e.permille}‰ (${(e.permille / 10).toFixed(1)}% of eligible work)`;
    const since = Number.isFinite(e.lastMs)
      ? `, live since ${new Date(e.lastMs).toISOString()}`
      : '';
    const stamped = stamp.state === 'read'
      ? `, ${stampedCount(e)} stamped job(s) in the retained window`
      : '';
    return `${id} (${kindText(e.kind)}, ${e.state}, ${permille}${since}${stamped})`;
  });
  const rest = live.length - Math.min(8, live.length);
  const pointerNote = pointer !== null
    ? ` The verified active-policy pointer names ${EXPERIMENT_ID_RE.test(pointer.experimentId) ? fieldText(pointer.experimentId, 64) : '<unprintable id>'} — activated ${pointer.activatedAt} by ${fieldText(pointer.activatedBy, 64)}, authorizing policyDigest ${pointer.policyDigest.slice(0, 12)}…`
    : '';
  const exposureLine = `Live exposure: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.${pointerNote}`;

  if (stamp.state !== 'read') {
    const detail = stamp.state === 'missing'
      ? 'is absent — no jobs.jsonl exists under the resolved runs directory, so no dispatched work has ever been recorded on this host'
      : `returned '${stamp.state}'`;
    return {
      priority: 2,
      title: `Runtime-policy live exposure cannot be verified against the jobs ledger (${live.length} experiment(s))`,
      prompt: [
        `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure — canary or expanded records whose allocation.candidatePermille authorizes a share of eligible work for the candidate policy — but the jobs ledger the allocation evidence lives in could not be read.`,
        '',
        exposureLine,
        '',
        EVIDENCE,
        '',
        `The journal and pointer verified — this is granted exposure, not corrupt evidence. The arm allocator exists (src/core/improve/experiment-stamp.ts, the daemon's off-tick 'experiment-stamp' job): it resolves each queued task's arm through experimentArmForTask and stamps ab=/arm= labels onto READY/CLAIMED router-queue.md lines, which dispatchd's metric() copies onto every jobs.jsonl row it writes — but this feed's bounded tail read of that ledger ${detail}, so whether stamped work is reaching recorded jobs is unverifiable from this evidence. A missing ledger on a host that has dispatched means the runs directory resolved wrong ($ASHLR_RUNS_DIR vs ~/.ashlr-runs); on a host that never dispatched it means the exposure is authorized but unexercised — honest starvation, not breakage. Check the daemon's experiment-stamp off-tick job in the tick phases and the ledger file's own state before changing anything; if the ledger reads on the next refresh this cell resolves to the starving or flowing case on its own. ${NO_CHANGE}`,
      ].join('\n'),
    };
  }

  const evidence = stamp.evidence!;
  const unstamped = live.filter((e) => stampedCount(e) === 0);
  const stampNote = `Stamped-job evidence from the retained jobs.jsonl tail${stamp.truncated ? ' (bounded — older labels may have aged out, so counts are a lower bound)' : ''}${evidence.rowsWithoutJobId > 0 ? `; ${evidence.rowsWithoutJobId} labeled row(s) carried no resolvable job id` : ''}.`;

  if (unstamped.length === 0) {
    // Policy-document resolution: which live experiments' candidate
    // policyDigests name a stored improve.policy-document.v1 document.
    // A 'missing' store file is a provably empty store; an unreadable
    // one leaves every resolution 'unknown'.
    let storedCount = 0;
    let missingCount = 0;
    const missingDocs: ExperimentLiveExposure[] = [];
    for (const e of live) {
      const s = docs.candidate.get(e.id) ?? 'unknown';
      if (s === 'stored') storedCount += 1;
      else if (s === 'missing') { missingCount += 1; missingDocs.push(e); }
    }
    const docNote = docs.store === 'read'
      ? `Policy-document evidence: the store read${docs.corrupt > 0 ? ` with ${docs.corrupt} corrupt line(s) skipped` : ''}; ${storedCount} live candidate policyDigest(s) resolve 'stored', ${missingCount} 'missing'.`
      : docs.store === 'missing'
        ? `Policy-document evidence: the store file is absent — no improve.policy-document.v1 document has ever been published on this host, so all ${live.length} live candidate policyDigest(s) resolve 'missing'.`
        : `Policy-document evidence: the store returned '${docs.store}' — whether the arm policyDigests resolve is unknown; a consumer resolving through it fails closed identically.`;

    // Per-kind application coverage: 'prompt' and 'routing' reach
    // experiment-policy-apply.ts (the daemon's off-tick
    // 'experiment-policy-apply' job resolves each stamped job's arm
    // digest through this store and applies it before launch — the
    // 'prompt' fragment to the job's dispatch prompt file, the
    // 'routing' lane hint to the job's preferred_lane queue surfaces).
    // A store state that cannot prove resolution leaves every digest
    // 'unknown' — the consumer fails closed exactly like an absent
    // document.
    const unapplied = live.filter((e) => !experimentKindHasPolicyConsumer(e.kind));
    const unappliedKinds = [...new Set(unapplied.map((e) => e.kind))].sort().join('/');
    const applyName = `src/core/improve/experiment-policy-apply.ts (the daemon's off-tick 'experiment-policy-apply' job)`;
    const applyLanded = `${applyName} resolves each stamped job's arm digest through this store and applies the document before launch — 'prompt' arms get the document's fragment appended to the job's dispatch prompt file (queue/prompts/<job>.md), 'routing' arms get the document's lane hint written onto the job's preferred_lane surfaces (the router-queue.md envelope attrs and the ready.tsv spec cell)`;

    // Missing candidate documents are the earlier gap: exposure is
    // authorized for policy content the canonical store cannot name,
    // so even a perfect consumer has nothing to apply.
    if (missingCount > 0) {
      return {
        priority: 3,
        title: `Runtime-policy live exposure authorizes candidate policies with no stored document (${missingCount} of ${live.length})`,
        prompt: [
          `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure and the retained jobs ledger shows stamped ab=/arm= work for every one — arm assignment and per-arm outcome measurement are flowing — but ${missingCount} of them authorize a candidate policyDigest that no improve.policy-document.v1 document resolves.`,
          '',
          `${exposureLine} ${stampNote} ${docNote}`,
          '',
          EVIDENCE,
          '',
          `The gap is upstream of the application consumer for the missing-digest experiments. A policyDigest is the sha256 of the canonical improve.policy-document.v1 document the record pins (src/core/improve/policy-documents.ts): 'phm improve experiment policy resolve <id>' reports each arm's resolution and 'policy put <doc.json>' publishes content under its digest. Missing candidate digests: ${listedIds(missingDocs.map((e) => e.id))}.${storedCount > 0 ? ` The other ${storedCount} experiment(s) resolve 'stored'.` : ''} For each missing digest either recover the canonical document the registration pinned and publish it — the digest resolves only if the content hashes identically — or, if the candidate policy is unrecoverable, the exposure is permanently vacuous: contain or close the experiment through the guarded transitions so authorized work stops measuring nothing.`,
          '',
          unapplied.length === 0
            ? `For the stored-digest experiments the application consumer is already landed — ${applyLanded} — so publishing the missing documents is the only remaining step for those arms to genuinely differ (coverage is best-effort and honestly reported by the pass's own plan/result).`
            : `Even for stored digests the application gap stands for ${unappliedKinds} kind(s): nothing in dispatch turns a resolved document into job behavior for those kinds — readActivePolicy and the digest fields reach only the journal writers' own verification, the read-only 'phm improve experiment status' view and this feed; the router weights pipeline tallies ab/arm labels as evidence (src/core/router/weight-proposals.ts, src/core/router/experiment-arms.ts) but never blends a candidate policy per arm — 'prompt'/'routing'-kind application is the exception: ${applyLanded} — so ${unappliedKinds} arms still run identical policy and completedPerArm measures task-mix noise rather than a policy effect; an expanded experiment's observedDelta can never be a real delta for those kinds, and expand's evidence bar is met by coincidence, not measurement.`,
          '',
          `Verify the claim still holds before changing anything: search src/ and contrib/ for readers of readActivePolicy, active-policy.json, candidatePolicyDigest, policy-documents.jsonl or the ab=/arm= dispatch labels outside src/core/improve/, src/core/router/experiment-arms.ts, src/core/router/weight-proposals.ts and src/cli/improve.ts — ${unapplied.length === 0 ? `${applyName} already applies 'prompt' and 'routing' arms; a NEW consumer for another kind` : 'a dispatch, routing, skill-card or loop-parameter path'} that now applies a resolved arm policyDigest to job behavior means the policy is live and this item is stale; documents published since (phm improve experiment policy list) that now resolve the missing digests mean the store half is done — report no-change and name which half remains. Otherwise the work is publishing the missing policy documents${unapplied.length > 0 ? ' and/or the per-kind application consumer' : ''} the strategy's "active policy" pointer awaits — or, if the exposure was granted ahead of it and vacuous measurement is not worth its queue share, contain or close the experiments through the guarded transitions. ${NO_CHANGE}`,
        ].join('\n'),
      };
    }

    // Fully flowing with nothing left to fix: every live experiment is
    // stamped, every candidate digest resolves 'stored' and every live
    // kind has a landed consumer — the cell has no gap to file. ('missing'
    // store states already returned above through missingCount > 0.)
    if (unapplied.length === 0 && docs.store === 'read') return null;

    if (unapplied.length === 0) {
      // The consumer is landed but the store did not read: every digest
      // resolves 'unknown' and the apply pass fails closed — both arms
      // still run identical policy until the store reads again.
      return {
        priority: 3,
        title: `Runtime-policy live exposure cannot resolve arm policies — the policy-document store did not read (${live.length} experiment(s))`,
        prompt: [
          `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure and the retained jobs ledger shows stamped ab=/arm= work for every one — but the improve.policy-document.v1 store returned '${docs.store}', so every arm policyDigest resolves 'unknown' and the application consumer fails closed: both arms still run identical policy and completedPerArm measures task-mix noise.`,
          '',
          `${exposureLine} ${stampNote} ${docNote}`,
          '',
          EVIDENCE,
          '',
          `The consumer is landed — ${applyLanded} — so a store that does not read leaves resolution 'unknown' and nothing applies (never a guessed policy). The store is $ASHLR_HOME/improve/policy-documents.jsonl beside the journal: 'missing' is a provably empty store (the missing-document item covers that case); '${docs.store}' means the file exists but could not be read as a bounded regular file — check its state and permissions. This is usually transient: the next pass re-reads.`,
          '',
          `Verify the claim still holds before changing anything: re-run 'phm improve experiment policy list' (or readPolicyDocumentStore directly) — a store that now reads resolves this item on its own; report no-change and name the evidence. If the store persistently fails to read, the work is the store file's own health, not a new consumer. ${NO_CHANGE}`,
        ].join('\n'),
      };
    }

    return {
      priority: 3,
      title: `Runtime-policy ${unappliedKinds} experiment arms are stamped but no consumer applies the candidate policy (${unapplied.length} of ${live.length})`,
      prompt: [
        `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure and the retained jobs ledger shows stamped ab=/arm= work for every one — arm assignment and per-arm outcome measurement are flowing — but for the ${unappliedKinds} kind(s) (${listedIds(unapplied.map((e) => e.id))}) no consumer applies the candidate policy the arms are meant to differ on.`,
        '',
        `${exposureLine} ${stampNote} ${docNote}`,
        '',
        EVIDENCE,
        '',
        `The remaining gap is application, scoped to ${unappliedKinds} kind(s)${docs.store === 'read' ? ' — every live candidate policyDigest resolves to a stored improve.policy-document.v1 document, so the referent the digests name exists' : ''}. 'prompt' and 'routing' are already consumed — ${applyLanded}; for ${unappliedKinds} the stamp only labels and the record's candidate/base policyDigest plus the verified active-policy pointer still reach no behavior a job runs — readActivePolicy and the digest fields reach only the journal writers' own verification, the read-only 'phm improve experiment status' view and this feed; dispatchPromptVariant routes prompt arms through its own promotions registry (src/core/eval/prompt-dispatch.ts), the router weights pipeline tallies ab/arm labels as evidence (src/core/router/weight-proposals.ts, src/core/router/experiment-arms.ts) but never blends a candidate policy per arm — so ${unappliedKinds} arms still run identical policy and completedPerArm measures task-mix noise rather than a policy effect — an expanded experiment's observedDelta can never be a real delta for those kinds, and expand's evidence bar is met by coincidence, not measurement.`,
        '',
        `Verify the claim still holds before changing anything: search src/ and contrib/ for readers of readActivePolicy, active-policy.json, candidatePolicyDigest, policy-documents.jsonl or the ab=/arm= dispatch labels outside src/core/improve/, src/core/router/experiment-arms.ts, src/core/router/weight-proposals.ts and src/cli/improve.ts — ${applyName} already covers 'prompt' and 'routing'; a NEW consumer applying a resolved arm policyDigest to job behavior for ${unappliedKinds} means the policy is live and this item is stale; report no-change and name the consumer. Otherwise the work is the ${unappliedKinds} application consumer the strategy's "active policy" pointer awaits — or, if the exposure was granted ahead of it and vacuous measurement is not worth its queue share, contain or close the experiments through the guarded transitions so authorized work stops pretending to differ. ${NO_CHANGE}`,
      ].join('\n'),
    };
  }

  const unstampedIds = unstamped.map((e) => e.id);
  return {
    priority: 2,
    title: `Runtime-policy live exposure has experiments with no stamped jobs in the ledger (${unstamped.length} of ${live.length})`,
    prompt: [
      `Phantom's improve.experiment.v1 runtime-policy track holds ${live.length} experiment(s) in live exposure — canary or expanded records whose allocation.candidatePermille authorizes a share of eligible work for the candidate policy — but the retained jobs ledger shows no ab= labeled work for ${unstamped.length} of them: ${listedIds(unstampedIds)}.`,
      '',
      `${exposureLine} ${stampNote}`,
      '',
      EVIDENCE,
      '',
      `The allocator exists — this is a starving channel, not a missing one. src/core/improve/experiment-stamp.ts's syncExperimentStamps (the daemon's off-tick 'experiment-stamp' job, src/core/daemon/loop.ts) resolves each queued task's arm through experimentArmForTask and stamps ab=/arm= labels onto READY/CLAIMED router-queue.md lines under ready.lock; dispatchd's metric() copies the labels onto every jobs.jsonl row it writes for the job, and src/core/router/experiment-arms.ts folds them into the completedPerArm evidence expand requires. Zero stamped jobs means the channel is dry somewhere: the off-tick pass not running or erroring (check the daemon's tick phases and log for 'experiment-stamp'), the queue holding no READY/CLAIMED lines for it to stamp, dispatch claiming lines before the pass labels them, or — on an idle fleet — honest starvation with nothing eligible to stamp, the same caveat the stalled cell carries.`,
      '',
      `Verify which stage is dry before changing anything: check whether the daemon's experiment-stamp job ran and what its plan counts were, whether router-queue.md carries unlabeled READY/CLAIMED lines the pass should have stamped, and whether jobs.jsonl rows for those jobs carry ab=/arm= at all. If stamped work IS flowing for every live experiment — the window simply rolled or the fleet was idle — report no-change and name the evidence. ${NO_CHANGE}`,
    ].join('\n'),
  };
}

interface ArmLabelAnomalyAssessment {
  priority: 2 | 3;
  title: string;
  prompt: string;
}

/**
 * The arm-label integrity cell, assessed from the same bounded
 * jobs-ledger tail read the live-exposure cell makes. Every row
 * carrying a live experiment's `ab=` label must also carry
 * `arm=candidate` or `arm=control` — the closed vocabulary
 * activation.ts's experimentArmForTask emits and the only writer
 * (experiment-stamp) that pairs an improve.experiment.v1 id with arm=
 * on a queue line. A labeled row whose arm attribute is missing,
 * empty, non-string or any other value is cohort evidence
 * experiment-arms.ts buckets under an 'other' cell that never counts
 * toward completedPerArm: the per-arm floors the expand transition
 * enforces drift out of reach — or worse, silently measure a cohort
 * nobody can attribute — with no adverse journal row to show for it.
 * Any anomaly emits: there is no legitimate writer of a third arm
 * value, so recurrence is not required — same current-state bar the
 * pointer-health and live-exposure cells carry. Returns null when the
 * ledger did not read (unknown stays unknown — the live-exposure
 * cell's own unverifiable branch already reports that) or every
 * labeled row's arm checks out.
 */
function armLabelAnomalyAssessment(
  live: readonly ExperimentLiveExposure[],
  stamp: LiveExposureStampRead,
): ArmLabelAnomalyAssessment | null {
  if (stamp.state !== 'read' || stamp.evidence === null) return null;
  const anomalies: { exposure: ExperimentLiveExposure; anomaly: ExperimentArmAnomaly }[] = [];
  for (const e of live) {
    const anomaly = stamp.evidence.armAnomalies.get(e.id);
    if (anomaly !== undefined && anomaly.missing + anomaly.unexpected > 0) {
      anomalies.push({ exposure: e, anomaly });
    }
  }
  if (anomalies.length === 0) return null;
  const totalAnomalies = anomalies.reduce((n, a) => n + a.anomaly.missing + a.anomaly.unexpected, 0);
  const listed = anomalies.slice(0, 8).map(({ exposure: e, anomaly }) => {
    const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
    const parts: string[] = [];
    if (anomaly.missing > 0) parts.push(`${anomaly.missing} with no arm=`);
    if (anomaly.unexpected > 0) {
      const values = anomaly.values
        .map((v) => `'${fieldText(v.value, 64)}'×${v.rows}`)
        .join(', ');
      parts.push(`${anomaly.unexpected} carrying ${values}`);
    }
    return `${id} (${kindText(e.kind)}, ${e.state}; ${parts.join(', ')})`;
  });
  const rest = anomalies.length - Math.min(8, anomalies.length);
  return {
    priority: 3,
    title: `Runtime-policy experiment arm labels are not the stamped vocabulary on the jobs ledger (${anomalies.length} experiment(s), ${totalAnomalies} row(s))`,
    prompt: [
      `Phantom's improve.experiment.v1 runtime-policy track has ${totalAnomalies} jobs-ledger row(s) carrying a live experiment's ab= label whose arm= attribute is missing or outside the stamped vocabulary — ${anomalies.length} experiment(s) affected: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
      '',
      `The label pair is written in exactly one place: the daemon's off-tick 'experiment-stamp' job (src/core/improve/experiment-stamp.ts syncExperimentStamps → src/core/improve/activation.ts experimentArmForTask) stamps ab=<experimentId> arm=<candidate|control> onto READY/CLAIMED router-queue.md lines, and dispatchd's metric() copies the pair verbatim onto every metrics/jobs.jsonl row it writes for the job (contrib/mac/dispatchd.py). 'none' arms carry no labels at all, so candidate and control are the only values this channel can legitimately record — there is no third arm and no legitimate writer of one.`,
      '',
      `Why it matters: src/core/router/experiment-arms.ts folds jobs rows into per-(ab, arm) tallies and observeExperiment's completedPerArm counts only the candidate and control cells — a labeled row with a missing or foreign arm lands in the 'other' bucket that never counts toward either arm's floor. Enough mislabeled rows and the canary cohort can never reach allocation.minCompletedPerArm honestly: the experiment stalls toward containment on measurement noise, or an operator reads expand evidence that was never attributable. This feed's own allocation check still counts the rows (the ab= tag alone proves stamped work reached the ledger), so the live-exposure cell can report 'flowing' while the arm evidence underneath it is corrupt — this cell is the integrity check that verdict lacks.`,
      '',
      `Find where the labels drifted before changing anything: grep the live router-queue.md lines and queue history for the affected experiment ids — a line carrying ab=<id> with a missing, duplicated or foreign arm= attribute (a hand edit, a partial stamp write, a second producer writing arm= into the same attrs envelope, or dispatchd's attr regex splitting on an unexpected character) is the source; jobs.jsonl is append-only evidence and is never repaired, so the fix belongs on the queue-line side or in the stamping writer. If every affected row traces to a since-fixed one-off and the retained window has rolled past it, this cell clears on its own — report no-change only when the newest retained rows all carry the stamped vocabulary. ${NO_CHANGE}`,
    ].join('\n'),
  };
}

interface QueueStampAssessment {
  priority: 3;
  title: string;
  prompt: string;
}

/**
 * The queue-stamp coverage cell, assessed from the same stamped cohort
 * joined queue-side — the evidence experiment-observe.ts computes as
 * evidence.queue_stamps for one experiment, folded here for every
 * measurable live experiment in one pass. A stamped router-queue.md
 * line names a job the stamp writer labeled ab=<id>; when that job's
 * retained jobs-ledger rows show dispatch committed (claim, launch,
 * finish, outcome — the same executed-event vocabulary the stamp
 * writer and observe read apply) yet NO row carries ab=<id>, the
 * label pair never reached the ledger: dispatchd's metric() attr copy
 * predates the attribute, the attrs envelope was stripped between
 * queue parse and metric write, or the queue line was hand-edited.
 * Those outcomes are invisible to foldExperimentArms and
 * observeExperiment's completedPerArm — the measured cohort
 * undercounts, and if the loss correlates with arm or outcome the
 * observedDelta expand reads is biased. The live-exposure cell cannot
 * see this: it counts labeled jobs only, so partial loss still reads
 * 'flowing'. Returns null when the queue or jobs tail did not read
 * (unknown stays unknown — never a guessed zero) or every dispatched
 * stamped job kept its label.
 */
async function queueStampCoverageAssessment(
  measurable: readonly ExperimentLiveExposure[],
  runsDir: string,
): Promise<QueueStampAssessment | null> {
  const coverage = await queueStampCoverageFor({
    experimentIds: new Set(measurable.map((e) => e.id)),
    runsDir,
  }).catch(() => null);
  if (coverage === null) return null;
  const lossy: { exposure: ExperimentLiveExposure; c: ExperimentQueueStampCoverage }[] = [];
  for (const e of measurable) {
    const c = coverage.get(e.id);
    if (c === undefined || c.queue_state !== 'read') continue;
    if (c.unlabeled_dispatched !== null && c.unlabeled_dispatched > 0) {
      lossy.push({ exposure: e, c });
    }
  }
  if (lossy.length === 0) return null;
  const totalLost = lossy.reduce((n, l) => n + l.c.unlabeled_dispatched!, 0);
  const listed = lossy.slice(0, 8).map(({ exposure: e, c }) => {
    const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
    return `${id} (${kindText(e.kind)}, ${e.state}; ${c.unlabeled_dispatched} of ${c.dispatched_jobs} dispatched stamped job(s) carry no ab= row — ${c.stamped_jobs} stamped, ${c.labeled_jobs} labeled)`;
  });
  const rest = lossy.length - Math.min(8, lossy.length);
  return {
    priority: 3,
    title: `Runtime-policy stamped work lost its ab= labels before the jobs ledger (${lossy.length} experiment(s), ${totalLost} job(s))`,
    prompt: [
      `Phantom's improve.experiment.v1 runtime-policy track shows stamped queue work whose arm labels never reached the jobs ledger: ${totalLost} dispatched job(s) across ${lossy.length} live experiment(s) carry no ab=<id> row — ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
      '',
      `The label pair is written in exactly one place: the daemon's off-tick 'experiment-stamp' job (src/core/improve/experiment-stamp.ts syncExperimentStamps → src/core/improve/activation.ts experimentArmForTask) stamps ab=<experimentId> arm=<candidate|control> onto READY/CLAIMED router-queue.md lines, and dispatchd's metric() copies the pair verbatim onto every metrics/jobs.jsonl row it writes for the job (contrib/mac/dispatchd.py). queueStampCoverageFor (src/core/improve/experiment-observe.ts — the same join 'phm improve experiment observe <id>' reports as evidence.queue_stamps) reads router-queue.md for lines still carrying ab=<id> and joins each stamped job id against the retained jobs tail: a stamped job with an execution-or-terminal row but no row carrying ab=<id> is unlabeled_dispatched — dispatch committed the job yet the label never landed.`,
      '',
      `Why it matters: those outcomes are invisible to src/core/router/experiment-arms.ts's per-(ab, arm) tallies and observeExperiment's completedPerArm — the measured cohort undercounts, and if the loss correlates with arm or outcome the observedDelta the expand transition reads is biased rather than merely smaller. The live-exposure cell cannot see this: it counts labeled jobs only, so partial loss still reports 'flowing' — this cell is the queue-side integrity check that verdict lacks, the same class the arm-labels cell covers for rows that DID keep ab= but drifted arm= off the stamped vocabulary.`,
      '',
      `Coverage is a snapshot lower bound: router-queue.md holds only lines still present, so stamped work whose queue line was consumed after dispatch ages out of this join — unlabeled_dispatched undercounts rather than invents, and a truncated jobs tail makes every count a lower bound too. Verify before changing anything: 'phm improve experiment observe <id>' prints the same queue_stamps block per experiment; check whether the affected jobs' queue lines still carry ab=/arm= (a hand edit or a partial stamp write), whether dispatchd's metric() attr copy ran for those jobs (a dispatcher predating the attribute copy writes unlabeled rows by design), and whether the losses cluster on one arm — an arm-correlated loss biases the delta, a uniform loss only shrinks n. jobs.jsonl is append-only evidence and is never repaired, so the fix belongs on the queue-line or dispatch side. ${NO_CHANGE}`,
    ].join('\n'),
  };
}

interface NoJobSurfaceAssessment {
  priority: 3;
  title: string;
  prompt: string;
}

/**
 * Live exposure on a kind with no per-job dispatch surface. experiment-stamp
 * allocates ab=/arm= labels only for EXPERIMENT_PER_JOB_KINDS (routing,
 * prompt — src/core/improve/experiments.ts): a skill or loop policy is not a
 * property of one dispatched job, so stamping would mark both arms with
 * identical behavior and fold task-mix noise into the per-arm tallies expand
 * reads. Those experiments stay journaled in canary/expanded — their
 * candidatePermille is authorized — but the job-outcome channel can never
 * measure them, so this cell names the designed boundary rather than let a
 * zero labeled cohort read as the starving channel the live-exposure cell
 * reports for per-job kinds. Returns null when every live experiment's kind
 * has a per-job surface.
 */
function noJobSurfaceAssessment(
  noSurface: readonly ExperimentLiveExposure[],
): NoJobSurfaceAssessment | null {
  if (noSurface.length === 0) return null;
  const listed = noSurface.slice(0, 8).map((e) => {
    const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
    const permille = `${e.permille}‰ (${(e.permille / 10).toFixed(1)}% of eligible work)`;
    const since = Number.isFinite(e.lastMs)
      ? `, live since ${new Date(e.lastMs).toISOString()}`
      : '';
    return `${id} (${kindText(e.kind)}, ${e.state}, ${permille}${since})`;
  });
  const rest = noSurface.length - Math.min(8, noSurface.length);
  const kinds = [...new Set(noSurface.map((e) => e.kind))].sort();
  return {
    priority: 3,
    title: `Runtime-policy live exposure includes kind(s) with no per-job dispatch surface (${noSurface.length} experiment(s))`,
    prompt: [
      `Phantom's improve.experiment.v1 runtime-policy track holds ${noSurface.length} experiment(s) in live exposure — canary or expanded records whose allocation.candidatePermille authorizes a share of eligible work — on kind(s) the job-label channel cannot measure: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
      '',
      `Kind(s): ${kinds.join(', ')}. src/core/improve/experiment-stamp.ts stamps ab=/arm= labels only for EXPERIMENT_PER_JOB_KINDS (src/core/improve/experiments.ts): a skill or loop policy is not a property of one dispatched job, so both arms would run identical behavior and the jobs-ledger outcome fold (src/core/router/experiment-arms.ts, src/core/improve/experiment-observe.ts) would fold pure task-mix noise into completedPerArm/observedDelta — evidence the expand transition could act on. The stamp writer therefore reports these jobSurface:false and never allocates them a queue line; 'phm improve experiment observe <id>' shows jobSurface:false and labeled_outcomes stays 0 by construction, not by starvation.`,
      '',
      EVIDENCE,
      '',
      `This is a designed boundary, not a broken channel — but the exposure is also unmeasurable through the job-outcome fold. Until a per-job application consumer for the kind lands (and the kind joins EXPERIMENT_PER_JOB_KINDS so stamping resumes), a canary/expanded experiment on it cannot produce the completedPerArm/observedDelta evidence expand reads. The honest options are to build that consumer or to contain/close the experiment through the guarded journaled transitions so authorized work stops pretending to be measured. Verify before changing anything: 'phm improve experiment stamp' lists these noSurface=N and 'phm improve experiment observe <id>' reports jobSurface:false; if a per-job consumer for the kind has since landed, the fix is adding the kind to EXPERIMENT_PER_JOB_KINDS — otherwise report no-change and name the evidence. ${NO_CHANGE}`,
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Live-exposure arm-progress evidence (the expand completion floor)
// ---------------------------------------------------------------------------

/**
 * Per-arm completed-verdict progress for one live experiment, folded
 * from the router-outcome window — the same evidence
 * src/core/improve/experiment-observe.ts reports through the manual
 * 'phm improve experiment observe <id>' verb, which until this cell was
 * the only producer of the completedPerArm counts the expand transition
 * enforces (src/core/improve/experiments.ts requires BOTH arms at or
 * above allocation.minCompletedPerArm). 'completed' reuses that
 * module's terminal-verdict rule verbatim — a recorded exit_code, a
 * batch member's task_outcome word, or a standing merge verdict —
 * because a different denominator here would report a floor the expand
 * gate does not actually check. Labeled outcomes whose arm= is missing
 * or outside the stamped candidate|control vocabulary count in 'other'
 * and toward neither arm — the same 'other' bucket
 * src/core/router/experiment-arms.ts keeps out of completedPerArm and
 * the arm-labels cell already flags as unattributable.
 */
export interface ExperimentArmProgress {
  /** Outcomes in the retained window stamped ab=<id>, any arm value. */
  labeled: number;
  /** arm=candidate outcomes and how many carry a terminal verdict. */
  candidate: { jobs: number; completed: number };
  /** arm=control outcomes and how many carry a terminal verdict. */
  control: { jobs: number; completed: number };
  /** Labeled outcomes whose arm= is absent or foreign — never arm evidence. */
  other: number;
  /** The record's allocation.minCompletedPerArm — expand's per-arm floor. */
  floor: number;
}

/** experiment-observe.ts's terminal-verdict rule, kept identical so both surfaces count the same unit. */
const hasArmTerminalVerdict = (o: RouterOutcome): boolean =>
  o.exit_code !== null || o.task_outcome !== null || o.merged !== null;

/**
 * Pure: fold one router-outcome window into per-experiment arm progress.
 * `floors` maps each live experiment id to its record's
 * allocation.minCompletedPerArm; outcomes stamped ab=<id> outside that
 * set — unlabeled work and experiments no longer live — contribute
 * nothing. Only the closed stamped vocabulary counts toward an arm;
 * everything else lands in 'other' and is never guessed into a cohort.
 */
export function foldExperimentArmProgress(
  outcomes: readonly RouterOutcome[],
  floors: ReadonlyMap<string, number>,
): Map<string, ExperimentArmProgress> {
  const out = new Map<string, ExperimentArmProgress>();
  for (const o of outcomes) {
    if (o.ab === null) continue;
    const floor = floors.get(o.ab);
    if (floor === undefined) continue;
    const p = out.get(o.ab) ?? {
      labeled: 0,
      candidate: { jobs: 0, completed: 0 },
      control: { jobs: 0, completed: 0 },
      other: 0,
      floor,
    };
    p.labeled += 1;
    if (o.arm === 'candidate' || o.arm === 'control') {
      p[o.arm].jobs += 1;
      if (hasArmTerminalVerdict(o)) p[o.arm].completed += 1;
    } else {
      p.other += 1;
    }
    out.set(o.ab, p);
  }
  return out;
}

interface ArmProgressAssessment {
  /** The fixed-item cell this assessment emits under. */
  cell: 'arm-floor' | 'arm-void';
  priority: 3;
  title: string;
  prompt: string;
}

const armProgressListed = (
  e: ExperimentLiveExposure,
  p: ExperimentArmProgress,
): string => {
  const id = EXPERIMENT_ID_RE.test(e.id) ? fieldText(e.id, 64) : '<unprintable id>';
  const parts = [
    `candidate ${p.candidate.completed}/${p.floor} completed of ${p.candidate.jobs} job(s)`,
    `control ${p.control.completed}/${p.floor} completed of ${p.control.jobs} job(s)`,
  ];
  if (p.other > 0) parts.push(`${p.other} labeled row(s) with no usable arm=`);
  return `${id} (${kindText(e.kind)}, ${e.state}; ${parts.join(', ')})`;
};

/**
 * The arm-progress cells, assessed from the outcome fold's per-arm
 * completed counts. Two honest conditions emit; ordinary canary
 * accumulation — both arms below floor and still completing — emits
 * nothing, the same bar every current-state cell here carries:
 *
 *  - 'arm-floor': a canary experiment whose candidate AND control arms
 *    both reached allocation.minCompletedPerArm completed verdicts —
 *    the completedPerArm half of expand's evidence is recorded, and
 *    until this cell nothing in discover could see it without the
 *    manual observe verb.
 *  - 'arm-void': a live experiment whose labeled cohort shows exactly
 *    one arm with zero completed verdicts while the other has some —
 *    in-flight work, a window-edge artifact or a starving partition,
 *    all worth one verification pass but never a guessed verdict.
 */
function armProgressAssessments(
  live: readonly ExperimentLiveExposure[],
  progress: ReadonlyMap<string, ExperimentArmProgress>,
  truncated: boolean,
): ArmProgressAssessment[] {
  const out: ArmProgressAssessment[] = [];
  const bound = truncated
    ? ' The outcome read was capped, so every count covers only the retained window — a lower bound, not the cohort\'s full history.'
    : '';

  const met = live.filter((e) => {
    if (e.state !== 'canary') return false;
    const p = progress.get(e.id);
    return p !== undefined && p.candidate.completed >= p.floor && p.control.completed >= p.floor;
  });
  if (met.length > 0) {
    const listed = met.slice(0, 8).map((e) => armProgressListed(e, progress.get(e.id)!));
    const rest = met.length - Math.min(8, met.length);
    out.push({
      cell: 'arm-floor',
      priority: 3,
      title: `Runtime-policy canary cohort(s) recorded the per-arm completion floor (${met.length} experiment(s))`,
      prompt: [
        `Phantom's improve.experiment.v1 runtime-policy track has ${met.length} canary experiment(s) whose measured arm cohorts both reached the completion floor the expand transition enforces: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
        '',
        `The expand event's completedPerArm precondition (src/core/improve/experiments.ts) requires candidate and control completed counts at or above each record's allocation.minCompletedPerArm — 'completed' means a recorded terminal productivity verdict (a finish row's exit_code, a batch member's task_outcome word or a standing merge verdict), the same unit src/core/improve/experiment-observe.ts counts. This cell folds that evidence from the retained router-outcome window.${bound} Until now the only producer of these counts was the manual 'phm improve experiment observe <id>' verb, so discover never saw how close each arm was to the floor.`,
        '',
        EVIDENCE,
        '',
        `What remains before expand is not measurement: the event also needs observedDelta plus zero recorded guardrail breaches and the guarded advanceExperiment 'expand' call itself. For each listed experiment run 'phm improve experiment observe <id>': its experiment.metric_column reports which measured column the declared metric.name resolves to (null when the name is not one the registry recognizes — the metric may measure evidence the jobs ledger does not carry), and arms.metric_delta carries that column's candidate-minus-control difference with per-arm denominators as the observedDelta candidate; when metric_column is null, arms.deltas still carries every measured column's difference so pick the column the declared metric names or take an external measurement. Take windowComplete and guardrailBreaches from the recorded evidence, then advance or contain through the journaled transitions — never hand-set the pointer. ${NO_CHANGE}`,
      ].join('\n'),
    });
  }

  const voided = live.filter((e) => {
    const p = progress.get(e.id);
    return p !== undefined && p.labeled > 0 &&
      (p.candidate.completed === 0) !== (p.control.completed === 0);
  });
  if (voided.length > 0) {
    const listed = voided.slice(0, 8).map((e) => armProgressListed(e, progress.get(e.id)!));
    const rest = voided.length - Math.min(8, voided.length);
    out.push({
      cell: 'arm-void',
      priority: 3,
      title: `Runtime-policy experiment arm cohort(s) show one arm with no completed verdicts (${voided.length} experiment(s))`,
      prompt: [
        `Phantom's improve.experiment.v1 runtime-policy track has ${voided.length} live experiment(s) whose labeled outcome cohort shows exactly one arm with zero completed verdicts while the other arm has recorded some: ${listed.join('; ')}${rest > 0 ? `; and ${rest} more` : ''}.`,
        '',
        `Inside the retained router-outcome window each listed cohort's candidate and control arms should accumulate completed verdicts at roughly the rate the arm draw assigns them work — experiment-stamp's deterministic slot partition plus the record's candidatePermille split eligible jobs across both arms. A persistent one-sided void is evidence worth one verification pass: the void arm's stamped jobs may still be in flight (unfinished is not failed — honest starvation of verdicts, not of work), its outcomes may have aged out of the bounded window while the sibling's did not${bound}, its arm= labels may have drifted off the stamped vocabulary (the arm-labels cell reports that separately), or the partition itself may be starving one arm.`,
        '',
        EVIDENCE,
        '',
        `Verify with 'phm improve experiment observe <id>' — its per-arm jobs/completed/unfinished columns say whether the void arm has stamped work still running (wait for verdicts) or no stamped outcomes at all (the partition or the label channel is the suspect, not the work). If the window rolled forward or the void arm's cohort simply has not finished — report no-change and name the evidence. ${NO_CHANGE}`,
      ].join('\n'),
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Apply-pass write-failure evidence (improve-experiment-policy-apply.jsonl)
// ---------------------------------------------------------------------------

/**
 * Bounded tail read of the policy-apply pass journal — one row per
 * self-improvement-cadence pass keeps months inside this.
 */
const APPLY_PASS_TAIL_BYTES = 256 * 1024;
/**
 * Recency bound for the write-failed cell: the pass launches every
 * twentieth self-improvement tick — hours apart on a live daemon — so
 * a day without the signal already means many missed cadences or a
 * recovered write path. The sibling pass feeds' convention.
 */
const APPLY_WRITE_SIGNAL_RECENT_MS = 24 * 3_600_000;
/** Example detail lines quoted inside one prompt. */
const MAX_APPLY_EXAMPLES = 2;

/** The pass states the writer's row contract allows (experiment-pass-journal.ts). */
const APPLY_PASS_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** One validated apply-pass row, narrowed to what the write-failure fold consumes. */
interface ApplyPassRow {
  atMs: number;
  signals: readonly string[];
  /** The pass's own compact tally line, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted apply-pass row against the
 * writer's contract: v:1, a parseable `at`, a known state, a signals
 * array of bounded non-empty strings and bounded detail — the same
 * shape every sibling pass feed validates. Returns null for a
 * corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass.
 */
function projectApplyPassRow(value: unknown): ApplyPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !APPLY_PASS_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > EXPERIMENT_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > EXPERIMENT_PASS_MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > EXPERIMENT_PASS_MAX_DETAIL_CHARS)) return null;
  return {
    atMs,
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
  };
}

/** The apply-pass write fold: recurring 'write-failed' rows inside the window plus the recovery verdicts. */
interface ApplyWriteFold {
  /** Valid pass rows carrying 'write-failed' inside the window. */
  signalRows: number;
  /** Distinct UTC days the signal rows span. */
  days: Set<string>;
  /** First/last signal-row timestamps inside the window (null when none). */
  firstMs: number | null;
  lastMs: number | null;
  /** Prompt-safe example detail lines from signal rows (scrubbed, bounded). */
  examples: string[];
  /**
   * Newest signal-free row stamped at or before now+skew — a clean
   * pass newer than the last signal sighting is recovery evidence.
   */
  newestCleanAtMs: number | null;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Pure: fold validated apply-pass rows into the write-failure tally.
 * Signal rows and day spans count only inside [now-window, now+skew];
 * the newest-clean verdict scans every retained row up to now+skew so
 * a recovered write path suppresses the cell no matter where inside
 * the window the last failure landed.
 */
function foldApplyPassWrites(rows: readonly ApplyPassRow[], nowMs: number, windowMs: number): ApplyWriteFold {
  const fold: ApplyWriteFold = {
    signalRows: 0, days: new Set(), firstMs: null, lastMs: null, examples: [],
    newestCleanAtMs: null, skippedRows: 0, outOfWindow: 0,
  };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + EXPERIMENT_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs && row.signals.length === 0) {
      fold.newestCleanAtMs = fold.newestCleanAtMs === null ? row.atMs : Math.max(fold.newestCleanAtMs, row.atMs);
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    if (!row.signals.includes('write-failed')) continue;
    fold.signalRows++;
    fold.days.add(utcDayOf(row.atMs));
    fold.firstMs = fold.firstMs === null ? row.atMs : Math.min(fold.firstMs, row.atMs);
    fold.lastMs = fold.lastMs === null ? row.atMs : Math.max(fold.lastMs, row.atMs);
    if (row.detail !== null && fold.examples.length < MAX_APPLY_EXAMPLES) {
      const example = fieldText(row.detail, 160);
      if (example !== '' && !fold.examples.includes(example)) fold.examples.push(example);
    }
  }
  return fold;
}

const APPLY_PASS_EVIDENCE = 'The signal evidence is <runs dir>/metrics/improve-experiment-policy-apply.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendExperimentPolicyApplyPass / appendExperimentPassError in src/core/improve/experiment-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncExperimentPolicyApply (src/core/improve/experiment-policy-apply.ts), the daemon\'s experiment-policy-apply off-tick job on the self-improvement cadence that resolves each stamped \'prompt\'-kind experiment job\'s arm policyDigest through the improve.policy-document.v1 store and appends the arm\'s prompt fragment to queue/prompts/<job>.md before dispatch commits it. Each row\'s detail carries the plan tallies, the prompt-file apply tallies (fApplied, fWriteFailed) and every source read state (src=journal:… store:… queue:… jobs:…), so a failing write path reads differently from a healthy one even before its signal recurs.';

function applyPassJournalPrompt(state: string): string {
  return [
    `Phantom's experiment-policy-apply pass journal at metrics/improve-experiment-policy-apply.jsonl under the runs dir reads as '${state}' — the per-pass record of the daemon's prompt-overlay apply pass can no longer be folded, so recurring prompt-write failures would go dark exactly as they did while the pass reported only its ok verdict.`,
    '',
    'The journal is append-only evidence written by the appendExperimentPolicyApplyPass functions in src/core/improve/experiment-pass-journal.ts inside the daemon\'s experiment-policy-apply off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is present-but-broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet, and self-improvement being off writes nothing by design).',
    '',
    APPLY_PASS_EVIDENCE,
    '',
    `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no experiment-policy-apply pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

function applyWritePrompt(fold: ApplyWriteFold): string {
  const windowDays = WINDOW_DAYS;
  const examples = fold.examples.length === 0 ? ''
    : ` Recorded detail: ${fold.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's experiment-policy-apply off-tick pass — the consumer that turns each stamped 'prompt'-kind runtime-policy experiment's arm into a real prompt difference — keeps recording 'write-failed': ${fold.signalRows} adverse pass row(s) carrying the signal recorded across ${fold.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window (first ${new Date(fold.firstMs!).toISOString()}, last ${new Date(fold.lastMs!).toISOString()}), the signal still seen inside the last ${Math.round(APPLY_WRITE_SIGNAL_RECENT_MS / 3_600_000)} hours with no clean pass since, so planned arm overlays are not reaching prompt files while the daemon looks healthy.`,
    '',
    `The pass (syncExperimentPolicyApply in src/core/improve/experiment-policy-apply.ts, the daemon's 'experiment-policy-apply' job in src/core/daemon/loop.ts on the self-improvement cadence) resolves each stamped READY/CLAIMED job's arm policyDigest through the improve.policy-document.v1 store and appends the arm's prompt fragment to queue/prompts/<job>.md before dispatch commits it. 'write-failed' is the pass journal's own classification (src/core/improve/experiment-pass-journal.ts): a planned overlay's tmp+rename write inside <runsDir>/queue/prompts/ threw — disk pressure, directory permissions, a filesystem refusing rename, or the prompts dir itself unwritable. Every other verdict still reads healthy — the store resolves, the jobs are stamped, the consumer exists — while the overlays never land: both arms of a live 'prompt' experiment keep running identical policy and completedPerArm measures task-mix noise, the exact vacuous-measurement failure this pass exists to close. The per-file read conditions (promptMissing, promptUnsafe, promptTooLarge, alreadyApplied) are separate tallies in the same detail and are not this signal.${examples}`,
    '',
    APPLY_PASS_EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why the prompt writes keep failing before changing anything: check <runsDir>/queue/prompts/ ownership, mode and the filesystem's free space (the writer opens a tmp file inside that directory and renames it over the prompt, preserving the file's permission bits), reproduce the pass with 'phm improve experiment apply --apply --json' and read files.writeFailed, and grep a stamped job's prompt file for the 'EXPERIMENT POLICY ab=' marker to confirm whether ANY overlays are landing. A single failed write self-heals — the job stays READY/CLAIMED and the next pass re-plans it — so a recurring 'write-failed' means the prompts directory or filesystem itself is broken, not one unlucky file. If the streak was a bounded incident the later passes recovered from (the newest retained row carries no 'write-failed' and this feed would not have emitted), self-improvement was turned off or the daemon stopped (the job launches only while armed on the cadence — deliberate silence writes no rows and is expected, not a failure), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the daemon process than for this read — a moved dir reads as a missing journal, a clean empty source), or the cause is owner-only (credentials, billing, a protected gate — report no-change and name the evidence). ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

/**
 * Backlog items for the policy-apply pass journal's recurring
 * 'write-failed' signals plus its degraded-source state. Total: a
 * missing journal yields no items (no pass has been recorded — a
 * clean empty source), an unreadable or non-file journal yields the
 * degraded item alone, and any read or fold failure yields no items
 * rather than throwing into discovery. The journal's other signals
 * are deliberately not folded here: thrown or degraded passes settle
 * non-clean off-tick outcomes tick-health-backlog already items, and
 * the src-* source states duplicate this feed's own cells.
 */
async function applyPassWriteItems(opts: {
  runsDir: string;
  nowMs: number;
  repo: string;
}): Promise<CloudBacklogItem[]> {
  const journalPath = experimentPassJournalPath('experiment-policy-apply', opts.runsDir);
  const tail = await readLedgerTail(journalPath, APPLY_PASS_TAIL_BYTES);
  if (tail.state === 'missing') return [];
  if (tail.state !== 'read') {
    return [makeFixedItem(
      'apply-pass-journal',
      'The experiment-policy-apply pass journal cannot be read — apply-write evidence is dark',
      applyPassJournalPrompt(tail.state),
      opts.repo,
      3,
    )];
  }
  const rows: ApplyPassRow[] = [];
  let skippedRows = 0;
  for (const line of tail.text.split('\n')) {
    if (line.trim() === '') continue;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
    const row = projectApplyPassRow(parsed);
    if (row === null) { skippedRows++; continue; }
    rows.push(row);
  }
  const fold = foldApplyPassWrites(rows, opts.nowMs, EXPERIMENT_WINDOW_MS);
  fold.skippedRows += skippedRows;
  // The recurring bar the event cells carry, plus the pass feeds'
  // still-current rule: the last sighting inside the recency bound
  // and no signal-free pass after it.
  if (fold.signalRows < EXPERIMENT_MIN_ROWS || fold.days.size < EXPERIMENT_MIN_DAYS) return [];
  if (fold.lastMs === null || fold.lastMs < opts.nowMs - APPLY_WRITE_SIGNAL_RECENT_MS) return [];
  if (fold.newestCleanAtMs !== null && fold.newestCleanAtMs > fold.lastMs) return [];
  return [makeFixedItem(
    'apply-writes',
    'Runtime-policy apply pass keeps failing prompt-overlay writes',
    applyWritePrompt(fold),
    opts.repo,
    3,
  )];
}

/**
 * The stamp pass's own journal read bound — the same 256 KiB tail the
 * apply-pass fold applies; only the read state matters here, so the
 * bound only has to cover the newest rows a degraded verdict could
 * sit on.
 */
const STAMP_PASS_TAIL_BYTES = 256 * 1024;

const STAMP_PASS_EVIDENCE = 'The pass evidence is <runs dir>/metrics/improve-experiment-stamp.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendExperimentStampPass / appendExperimentPassError in src/core/improve/experiment-pass-journal.ts — one {v:1, at, state, signals[], detail} row per completed pass of syncExperimentStamps (src/core/improve/experiment-stamp.ts), the daemon\'s experiment-stamp off-tick job on the self-improvement cadence that verifies the digest-chained experiment journal, folds live canary/expanded exposure and stamps ab=<id> arm=<candidate|control> labels onto READY/CLAIMED router-queue.md lines. Each row\'s detail carries the plan tallies, the stamped/no-surface counts and every source read state (src=journal:… queue:… jobs:…), so a pass that proceeded without executed-set proof reads differently from a healthy one even before its signal recurs.';

function stampPassJournalPrompt(state: string): string {
  return [
    `Phantom's experiment-stamp pass journal at metrics/improve-experiment-stamp.jsonl under the runs dir reads as '${state}' — the per-pass record of the daemon's arm-label stamping pass can no longer be folded, so a stamp pass that keeps going blind (a missing jobs ledger, an unreadable queue or a broken experiment journal) would surface only through the cells that read those sources directly, never through the pass's own verdict history.`,
    '',
    'The journal is append-only evidence written by the appendExperimentStampPass functions in src/core/improve/experiment-pass-journal.ts inside the daemon\'s experiment-stamp off-tick job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is present-but-broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pass has been recorded yet, and self-improvement being off writes nothing by design).',
    '',
    STAMP_PASS_EVIDENCE,
    '',
    `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no experiment-stamp pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
  ].join('\n');
}

/**
 * Backlog items for the experiment-stamp pass journal's degraded-source
 * state. Total: a missing journal yields no items (no pass has been
 * recorded — a clean empty source), an unreadable or non-file journal
 * yields the degraded item alone, and any read or fold failure yields
 * no items rather than throwing into discovery. The journal's signal
 * rows are deliberately not folded here — the same doctrine the
 * apply-pass fold above states: thrown or degraded passes settle
 * non-clean off-tick outcomes tick-health-backlog already items, and
 * every src-* source state duplicates a cell this feed already reads
 * directly (the journal-health cell for src-journal-*, the queue
 * stamp-coverage cell for src-queue-*, and the live-exposure cell
 * plus the metrics-producer pass feed for src-jobs-*). What no other
 * surface owns is the journal's own readability: the cadence feed
 * (pass-journal-cadence-backlog.ts) watches
 * improve-experiment-stamp.jsonl for staleness and, per its contract,
 * defers a present-but-unreadable journal to "its own pass-backlog's
 * degraded-source item" — until this fold existed that item did not
 * exist, so an unreadable stamp journal went completely dark.
 */
async function stampPassJournalItems(opts: {
  runsDir: string;
  repo: string;
}): Promise<CloudBacklogItem[]> {
  const journalPath = experimentPassJournalPath('experiment-stamp', opts.runsDir);
  const tail = await readLedgerTail(journalPath, STAMP_PASS_TAIL_BYTES);
  if (tail.state === 'missing') return [];
  if (tail.state !== 'read') {
    return [makeFixedItem(
      'stamp-pass-journal',
      'The experiment-stamp pass journal cannot be read — stamp-pass evidence is dark',
      stampPassJournalPrompt(tail.state),
      opts.repo,
      3,
    )];
  }
  return [];
}

const fixedItemId = (cell: string, repo: string): string => {
  const hash = createHash('sha256').update(`experiment:${cell}:${repo.toLowerCase()}`).digest('hex').slice(0, 16);
  return `improve-exp-${cell}-${hash}`;
};

function makeFixedItem(cell: string, title: string, prompt: string, repo: string, priority: 2 | 3): CloudBacklogItem {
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
    // The outcome fold behind the arm-progress cell reads the whole
    // <runsDir>/metrics ledger family, so its runs dir resolves first:
    // an explicit override wins, a metrics/-parented jobsPath override
    // implies its own runs dir, and anything else falls back to the
    // same default the jobs ledger used before this option existed.
    const runsDir = opts.runsDir ?? experimentRunsDirForJobsPath(opts.jobsPath);
    const jobsPath = opts.jobsPath ?? join(runsDir, ROUTER_OUTCOME_LEDGER_RELATIVE);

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

    // Apply-pass write health: the policy-apply pass journal's
    // recurring 'write-failed' rows — the one experiment-machinery
    // failure no other cell or feed sees (the store resolves, jobs
    // stamp, the consumer exists; only the prompt-file writes
    // themselves keep throwing). Independent of current live
    // exposure: the pass journal is the evidence, and a quiet or
    // closed track simply stops producing signal rows.
    items.push(...await applyPassWriteItems({ runsDir, nowMs, repo }));

    // The stamp pass's own journal degraded state — the sibling pass
    // journal's signal rows stay owned by the cells above and
    // tick-health (same doctrine as the apply fold), but a
    // present-but-unreadable improve-experiment-stamp.jsonl had no
    // owner at all: the cadence feed defers exactly that case to a
    // pass-backlog degraded item that did not exist. Independent of
    // live exposure for the same reason.
    items.push(...await stampPassJournalItems({ runsDir, repo }));

    // Live exposure the ledger cannot prove allocated: a latest record
    // in canary or expanded — or a verified pointer on top — authorizes
    // a share of eligible work, and the arm allocator exists, so the
    // cell reads the jobs ledger's retained tail for each live
    // experiment's ab= label and reports whether stamped work is
    // reaching recorded jobs (starving), flowing into measurement
    // whose policy documents or application consumer is missing
    // (flowing), or unverifiable (ledger unreadable). The same read
    // also checks the arm= vocabulary on those labeled rows — a
    // missing or foreign arm is unattributable cohort evidence — and
    // reports it as a sibling item when present. Current-state
    // evidence like the pointer-health cell: it leads the item list
    // so a full event-cell slate can never crowd it out.
    const liveItems: CloudBacklogItem[] = [];
    const live = foldLiveExposureExperiments(rows);
    if (live.length > 0) {
      // Only kinds with a per-job dispatch surface can be stamped into the
      // ab=/arm= job-label channel (experiments.ts EXPERIMENT_PER_JOB_KINDS);
      // the stamped-work evidence below is meaningless for the rest, which
      // get their own honest cell instead of reading as a starving channel.
      const measurable = live.filter((e) => experimentKindIsPerJob(e.kind));
      const noSurface = live.filter((e) => !experimentKindIsPerJob(e.kind));
      if (measurable.length > 0) {
        const stamp = await readLiveExposureStampEvidence({
          jobsPath,
          liveIds: new Set(measurable.map((e) => e.id)),
        });
        // The policy-document store sits beside the journal by contract
        // (policy-documents.jsonl in the same state dir), so the journal
        // path's own directory locates it under every override.
        const docs = foldLiveExposurePolicyDocs(
          measurable,
          readPolicyDocumentStore({ dir: dirname(journalPath) }),
        );
        const assessment = liveExposureAssessment(
          measurable,
          pointer.state === 'read' ? pointer.pointer : null,
          stamp,
          docs,
        );
        if (assessment !== null) {
          liveItems.push({
            id: fixedItemId('live-exposure', repo),
            title: assessment.title.slice(0, MAX_TITLE_CHARS),
            prompt: assessment.prompt,
            area: 'improve-experiment',
            priority: assessment.priority,
            ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
          });
        }
        // Arm-label integrity rides the same ledger read: a live
        // experiment's ab=-labeled rows must carry the closed
        // candidate|control vocabulary or the cohort evidence beneath
        // the exposure verdict is unattributable. Current-state
        // evidence like its sibling — it emits on the recorded labels
        // themselves, no recurrence bar.
        const anomaly = armLabelAnomalyAssessment(measurable, stamp);
        if (anomaly !== null) {
          liveItems.push({
            id: fixedItemId('arm-labels', repo),
            title: anomaly.title.slice(0, MAX_TITLE_CHARS),
            prompt: anomaly.prompt,
            area: 'improve-experiment',
            priority: anomaly.priority,
            ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
          });
        }
        // Queue-stamp coverage: the same stamped cohort joined
        // queue-side. A stamped line whose dispatched job never got an
        // ab= row is cohort evidence invisible to every ledger fold —
        // partial label loss the live-exposure cell's labeled-job count
        // cannot see. Current-state evidence like its siblings: it
        // emits on the recorded join itself, no recurrence bar.
        const stampLoss = await queueStampCoverageAssessment(measurable, runsDir);
        if (stampLoss !== null) {
          liveItems.push({
            id: fixedItemId('queue-stamps', repo),
            title: stampLoss.title.slice(0, MAX_TITLE_CHARS),
            prompt: stampLoss.prompt,
            area: 'improve-experiment',
            priority: stampLoss.priority,
            ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
          });
        }
        // Arm-progress evidence: the expand floor's completedPerArm
        // counts. The only other producer is the manual
        // 'phm improve experiment observe <id>' verb, so discover never
        // saw each arm's distance to allocation.minCompletedPerArm.
        // The fold runs once, only when the jobs tail already proved
        // readable — an unreadable outcome window leaves the question
        // unverifiable and the live-exposure cell already says so.
        if (stamp.state === 'read') {
          const outcomeRead = await readRouterOutcomes({ runsDir }).catch(() => null);
          if (outcomeRead !== null && outcomeRead.state === 'read') {
            // Latest journaled record per live id supplies the floor —
            // rows arrive in append order, so the last write wins.
            const floorById = new Map<string, number>();
            for (const row of rows) {
              floorById.set(row.id, row.record.allocation.minCompletedPerArm);
            }
            const floors = new Map<string, number>();
            for (const e of measurable) {
              const floor = floorById.get(e.id);
              if (floor !== undefined) floors.set(e.id, floor);
            }
            const progress = foldExperimentArmProgress(outcomeRead.outcomes, floors);
            for (const a of armProgressAssessments(measurable, progress, outcomeRead.truncated)) {
              liveItems.push({
                id: fixedItemId(a.cell, repo),
                title: a.title.slice(0, MAX_TITLE_CHARS),
                prompt: a.prompt,
                area: 'improve-experiment',
                priority: a.priority,
                ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
              });
            }
          }
        }
      }
      // Live exposure on a kind with no per-job dispatch surface: the
      // stamp writer never allocates it a queue line, so its authorized
      // candidatePermille produces no measurable cohort — a designed
      // boundary worth its own cell, not the starving channel above.
      const noSurfaceAssessment = noJobSurfaceAssessment(noSurface);
      if (noSurfaceAssessment !== null) {
        liveItems.push({
          id: fixedItemId('no-job-surface', repo),
          title: noSurfaceAssessment.title.slice(0, MAX_TITLE_CHARS),
          prompt: noSurfaceAssessment.prompt,
          area: 'improve-experiment',
          priority: noSurfaceAssessment.priority,
          ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
        });
      }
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
