/**
 * weight-replay-sync.ts — the daemon-side recorder for learned-weight replays.
 *
 * `phm fleet router-weights` computes advisory per-(work_class, lane)
 * weight proposals from the jobs-ledger outcome fold, `phm router tune
 * --apply` and the tune-weights-sync job record a second proposal table
 * (router.weights.v1 multipliers) that the tune-weights shadow policy
 * replays on live route requests, and `phm eval router --policy weights
 * --weights <report>` can replay a table through the router-eval harness —
 * but only when a human runs both by hand, and the verdict leaves no
 * record. This module closes that gap on the self-improvement cadence:
 * it folds the same bounded outcome read into a router-eval.v1 dataset,
 * replays the learned weight table, the recorded tune-weights table and
 * the complete builtin policy suite — `logged`, `strict-pool`,
 * `cheapest` and `hold-all` — through
 * evaluateRouterPolicy, and appends
 * one `router.weight-replay.v1` row to
 * `<runs>/metrics/router-weight-replay.jsonl`. `phm fleet router-weights`
 * surfaces the newest row as `latest_replay`, so the counterfactual
 * verdict sits beside the proposals it evaluates.
 *
 * THE RULES, matching the sibling syncs:
 *   - REAL EVIDENCE ONLY. The dataset is foldRouterEvalDataset over
 *     readRouterOutcomes — the same projection `phm eval dataset` uses.
 *     Job lines are serialized and re-parsed through parseRouterEvalDataset
 *     before replay, so a fold that ever emits an off-contract line reports
 *     'error' instead of writing a misleading journal row. Counterfactual
 *     `arms` are never invented: a changed decision replays 'unobserved',
 *     exactly like the frozen-benchmark path — the comparison is in-sample
 *     evidence (the weights were computed from the same window), an upper
 *     bound on fit, never held-out proof.
 *   - DEDUP BY CONTENT, NOT TIME. `evidence_sha` hashes the folded job
 *     lines, the proposal signature and both policy reports — everything
 *     except timestamps — so an unchanged evidence window appends nothing
 *     and a restarted daemon never rewrites history. The newest parseable
 *     row decides: same hash skips, different hash appends (evidence moved,
 *     including back to an earlier state — snapshots are observations, not
 *     a state machine). A journal that cannot be read blocks the append
 *     rather than risking unverifiable dedup.
 *   - UNKNOWN STAYS UNKNOWN. MetricReports embed value/ci95/n verbatim —
 *     null stays null, never 0. Side-ledger read states and truncated-tail
 *     flags are recorded per row so a degraded join is visible in the
 *     evidence, not silently averaged away.
 *   - BOUNDED AND BEST-EFFORT. readRouterOutcomes applies its own bounded
 *     tails; the journal dedup read is capped at WEIGHT_REPLAY_TAIL_BYTES;
 *     one row per pass maximum; the sync never throws — source problems
 *     come back as state.
 */
import { join } from 'node:path';

import { sha256Hex } from '../eval/dataset-jsonl.js';
import { foldRouterEvalDataset } from '../eval/router-dataset.js';
import {
  builtinRouterPolicy,
  evaluateRouterPolicy,
  parseRouterEvalDataset,
  weightsRouterPolicy,
  type MetricReport,
  type RouterEvalDataset,
  type RouterEvalReport,
} from '../eval/router-eval.js';
import { readTuneWeightTable, type TuneWeightTableRead } from './tune-weight-ledger.js';
import { proposeRouterWeights } from './weight-proposals.js';
import {
  weightReplaySourceReads,
  type WeightReplaySourceName,
  type WeightReplaySourceRead,
} from './weight-replay-sources.js';
import {
  appendLedgerLine,
  readLedgerTail,
  readRouterOutcomes,
  resolveRouterRunsDir,
  type LedgerTailRead,
  type RouterOutcomeRead,
} from './outcomes.js';

