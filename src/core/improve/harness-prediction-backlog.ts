/**
 * Harness proposer calibration → self-improvement backlog items.
 *
 * The harness registry's self-modification track records, for every
 * experiment, BOTH a prediction and a measurement:
 *
 *   - HarnessHypothesis.predictedDelta (src/core/learn/harness-types.ts)
 *     — the proposer's claimed change "in the metric's units", written as
 *     a heuristic at proposal time and never revised: learn/propose.ts
 *     emits min(5, max(1, cluster.failures / 10)) percentage points for
 *     'local-eval.pass-rate', learn/tuning.ts emits a flat +10 pp for
 *     'local-eval.heldout.pass-rate', and Leader memos / manual entries
 *     carry whatever the author claimed.
 *   - ExperimentResultV1.lift.mean — the measured paired pass-rate lift
 *     of candidate over base in percentage points, computed by
 *     runNextExperiment once the pair count reaches the adoption gate's
 *     floor (src/core/learn/experiments.ts).
 *
 * The RSI strategy doc names the missing publication: "publish prediction
 * error". The sibling improve.experiment.v1 track got its report; this
 * track had none — predictedDelta was write-only evidence: shape-
 * validated on the way in, carried in experimentMeta, and never once
 * compared to the outcome it claimed to predict. A proposer whose deltas
 * are systematically over- or under-stated keeps feeding the same
 * miscalibrated magnitudes into experiment selection, adoption review
 * and any future proposer that reads its own track record, and nothing
 * ever said so.
 *
 * harnessPredictionBacklogItems folds the retained settled-experiment
 * record — state.experiments[] rows with status 'done' and a non-null
 * lift, joined through state.experimentMeta[id].hypothesis — into one
 * calibration tally and emits a single item when the predictions miss
 * the measurements by more than the bar:
 *
 *  - samples need a comparable prediction: the experiment finished ('done'
 *    — queued/running/cancelled/failed rows belong to the queue and
 *    ledger feeds, not to calibration), lift.mean is a finite number,
 *    experimentMeta still carries the hypothesis, the declared metric is
 *    one of the two recorded pass-rate ids (both are percentage points of
 *    pass rate, the same units lift.mean reports), predictedDelta is
 *    finite, and finishedAt parses. Everything else counts as 'unjoinable'
 *    — reported, never guessed.
 *  - done experiments whose lift never materialized (pairs under the gate
 *    floor) count as 'unmeasured' — no verdict-grade measurement exists,
 *    so there is nothing to score a prediction against.
 *  - The fold runs over the whole retained record, not a sliding window:
 *    the registry already bounds state.experiments (MAX_EXPERIMENTS) and
 *    prunes meta with its experiment, so the retained set IS the fleet's
 *    settled-experiment evidence. The item quotes the sample span so a
 *    stale record reads as stale.
 *  - The emit bar needs HARNESS_PREDICTION_MIN_SAMPLES settled,
 *    joinable experiments AND either a mean absolute miss of
 *    HARNESS_PREDICTION_MIN_ABS_ERROR_PP pp — the producers target
 *    single-digit-pp effects, so a typical miss that large means the
 *    predictions are less accurate than the effects they claim — or a
 *    systematic signed bias of HARNESS_PREDICTION_MIN_BIAS_PP pp, which
 *    per-experiment noise cannot fake across five or more samples.
 *  - Per-proposer-kind tallies (hypothesis.source.kind — the recorded
 *    'leader' | 'insight' | 'manual' vocabulary, 'unrecorded' for
 *    anything else) ride inside the prompt so the reader can see WHICH
 *    producer's heuristic is off; kinds under two samples are counted,
 *    not quoted.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. loadHarnessState is the registry's own total reader —
 *    an absent or unreadable store yields the empty state and no items
 *    (store degradation is the queue feed's item, not this one's).
 *  - The state file describes this install's fleet machinery and the
 *    rows carry no repo column, so items emit only when the backlog's
 *    repo name is the fleet's own.
 *  - Unknown stays unknown. Experiments and meta that fail the shape
 *    checks are skipped and counted, never guessed; unparseable stamps,
 *    non-finite numbers and unrecognized metric/kind/verdict values all
 *    degrade to 'unjoinable'/'unmeasured'/'unrecorded'.
 *  - Dedup is downstream. The item id hashes only the feed name and the
 *    repository, so a refresh re-derives the same id while the
 *    miscalibration persists and appendUserBacklogItems adds nothing;
 *    a recalibrated record simply stops re-adding.
 *  - The prompt quotes only recorded fields — counts, means, spans,
 *    verdict and source-kind mixes — never hypothesis statements,
 *    reasons or any free text, and keeps the usual no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import type { HarnessStateV1 } from '../learn/harness-registry.js';

/** Settled, joinable experiments one calibration read needs before a miss means anything. */
export const HARNESS_PREDICTION_MIN_SAMPLES = 5;
/** Mean |observed − predicted| in pp that counts as a miss… */
export const HARNESS_PREDICTION_MIN_ABS_ERROR_PP = 5;
/** …or a systematic signed bias in pp that per-experiment noise cannot fake at the sample floor. */
export const HARNESS_PREDICTION_MIN_BIAS_PP = 3;
/**
 * The hypothesis metric ids whose predictedDelta shares lift.mean's
 * units — percentage points of pass rate. Both recorded producers use
 * one of these; a hypothesis declaring any other metric has a prediction
 * in units this fold cannot compare and stays unjoinable.
 */