export const WEIGHT_REPLAY_SCHEMA = 'router.weight-replay.v1';
/** `<runs>/metrics/router-weight-replay.jsonl` — the replay verdict journal. */
export const WEIGHT_REPLAY_JOURNAL_RELATIVE = join('metrics', 'router-weight-replay.jsonl');
/** Bounded tail for dedup and read-back; the newest row always survives truncation. */
export const WEIGHT_REPLAY_TAIL_BYTES = 512 * 1024;
/** Dataset meta id — marks the in-memory fold as live evidence, not a frozen benchmark day. */
const REPLAY_DATASET_ID = 'fleet-live-router-eval';

/** The four headline metrics a replay row records per policy, verbatim from RouterEvalReport. */
export interface WeightReplayPolicySlice {
  name: string;
  coverage: RouterEvalReport['coverage'];
  mergeRate: MetricReport;
  costPerMergedPrUsd: MetricReport;
  tokensPerMergedPr: MetricReport;
  wallTimeMsMean: MetricReport;
}

/** One (work_class, lane) -> weight entry actually replayed — the proposals' proposed_weight map. */
export interface WeightReplayTableEntry {
  work_class: string;
  lane: string;
  weight: number;
}

/**
 * The recorded router.weights.v1 journal table folded for replay — the
 * same newest-per-cell table readTuneWeightTable hands the tune-weights
 * shadow policy, so the eval replay and the live-request shadow eval
 * always score the identical recorded proposals.
 */
export interface TuneWeightReplayInput {
  /** router-weights.jsonl tail read state; anything but 'read' leaves the policy slice null. */
  state: string;
  /** True when the bounded tail cut older proposal rows — the table is then a lower-bound view. */
  truncated: boolean;
  /** Contract-valid router.weights.v1 proposal rows retained, pre-dedupe. */
  proposals: number;
  /** Retained lines that failed JSON parse or the writer's row contract. */
  malformed: number;
  /** tuneWeightEvidenceKey(work_class, lane) -> newest recorded weight multiplier (~1.0 neutral). */
  weights: ReadonlyMap<string, number>;
}

/** One recorded tune-weights proposal as the row reports it — raw multiplier plus the eval-space weight replayed. */
export interface TuneWeightReplayEntry {
  work_class: string;
  lane: string;
  /** The recorded router.weights.v1 multiplier verbatim (1.0 = pool merge rate). */
  weight: number;
  /** The eval-table weight actually replayed: clamp(0.5 * weight, 0, 1). */
  eval_weight: number;
}

/**
 * Multiplier -> eval-weight reparameterization. The recorded
 * router.weights.v1 weight is a merge-rate ratio vs the work-class pool
 * (1.0 neutral, writer-clamped to [1 - maxShift, 1 + maxShift]); the eval
 * weight table scores in [0, 1] with 0.5 neutral
 * (ROUTER_WEIGHT_NEUTRAL). weightsRouterPolicy only ever compares weights
 * inside one work_class, so the linear map eval = 0.5 * weight preserves
 * every argmax exactly for in-contract multipliers in [0, 2]; the [0, 1]
 * clamp only guards out-of-contract journal rows, never reshapes an
 * in-contract ordering.
 */
export const TUNE_WEIGHT_EVAL_SCALE = 0.5;

/** The tune-journal block every row carries — 'not-read' when the build had no journal input. */
export interface TuneWeightReplayBlock {
  journal: { state: string; truncated: boolean };
  /** Contract-valid router.weights.v1 proposal rows retained. */
  proposals: number;
  /** Retained lines that failed the writer's row contract. */
  malformed: number;
  /** Class-scoped recorded proposals, sorted for deterministic rows. */
  weight_table: TuneWeightReplayEntry[];
}

export interface WeightReplayRow {
  schema: typeof WEIGHT_REPLAY_SCHEMA;
  /** Sync clock — when the replay ran, not when the evidence happened. */
  at: string;
  /** sha256 over the evidence payload (job lines, proposals, policy reports) — the dedup key. */
  evidence_sha: string;
  /** The jobs-ledger read behind the fold. */
  ledger: { state: string; path: string; truncated: boolean };
  /** Per-source read states — which side ledgers fed (or failed to feed) the outcome fold. */
  sources: Record<string, string>;
  /** Sources whose bounded tail dropped older bytes — partial-evidence joins. */
  truncated_sources: string[];
  dataset: {
    jobs: number;
    /** sha256 of the exact serialized job lines replayed — date-independent. */
    sha256: string;
    outcomes: Record<string, number>;
    unattributed: number;
  };
  proposals: {
    groups: number;
    proposed: number;
    refused: number;
    known_outcomes: number | null;
    unknown_outcomes: number | null;
    unclassified_outcomes: number | null;
    weight_table: WeightReplayTableEntry[];
  };
  policies: {
    weights: WeightReplayPolicySlice;
    logged: WeightReplayPolicySlice;
    /**
     * The recorded router.weights.v1 journal table replayed through the
     * same harness — null when the journal was not read ('missing',
     * 'unreadable', 'not-file', 'not-read'), never a fabricated slice.
     * Rows written before this field existed lack the key entirely;
     * parseWeightReplayRow accepts both.
     */
    tune_weights: WeightReplayPolicySlice | null;
    /**
     * The `strict-pool` builtin policy replayed through the same
     * harness — the counterfactual "always honor the queue-assigned
     * pool" verdict. It differs from `logged` exactly on the jobs the
     * live router overrode the pool hint for (the lane_override
     * cohort), so its slice measures what pool-faithful routing would
     * have scored on the same fold. Rows written before this field
     * existed lack the key entirely; parseWeightReplayRow accepts
     * both — the field reads undefined on those rows, never a
     * fabricated slice.
     */
    strict_pool: WeightReplayPolicySlice | null;
    /**
     * The `cheapest` builtin policy replayed through the same harness —
     * the counterfactual "always pick the cheapest advertised catalog
     * cost" verdict. Its slice answers whether the evidence-based
     * weight tables beat trivial cost-greed on the same fold: a learned
     * table that cannot beat `cheapest` on costPerMergedPrUsd while
     * matching mergeRate is not earning its complexity. Rows written
     * before this field existed lack the key entirely;
     * parseWeightReplayRow accepts both — the field reads undefined on
     * those rows, never a fabricated slice.
     */
    cheapest: WeightReplayPolicySlice | null;
    /**
     * The `hold-all` builtin policy replayed through the same harness —
     * the harness's designed negative control: every decision holds, so
     * the slice's coverage shows the reroutes and its metric reports
     * stay null (nothing is ever observed). Its permanent presence is
     * the integrity tripwire: a hold-all slice that ever reports a
     * nonzero observed count means the eval harness's change detection
     * broke, and the journaled row is where that shows. Rows written
     * before this field existed lack the key entirely;
     * parseWeightReplayRow accepts both — the field reads undefined on
     * those rows, never a fabricated slice.
     */
    hold_all: WeightReplayPolicySlice | null;
  };
  /** The router-weights.jsonl read behind policies.tune_weights. */
  tune_weights: TuneWeightReplayBlock;
  bootstrap: { seed: number; resamples: number };
}

function slimPolicy(name: string, report: RouterEvalReport): WeightReplayPolicySlice {
  return {
    name,
    coverage: report.coverage,
    mergeRate: report.mergeRate,
    costPerMergedPrUsd: report.costPerMergedPrUsd,
    tokensPerMergedPr: report.tokensPerMergedPr,
    wallTimeMsMean: report.wallTimeMsMean,
  };
}

/** The tune-journal input a build without one reports — honest 'not-read', never a guessed table. */
const NO_TUNE_WEIGHTS: TuneWeightReplayInput = {
  state: 'not-read', truncated: false, proposals: 0, malformed: 0, weights: new Map(),
};

/**
 * Fold the recorded tune-weight table into replay entries: split each
 * tuneWeightEvidenceKey back into (work_class, lane), keep the raw
 * multiplier for evidence and compute the eval-space weight the policy
 * actually scores. Keys are the reader's own JSON.stringify([wc, lane])
 * encoding; an unparseable key is skipped — it cannot name a pair.
 */