export const HARNESS_PREDICTION_PASS_RATE_METRICS: readonly string[] = [
  'local-eval.pass-rate',
  'local-eval.heldout.pass-rate',
];
const PASS_RATE_METRICS = new Set(HARNESS_PREDICTION_PASS_RATE_METRICS);
/** Backlog title cap mirrored from validBacklogItem. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the state file describes this install's harness. */
const FLEET_REPO_NAME = 'phantom';
/** The repository name both vocabularies record: the last path segment, lowercased. */
const fleetRepoName = (repo: string): string =>
  (repo.split('/').pop() ?? repo).trim().toLowerCase();
/** The recorded hypothesis.source.kind vocabulary (HarnessHypothesis.source.kind). */
const SOURCE_KINDS = new Set(['leader', 'insight', 'manual']);
/** The recorded experiment verdict vocabulary (ExperimentVerdict). */
const VERDICTS = new Set(['adopt', 'reject', 'inconclusive']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const finiteNumber = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export interface HarnessPredictionItemsOptions {
  /** Backlog target in owner/name form; the state file describes the fleet repo only. */
  repo: string;
  /** Harness-state reader override (tests); default the registry's loadHarnessState via lazy import. */
  loadHarnessState?: () => HarnessStateV1;
}

/** One settled experiment whose prediction and measurement both validated. */
export interface HarnessPredictionSample {
  experimentId: string;
  finishedAtMs: number;
  /** hypothesis.source.kind — 'leader' | 'insight' | 'manual' | 'unrecorded'. */
  sourceKind: string;
  predictedDelta: number;
  /** lift.mean — measured paired pass-rate lift in pp. */
  observedLift: number;
  /** observedLift − predictedDelta, in pp (positive = under-predicted). */
  error: number;
  absError: number;
  /** (ciHigh − ciLow) / 2 when both bounds are finite, else null. */
  ciHalfWidth: number | null;
  /** The experiment verdict, or 'unrecorded' when absent/unrecognized. */
  verdict: string;
}

/** Per-proposer-kind sub-tally (kinds under two samples are counted, never quoted). */
export interface HarnessPredictionSourceTally {
  samples: number;
  sumError: number;
  sumAbsError: number;
}

/** The fold's aggregate over the retained settled-experiment record. */
export interface HarnessPredictionTally {
  samples: number;
  /** Done experiments whose lift never materialized — nothing to score against. */
  unmeasured: number;
  /** Done experiments with a lift but no comparable prediction. */
  unjoinable: number;
  sumPredicted: number;
  sumObserved: number;
  sumError: number;
  sumAbsError: number;
  sumCiHalfWidth: number;
  /** Samples whose lift carried both finite CI bounds. */
  ciMeasured: number;
  firstMs: number;
  lastMs: number;
  verdicts: Map<string, number>;
  bySource: Map<string, HarnessPredictionSourceTally>;
}

export interface HarnessPredictionFold {
  samples: HarnessPredictionSample[];
  tally: HarnessPredictionTally;
}

const newTally = (): HarnessPredictionTally => ({
  samples: 0,
  unmeasured: 0,
  unjoinable: 0,
  sumPredicted: 0,
  sumObserved: 0,
  sumError: 0,
  sumAbsError: 0,
  sumCiHalfWidth: 0,
  ciMeasured: 0,
  firstMs: Number.POSITIVE_INFINITY,
  lastMs: Number.NEGATIVE_INFINITY,
  verdicts: new Map(),
  bySource: new Map(),
});

const sourceKindOf = (hypothesis: Record<string, unknown>): string => {
  const source = hypothesis['source'];
  const kind = isRecord(source) ? source['kind'] : null;
  return typeof kind === 'string' && SOURCE_KINDS.has(kind) ? kind : 'unrecorded';
};

/**
 * Pure: fold the retained settled-experiment record into calibration
 * samples and their aggregate tally. Total over corrupt input — every
 * field the fold relies on is shape-checked, and anything that fails is
 * skipped and counted, never guessed.
 */
export function foldHarnessPredictions(state: HarnessStateV1 | null): HarnessPredictionFold {
  const samples: HarnessPredictionSample[] = [];
  const tally = newTally();
  if (state === null || !Array.isArray(state.experiments)) return { samples, tally };
  const meta: Record<string, unknown> = isRecord(state.experimentMeta) ? state.experimentMeta : {};
  for (const raw of state.experiments) {
    if (!isRecord(raw) || raw['status'] !== 'done') continue;
    const lift = isRecord(raw['lift']) ? raw['lift'] : null;
    const observedLift = lift === null ? null : finiteNumber(lift['mean']);
    if (observedLift === null) {
      tally.unmeasured += 1;
      continue;
    }
    const experimentId = typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : null;
    const finishedAtMs = typeof raw['finishedAt'] === 'string' ? Date.parse(raw['finishedAt']) : NaN;
    const metaEntry = experimentId === null ? null : meta[experimentId];
    const hypothesisRaw = isRecord(metaEntry) ? metaEntry['hypothesis'] : null;
    const hypothesis = isRecord(hypothesisRaw) ? hypothesisRaw : null;
    const predictedDelta = hypothesis === null ? null : finiteNumber(hypothesis['predictedDelta']);
    const metric = hypothesis === null ? null : hypothesis['metric'];
    if (
      experimentId === null
      || hypothesis === null
      || predictedDelta === null
      || typeof metric !== 'string'
      || !PASS_RATE_METRICS.has(metric)
      || !Number.isFinite(finishedAtMs)
    ) {
      tally.unjoinable += 1;
      continue;
    }
    const ciLow = lift === null ? null : finiteNumber(lift['ciLow']);
    const ciHigh = lift === null ? null : finiteNumber(lift['ciHigh']);
    const ciHalfWidth = ciLow !== null && ciHigh !== null ? (ciHigh - ciLow) / 2 : null;
    const rawVerdict = raw['verdict'];
    const verdict = typeof rawVerdict === 'string' && VERDICTS.has(rawVerdict) ? rawVerdict : 'unrecorded';
    const sourceKind = sourceKindOf(hypothesis);
    const error = observedLift - predictedDelta;
    const absError = Math.abs(error);
    samples.push({
      experimentId,
      finishedAtMs,
      sourceKind,
      predictedDelta,
      observedLift,
      error,
      absError,
      ciHalfWidth,
      verdict,
    });
    tally.samples += 1;
    tally.sumPredicted += predictedDelta;
    tally.sumObserved += observedLift;
    tally.sumError += error;
    tally.sumAbsError += absError;
    if (ciHalfWidth !== null) {
      tally.sumCiHalfWidth += ciHalfWidth;
      tally.ciMeasured += 1;
    }
    tally.firstMs = Math.min(tally.firstMs, finishedAtMs);
    tally.lastMs = Math.max(tally.lastMs, finishedAtMs);
    tally.verdicts.set(verdict, (tally.verdicts.get(verdict) ?? 0) + 1);
    const src = tally.bySource.get(sourceKind) ?? { samples: 0, sumError: 0, sumAbsError: 0 };
    src.samples += 1;
    src.sumError += error;
    src.sumAbsError += absError;
    tally.bySource.set(sourceKind, src);
  }
  return { samples, tally };
}

const meanError = (t: HarnessPredictionTally): number => (t.samples > 0 ? t.sumError / t.samples : 0);
const meanAbsError = (t: HarnessPredictionTally): number => (t.samples > 0 ? t.sumAbsError / t.samples : 0);
const meanCiHalfWidth = (t: HarnessPredictionTally): number | null =>
  t.ciMeasured > 0 ? t.sumCiHalfWidth / t.ciMeasured : null;

const meetsBar = (t: HarnessPredictionTally): boolean =>
  t.samples >= HARNESS_PREDICTION_MIN_SAMPLES
  && (meanAbsError(t) >= HARNESS_PREDICTION_MIN_ABS_ERROR_PP
    || Math.abs(meanError(t)) >= HARNESS_PREDICTION_MIN_BIAS_PP);

const pp = (value: number): string => `${value >= 0 ? '+' : ''}${value.toFixed(1)} pp`;
const magnitude = (value: number): string => `${value.toFixed(1)} pp`;

const dayStamp = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const spanDays = (first: number, last: number): number =>
  Math.max(1, Math.round((last - first) / 86_400_000));

const NO_CHANGE = 'If the retained record has since been diluted by better-calibrated experiments, a producer\'s predictedDelta heuristic was already recalibrated and the old misses simply have not aged out of the state file, the record\'s misses trace to a deliberate ended intervention, or the cause is owner-only — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is ~/.ashlr/learn/harness/state.json — the harness registry\'s own state file, read through loadHarnessState (src/core/learn/harness-registry.ts), the same total reader the learning API and the sibling harness feeds use. Each settled experiment\'s prediction lives in experimentMeta[id].hypothesis (HarnessHypothesis.predictedDelta, "predicted change, in the metric\'s units") and its measurement in experiments[].lift.mean (ExperimentLift, "paired pass-rate lift of candidate over base, in percentage points") — both shapes frozen in src/core/learn/harness-types.ts. The predictions are proposal-time heuristics, never revised: learn/propose.ts writes min(5, max(1, cluster.failures / 10)) for \'local-eval.pass-rate\', learn/tuning.ts writes a flat +10 for \'local-eval.heldout.pass-rate\', and Leader memos / manual entries carry author claims. Until this feed no reader ever joined the two columns — the authority-ledger feed folds only terminal lifecycle rows, the queue feed only non-terminal starvation, the outcome feed only post-adoption production results — so predictedDelta was recorded and never scored.';

/** Kinds worth quoting inside the prompt — two or more samples only. */
const QUOTED_SOURCE_KINDS = 4;

function sourceBreakdown(tally: HarnessPredictionTally): string {
  const entries = [...tally.bySource.entries()]
    .filter(([, s]) => s.samples >= 2)
    .sort((a, b) => b[1].samples - a[1].samples)
    .slice(0, QUOTED_SOURCE_KINDS);
  if (entries.length === 0) return 'No proposer kind reached two samples, so no per-kind split is quoted.';
  const parts = entries.map(([kind, s]) => {
    const n = s.samples;
    return `${kind} (n=${n}, mean error ${pp(s.sumError / n)}, mean |error| ${magnitude(s.sumAbsError / n)})`;
  });
  const rest = tally.samples - entries.reduce((acc, [, s]) => acc + s.samples, 0);
  const tail = rest > 0 ? `; ${rest} further sample(s) sit in kinds below the two-sample quoting bar` : '';
  return `Per recorded proposer kind (hypothesis.source.kind): ${parts.join('; ')}${tail}.`;
}

function verdictMix(tally: HarnessPredictionTally): string {
  const order = ['adopt', 'reject', 'inconclusive', 'unrecorded'];
  const parts = order
    .filter((v) => (tally.verdicts.get(v) ?? 0) > 0)
    .map((v) => `${v} ${tally.verdicts.get(v)}`);
  return parts.length > 0 ? parts.join(', ') : 'none recorded';
}

function makeItem(tally: HarnessPredictionTally, repo: string): CloudBacklogItem {
  const n = tally.samples;
  const err = meanError(tally);
  const absErr = meanAbsError(tally);
  const ci = meanCiHalfWidth(tally);
  const direction = err > 0 ? 'under-predicting' : err < 0 ? 'over-predicting' : 'scattering around';
  const title = `Harness experiment predictions keep missing measured lift — proposers ${direction} by ~${Math.abs(err).toFixed(1)} pp on average`;
  const prompt = [
    `Phantom's self-improvement harness — the config-only track that versions prompt overlays, effort, sampling, routing weights and skills and A/B-tests each candidate on held-out tasks — keeps recording experiment predictions that miss the measured outcome.`,
    '',
    `Across the ${n} settled experiments retained in the harness state file (status 'done' with a measured lift, finished ${dayStamp(tally.firstMs)} → ${dayStamp(tally.lastMs)}, a ${spanDays(tally.firstMs, tally.lastMs)}-day span), the proposers predicted a mean ${pp(tally.sumPredicted / n)} change while the paired eval measured a mean ${pp(tally.sumObserved / n)} lift. Mean signed error ${pp(err)} (positive = the measurement beat the prediction, i.e. under-predicted; negative = over-predicted); mean absolute miss ${magnitude(absErr)}. ${ci === null ? 'No sample carried both finite CI bounds, so measurement precision is unrecorded.' : `The mean 95% CI half-width is ${magnitude(ci)} — context for how much of the miss is eval noise versus proposer error.`} Verdict mix: ${verdictMix(tally)}.`,
    '',
    sourceBreakdown(tally),
    '',
    `The same record also holds ${tally.unmeasured} done experiment(s) whose lift never materialized (under the pair gate — nothing to score) and ${tally.unjoinable} done experiment(s) with a lift but no comparable prediction (hypothesis meta pruned, a non-pass-rate metric, a non-finite predictedDelta or an unparseable finish stamp) — counted, never guessed.`,
    '',
    EVIDENCE,
    '',
    `The miss means the magnitudes feeding this track's decisions are wrong even where the direction is right: predictedDelta is a proposal-time heuristic that experiment selection, adoption review and any future proposer reading its own track record all consume as if it meant something. Recalibrate the producers' predictedDelta heuristics against this measured record — learn/propose.ts's failures-per-cluster curve, learn/tuning.ts's flat +10 pp, and whatever Leader memos and manual entries claim — or stop emitting a predictedDelta where no honest estimate exists, since a missing prediction is honest and a wrong one is not. Check the comparability assumptions too: both recorded metric ids are pass rates in percentage points while lift.mean is measured on the held-out task set specifically, and at the adoption gate's 8-pair floor the CI half-width can be several pp — if the eval cannot resolve the predicted effects, the fix may be eval power or prediction precision rather than the verdicts themselves. Verify against the live shape first: read state.experiments and state.experimentMeta in ~/.ashlr/learn/harness/state.json and recompute the same means this fold counted. Fix what lives in this repository — the producers' heuristics, the metric-id vocabulary or this feed — and keep ops-side scheduling, the pinned install and host state out of scope. ${NO_CHANGE}`,
  ].join('\n');
  return {
    id: `harness-prediction-${createHash('sha256').update(`harness-prediction:${repo.toLowerCase()}`).digest('hex').slice(0, 16)}`,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt,
    area: 'harness',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the harness track's proposer calibration. At most
 * one: the retained settled-experiment record either shows predictions
 * missing measurements by more than the bar or it does not. Total: any
 * state-read or fold failure yields no items rather than throwing into
 * discovery.
 */
export async function harnessPredictionBacklogItems(
  opts: HarnessPredictionItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    if (!CLOUD_REPO_PATTERN.test(repo)) return [];
    const load = opts.loadHarnessState ?? (await import('../learn/harness-registry.js')).loadHarnessState;
    const state = load();
    const { tally } = foldHarnessPredictions(state);
    if (!meetsBar(tally)) return [];
    return [makeItem(tally, repo)];
  } catch {
    return [];
  }
}