function tuneWeightEntries(input: TuneWeightReplayInput): TuneWeightReplayEntry[] {
  if (input.state !== 'read') return [];
  const entries: TuneWeightReplayEntry[] = [];
  for (const [key, weight] of input.weights) {
    if (!Number.isFinite(weight)) continue;
    let pair: unknown;
    try {
      pair = JSON.parse(key);
    } catch {
      continue;
    }
    if (!Array.isArray(pair) || pair.length !== 2 ||
        typeof pair[0] !== 'string' || typeof pair[1] !== 'string') continue;
    entries.push({
      work_class: pair[0],
      lane: pair[1],
      weight,
      eval_weight: Math.min(1, Math.max(0, weight * TUNE_WEIGHT_EVAL_SCALE)),
    });
  }
  entries.sort((a, b) =>
    a.work_class === b.work_class
      ? (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0)
      : (a.work_class < b.work_class ? -1 : 1));
  return entries;
}

/**
 * Fold one RouterOutcomeRead into a weight-replay row. Pure: no I/O, no
 * clock beyond the supplied timestamp. `tuneWeights` is the caller's
 * readTuneWeightTable result — the same recorded router.weights.v1 table
 * the tune-weights shadow policy replays; omitted, the row reports
 * journal state 'not-read' and a null policy slice. Throws when the
 * folded job lines fail the dataset contract — the caller reports
 * 'error', never a row.
 */
export function buildWeightReplayRow(
  read: RouterOutcomeRead,
  nowMs: number,
  tuneWeights: TuneWeightReplayInput = NO_TUNE_WEIGHTS,
): WeightReplayRow {
  const computation = foldRouterEvalDataset(read.outcomes);
  // Serialize then re-parse: the emitted lines must satisfy the same
  // contract `phm eval dataset | phm eval router` relies on, and the parse
  // yields clean RouterEvalJob values (the `v` marker is file-only).
  const jobText = `${computation.jobs.map((j) => JSON.stringify(j)).join('\n')}\n`;
  const parsed = parseRouterEvalDataset(jobText);
  const dataset: RouterEvalDataset = {
    meta: { id: REPLAY_DATASET_ID, note: 'live fold of fleet outcome ledgers (weight-replay-sync)' },
    jobs: parsed.jobs,
    sha256: parsed.sha256,
  };

  const proposals = proposeRouterWeights(read.outcomes);
  const weightTableRows: WeightReplayTableEntry[] = proposals.proposals
    .map((p) => ({ work_class: p.work_class, lane: p.lane, weight: p.proposed_weight }))
    .sort((a, b) =>
      a.work_class === b.work_class
        ? (a.lane < b.lane ? -1 : a.lane > b.lane ? 1 : 0)
        : (a.work_class < b.work_class ? -1 : 1));
  // Same key encoding parseRouterWeightTable/weightsRouterPolicy use:
  // JSON.stringify([work_class, lane]) -> weight in [0, 1].
  const table = new Map(weightTableRows.map((r) => [JSON.stringify([r.work_class, r.lane]), r.weight]));

  const weightsReport = evaluateRouterPolicy(dataset, weightsRouterPolicy(table));
  const loggedReport = evaluateRouterPolicy(dataset, builtinRouterPolicy('logged', dataset.jobs)!);

  // The recorded tune-weights journal table replays through the same
  // weightsRouterPolicy after the multiplier -> eval-weight map. A
  // readable journal always yields a slice — an empty table is honest
  // evidence the recorded proposals reroute nothing; any other read
  // state leaves the slice null and the journal block says why.
  const tuneTableEntries = tuneWeightEntries(tuneWeights);
  const tuneTable = new Map(tuneTableEntries.map((e) => [
    JSON.stringify([e.work_class, e.lane]), e.eval_weight,
  ]));
  const tuneWeightsReport = tuneWeights.state === 'read'
    ? evaluateRouterPolicy(dataset, weightsRouterPolicy(tuneTable))
    : null;

  // The strict-pool builtin needs no journal input — it replays the
  // queue-assigned pool hint on every job — so its slice is always
  // computed, never null.
  const strictPoolReport = evaluateRouterPolicy(dataset, builtinRouterPolicy('strict-pool')!);
  // The remaining builtin policies need no journal input either: the
  // cost-greedy counterfactual and the hold-all negative control replay
  // on every row beside it.
  const cheapestReport = evaluateRouterPolicy(dataset, builtinRouterPolicy('cheapest')!);
  const holdAllReport = evaluateRouterPolicy(dataset, builtinRouterPolicy('hold-all')!);

  const sources: Record<string, string> = {
    jobs: read.state,
    eval: read.eval_state,
    spend: read.spend_state,
    market: read.market_state,
    empty_tags: read.empty_tag_state,
    dupcheck: read.dupcheck_state,
    merge_events: read.merge_events_state,
    red_master: read.red_master_state,
    revert_ledger: read.revert_ledger_state,
    authority: read.authority_state,
    reward: read.reward_state,
    launch_cost: read.launch_cost_state,
    cross_review: read.cross_review_state,
    review_signal: read.review_signal_state,
    job_cost: read.job_cost_state,
    router_weights: tuneWeights.state,
  };
  const truncatedFlags: Array<[string, boolean]> = [
    ['jobs', read.truncated],
    ['spend', read.spend_truncated],
    ['market', read.market_truncated],
    ['empty_tags', read.empty_tag_truncated],
    ['dupcheck', read.dupcheck_truncated],
    ['merge_events', read.merge_events_truncated],
    ['red_master', read.red_master_truncated],
    ['reward', read.reward_truncated],
    ['launch_cost', read.launch_cost_truncated],
    ['cross_review', read.cross_review_truncated],
    ['review_signal', read.review_signal_truncated],
    ['job_cost', read.job_cost_truncated],
    ['router_weights', tuneWeights.truncated],
  ];

  const evidence = {
    jobs: dataset.jobs.length,
    jobsSha: dataset.sha256,
    outcomes: computation.counts,
    unattributed: computation.unattributed,
    weight_table: weightTableRows,
    proposal_counts: {
      known: proposals.known_outcomes,
      unknown: proposals.unknown_outcomes,
      unclassified: proposals.unclassified_outcomes,
    },
    weights: slimPolicy('weights', weightsReport),
    logged: slimPolicy('logged', loggedReport),
    tune_weights: tuneWeightsReport === null ? null : slimPolicy('tune-weights', tuneWeightsReport),
    strict_pool: slimPolicy('strict-pool', strictPoolReport),
    cheapest: slimPolicy('cheapest', cheapestReport),
    hold_all: slimPolicy('hold-all', holdAllReport),
    tune_weight_table: tuneTableEntries,
    tune_weights_journal: {
      state: tuneWeights.state,
      truncated: tuneWeights.truncated,
      proposals: tuneWeights.proposals,
      malformed: tuneWeights.malformed,
    },
  };

  return {
    schema: WEIGHT_REPLAY_SCHEMA,
    at: new Date(nowMs).toISOString(),
    evidence_sha: sha256Hex(JSON.stringify(evidence)),
    ledger: { state: read.state, path: read.path, truncated: read.truncated },
    sources,
    truncated_sources: truncatedFlags.filter(([, t]) => t).map(([k]) => k),
    dataset: {
      jobs: dataset.jobs.length,
      sha256: dataset.sha256,
      outcomes: computation.counts,
      unattributed: computation.unattributed,
    },
    proposals: {
      groups: proposals.proposals.length,
      proposed: proposals.proposals.filter((p) => p.status === 'proposed').length,
      refused: proposals.proposals.filter((p) => p.status === 'refused').length,
      known_outcomes: proposals.known_outcomes,
      unknown_outcomes: proposals.unknown_outcomes,
      unclassified_outcomes: proposals.unclassified_outcomes,
      weight_table: weightTableRows,
    },
    policies: {
      weights: slimPolicy('weights', weightsReport),
      logged: slimPolicy('logged', loggedReport),
      tune_weights: tuneWeightsReport === null ? null : slimPolicy('tune-weights', tuneWeightsReport),
      strict_pool: slimPolicy('strict-pool', strictPoolReport),
      cheapest: slimPolicy('cheapest', cheapestReport),
      hold_all: slimPolicy('hold-all', holdAllReport),
    },
    tune_weights: {
      journal: { state: tuneWeights.state, truncated: tuneWeights.truncated },
      proposals: tuneWeights.proposals,
      malformed: tuneWeights.malformed,
      weight_table: tuneTableEntries,
    },
    bootstrap: { seed: weightsReport.bootstrap.seed, resamples: weightsReport.bootstrap.resamples },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isMetricReport(value: unknown): boolean {
  const m = asRecord(value);
  return m !== undefined
    && (m['value'] === null || (typeof m['value'] === 'number' && Number.isFinite(m['value'])))
    && (m['n'] === undefined || Number.isSafeInteger(m['n']));
}

function isPolicySlice(value: unknown): boolean {
  const s = asRecord(value);
  return s !== undefined
    && typeof s['name'] === 'string'
    && asRecord(s['coverage']) !== undefined
    && isMetricReport(s['mergeRate'])
    && isMetricReport(s['costPerMergedPrUsd'])
    && isMetricReport(s['tokensPerMergedPr'])
    && isMetricReport(s['wallTimeMsMean']);
}

/**
 * Strict-enough structural check of one journal row: schema, a parseable
 * `at`, a non-empty evidence_sha, a sane dataset count/hash and both policy
 * slices with their metric reports. Anything else is torn or foreign
 * evidence — rejected whole, never partially trusted.
 */
export function parseWeightReplayRow(value: unknown): WeightReplayRow | null {
  const row = asRecord(value);
  if (row === undefined || row['schema'] !== WEIGHT_REPLAY_SCHEMA) return null;
  const at = row['at'];
  if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) return null;
  const evidenceSha = row['evidence_sha'];
  if (typeof evidenceSha !== 'string' || evidenceSha === '') return null;
  const dataset = asRecord(row['dataset']);
  if (dataset === undefined
    || !Number.isSafeInteger(dataset['jobs']) || (dataset['jobs'] as number) < 0
    || typeof dataset['sha256'] !== 'string' || dataset['sha256'] === '') return null;
  const policies = asRecord(row['policies']);
  if (policies === undefined || !isPolicySlice(policies['weights']) || !isPolicySlice(policies['logged'])) return null;
  // Rows written before the tune-weights slice lack the key; new rows
  // carry a policy slice or an explicit null. Anything else is drift.
  const tuneSlice = policies['tune_weights'];
  if (tuneSlice !== undefined && tuneSlice !== null && !isPolicySlice(tuneSlice)) return null;
  // Same tolerance for the strict-pool slice: pre-field rows lack the
  // key, new rows always carry a policy slice.
  const strictSlice = policies['strict_pool'];
  if (strictSlice !== undefined && strictSlice !== null && !isPolicySlice(strictSlice)) return null;
  // Same tolerance for the cheapest and hold-all slices: rows written
  // before either field existed lack the key; new rows always carry a
  // policy slice.
  const cheapestSlice = policies['cheapest'];
  if (cheapestSlice !== undefined && cheapestSlice !== null && !isPolicySlice(cheapestSlice)) return null;
  const holdAllSlice = policies['hold_all'];
  if (holdAllSlice !== undefined && holdAllSlice !== null && !isPolicySlice(holdAllSlice)) return null;
  // The tune-journal block is evidence detail the validator reads
  // tolerantly — absent or null stays absent, a present non-record is drift.
  const tuneBlock = row['tune_weights'];
  if (tuneBlock !== undefined && tuneBlock !== null && asRecord(tuneBlock) === undefined) return null;
  return value as WeightReplayRow;
}

/**
 * Scan journal tail text newest-first for the latest parseable
 * weight-replay row. `invalidRows` counts lines newer than that row that
 * failed to parse — torn or foreign appends the reader refused. Lines
 * older than the newest valid row are not inspected.
 */
export function scanWeightReplayTail(text: string): { row: WeightReplayRow | null; invalidRows: number } {
  const lines = text.split('\n');
  let invalidRows = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalidRows += 1;
      continue;
    }
    const row = parseWeightReplayRow(value);
    if (row === null) {
      invalidRows += 1;
      continue;
    }
    return { row, invalidRows };
  }
  return { row: null, invalidRows };
}

export interface WeightReplaySyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling syncs). */
  runsDir?: string;
  /** ASHLR home root for the side-ledger reads readRouterOutcomes resolves internally. */
  ashlarDir?: string;
  now?: () => number;
  signal?: AbortSignal;
  /** Injected outcome read; defaults to the live bounded readRouterOutcomes fold. */
  readOutcomes?: (opts: { runsDir?: string; ashlarDir?: string }) => Promise<RouterOutcomeRead>;
  /** Injected tune-weights journal read; defaults to the live bounded readTuneWeightTable fold. */
  readTuneWeights?: (opts: { runsDir?: string }) => Promise<TuneWeightTableRead>;
  /** Injected journal tail text; skips the dedup read when set. */
  journalText?: string;
}

export interface WeightReplaySyncResult {
  /**
   * 'ok' — a row was appended now or the evidence was already recorded;
   * 'unavailable' — the jobs ledger was not read ('missing', 'unreadable',
   * 'not-file', 'too-large'), so there is no honest fold to replay;
   * 'ledger-blocked' — the replay computed but the journal cannot be read,
   * so dedup is unverifiable and nothing was appended; 'skipped' — the
   * abort signal fired before the append; 'error' — an unexpected failure
   * (reported, never thrown).
   */
  state: 'ok' | 'unavailable' | 'ledger-blocked' | 'skipped' | 'error';
  /** readRouterOutcomes state behind the fold; 'not-read' when the pass never reached it. */
  ledgerState: RouterOutcomeRead['state'] | 'not-read';
  /** Journal tail read state behind dedup; 'not-read' when the pass never reached it. */
  journalState: LedgerTailRead['state'] | 'not-read';
  /** True when the journal tail dropped older bytes — dedup still covers the newest row. */
  journalTruncated: boolean;
  /** Dataset job count on the computed row; null when none was built. */
  datasetJobs: number | null;
  /** The computed row's dedup hash; null when none was built. */
  evidenceSha: string | null;
  /**
   * Per-side-source join states the computed row reported
   * (WeightReplaySourceName keys, the row's own `sources` spelling) —
   * which evidence actually reached the replay fold this pass, with
   * each bounded tail's truncation flag. Absent when the pass never
   * built a row: unknown stays unknown, never a guessed all-read map.
   */
  sources?: Partial<Record<WeightReplaySourceName, WeightReplaySourceRead>>;
  /** Rows appended this pass (0 or 1). */
  appended: number;
  /** True when the newest journal row already carried this evidence hash. */
  duplicate: boolean;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

function syncResult(
  state: WeightReplaySyncResult['state'],
  over: Partial<WeightReplaySyncResult> = {},
): WeightReplaySyncResult {
  return {
    state,
    ledgerState: 'not-read',
    journalState: 'not-read',
    journalTruncated: false,
    datasetJobs: null,
    evidenceSha: null,
    appended: 0,
    duplicate: false,
    ...over,
  };
}

/**
 * Replay the learned weight table, the recorded tune-weights journal
 * table and the complete builtin policy suite over the live outcome
 * fold, then journal the comparison. Runs inside the daemon's
 * weight-replay-sync off-tick
 * job on the self-improvement cadence; safe to call any time. Never
 * throws: source problems come back as state.
 */
export async function syncWeightReplay(opts: WeightReplaySyncOptions = {}): Promise<WeightReplaySyncResult> {
  const nowMs = (opts.now ?? Date.now)();
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const journalPath = join(runsDir, WEIGHT_REPLAY_JOURNAL_RELATIVE);
  try {
    const readOutcomes = opts.readOutcomes ?? ((o: { runsDir?: string; ashlarDir?: string }) => readRouterOutcomes(o));
    const read = await readOutcomes({
      runsDir,
      ...(opts.ashlarDir !== undefined ? { ashlarDir: opts.ashlarDir } : {}),
    });
    if (read.state !== 'read') {
      return syncResult('unavailable', { ledgerState: read.state });
    }
    if (opts.signal?.aborted) {
      return syncResult('skipped', { ledgerState: read.state });
    }
    // The recorded tune-weights journal is advisory context like the
    // outcome fold's side ledgers: a read failure degrades to an
    // 'unreadable' block on the row, never to a failed pass — the
    // weight-proposals and logged slices remain honest evidence.
    const readTuneWeights = opts.readTuneWeights
      ?? ((o: { runsDir?: string }) => readTuneWeightTable(o.runsDir));
    const tuneWeights: TuneWeightReplayInput = await readTuneWeights({ runsDir })
      .catch((): TuneWeightTableRead => ({
        state: 'unreadable', path: '', weights: new Map(),
        proposals: 0, malformed: 0, truncated: false,
      }));
    const row = buildWeightReplayRow(read, nowMs, tuneWeights);
    const computed = {
      ledgerState: read.state,
      datasetJobs: row.dataset.jobs,
      evidenceSha: row.evidence_sha,
      // The row's own per-source join evidence, projected typed — the
      // pass journal classifies adverse reads from exactly what the
      // recorded row reported, never a second derivation.
      sources: weightReplaySourceReads(row.sources, row.truncated_sources),
    };

    // The journal gates the append: without a readable tail the newest
    // row's evidence hash is unverifiable, so an unreadable or non-file
    // journal skips recording. 'missing' is a clean empty ledger.
    const journal: LedgerTailRead = opts.journalText !== undefined
      ? { state: 'read', text: opts.journalText, truncated: false }
      : await readLedgerTail(journalPath, WEIGHT_REPLAY_TAIL_BYTES);
    if (journal.state !== 'read' && journal.state !== 'missing') {
      return syncResult('ledger-blocked', { ...computed, journalState: journal.state });
    }
    const journalState = journal.state;
    const journalTruncated = journal.state === 'read' && journal.truncated;
    if (journal.state === 'read') {
      const { row: latest } = scanWeightReplayTail(journal.text);
      if (latest !== null && latest.evidence_sha === row.evidence_sha) {
        return syncResult('ok', { ...computed, journalState, journalTruncated, duplicate: true });
      }
    }
    if (opts.signal?.aborted) {
      return syncResult('skipped', { ...computed, journalState, journalTruncated });
    }
    await appendLedgerLine(journalPath, JSON.stringify(row), 'weight-replay row must be a JSON object');
    return syncResult('ok', { ...computed, journalState, journalTruncated, appended: 1 });
  } catch (err) {
    return syncResult('error', { error: err instanceof Error ? err.message : String(err) });
  }
}

export interface WeightReplayJournalRead {
  /** Journal tail read state; 'missing' when no file exists yet. */
  state: LedgerTailRead['state'];
  path: string;
  /** True when the retained tail dropped older bytes. */
  truncated: boolean;
  /** Newest parseable router.weight-replay.v1 row; null when none exists. */
  row: WeightReplayRow | null;
  /** Lines newer than the latest valid row that failed validation. */
  invalidRows: number;
}

/**
 * Bounded tail read of `<runs>/metrics/router-weight-replay.jsonl` for
 * `phm fleet router-weights`. Never throws; a missing or unreadable
 * journal reports its state with row null.
 */
export async function readLatestWeightReplay(
  opts: { runsDir?: string; journalText?: string } = {},
): Promise<WeightReplayJournalRead> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  const path = join(runsDir, WEIGHT_REPLAY_JOURNAL_RELATIVE);
  const ledger: LedgerTailRead = opts.journalText !== undefined
    ? { state: 'read', text: opts.journalText, truncated: false }
    : await readLedgerTail(path, WEIGHT_REPLAY_TAIL_BYTES);
  if (ledger.state !== 'read') {
    return { state: ledger.state, path, truncated: false, row: null, invalidRows: 0 };
  }
  const { row, invalidRows } = scanWeightReplayTail(ledger.text);
  return { state: 'read', path, truncated: ledger.truncated, row, invalidRows };
}
