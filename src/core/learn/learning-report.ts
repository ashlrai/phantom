/**
 * learn/learning-report.ts — the harness learning state as a read-only report.
 *
 * `readHarnessLearning` composes the same projection GET /api/verse/learning
 * serves — buildLearningState (active version, canary, version history,
 * experiments, open hypotheses) with the per-version dispatch outcomes
 * readHarnessOutcomes folds out of the fleet runtime journal — plus the one
 * fact the wire shape cannot carry: whether the stored registry actually
 * read. `phm improve learning` renders it, so an agent working through the
 * CLI sees exactly what the Growth panel sees instead of only the Verse web
 * surface. Nothing here writes, attests or dispatches.
 *
 * Honesty rule: unknown stays unknown — an unmeasured lift, an absent median
 * cost and an unreadable store all render as `?`/a warning, never as zero.
 */
import { buildLearningState, harnessStatePath, harnessStoreHealth } from './harness-registry.js';
import { readHarnessOutcomes } from './harness-outcomes.js';
import type {
  ExperimentResultV1,
  HarnessOutcomeRowV1,
  HarnessVersion,
  LearningStateV1,
} from './harness-types.js';

export interface HarnessLearningReport {
  /** The LearningStateV1 projection — identical to what GET /api/verse/learning returns. */
  state: LearningStateV1;
  /**
   * `ok: false` means the store file exists but is not a state this build
   * wrote; `state` then shows the baseline collapse loadHarnessState()
   * returns for every read path, NOT the real registry. The report says so
   * rather than letting "baseline in force" pose as the fleet's learning
   * history.
   */
  store: { ok: true } | { ok: false; reason: string };
}

export interface ReadHarnessLearningDeps {
  /** Journal fold override (tests); defaults to the real bounded journal read. */
  readOutcomes?: (now: Date) => Promise<LearningStateV1['outcomes']>;
}

/**
 * The learning state plus outcomes, off the request path. Total: the store
 * read collapses unreadable to baseline (surfaced via `store`), the journal
 * fold degrades to an empty projection, and `store` carries the health the
 * collapse hides.
 */
export async function readHarnessLearning(
  now: Date = new Date(),
  deps: ReadHarnessLearningDeps = {},
): Promise<HarnessLearningReport> {
  const readOutcomes = deps.readOutcomes ?? ((d: Date) => readHarnessOutcomes(d));
  const outcomes = await readOutcomes(now);
  return {
    state: { ...buildLearningState(now), outcomes },
    store: harnessStoreHealth(),
  };
}

// ---------------------------------------------------------------------------
// Text report (`phm improve learning`)
// ---------------------------------------------------------------------------

/** Rows one report section shows before summarizing the remainder. */
export const HARNESS_LEARNING_LINES_DEFAULT_LIMIT = 20;
const HARNESS_LEARNING_LINES_HARD_MAX = 200;
/** One-line cap for untrusted model text (statements, reasons, rollback notes). */
const HARNESS_LEARNING_TEXT_CHARS = 140;

export interface HarnessLearningLinesOptions {
  /** Most rows each of versions / experiments / hypotheses / outcomes shows (default 20, hard-capped). */
  limit?: number;
}

function oneLine(text: string, max = HARNESS_LEARNING_TEXT_CHARS): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** A 0–1 rate as a percent; null stays `?`, never 0%. */
function ratePct(rate: number | null): string {
  return rate === null ? '?' : `${(rate * 100).toFixed(1)}%`;
}

/** Percentage points (experiment lift) with an explicit sign. */
function points(n: number): string {
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}pp`;
}

function usd(v: number | null): string {
  return v === null ? '?' : `$${v.toFixed(2)}`;
}

/** Median wall time as a compact duration; null stays `?`. */
function wallText(ms: number | null): string {
  if (ms === null) return '?';
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  const hours = ms / 3_600_000;
  return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`;
}

function versionText(v: HarnessVersion): string {
  const bits = [`${v.id} seq=${v.seq} ${v.status}`];
  if (v.parentId !== null) bits.push(`parent=${v.parentId}`);
  bits.push(`src=${v.source.kind}${v.source.hypothesisId !== null ? `:${v.source.hypothesisId}` : ''}`);
  if (v.experimentId !== null) bits.push(`exp=${v.experimentId}`);
  bits.push(`created=${v.createdAt}`);
  if (v.adoptedAt !== null) bits.push(`adopted=${v.adoptedAt}`);
  if (v.canaryUntil !== null) bits.push(`canaryUntil=${v.canaryUntil}`);
  if (v.rolledBackAt !== null) {
    bits.push(`rolledBack=${v.rolledBackAt}${v.rollbackReason !== null ? ` (${oneLine(v.rollbackReason, 80)})` : ''}`);
  }
  bits.push(`digest=${v.configDigest.slice(0, 12)}`);
  return bits.join(' ');
}

function experimentLines(e: ExperimentResultV1): string[] {
  const head = [`${e.id} ${e.status}${e.verdict !== null ? ` verdict=${e.verdict}` : ''} ${e.baseVersionId}→${e.candidateVersionId}`];
  if (e.hypothesisId !== null) head.push(`hyp=${e.hypothesisId}`);
  head.push(`taskSet=${e.taskSet.id}:${e.taskSet.digest.slice(0, 8)}`);
  const stats = [
    `pairs=${e.pairs} w=${e.wins} l=${e.losses} t=${e.ties}`,
    e.lift === null
      ? 'lift=?'
      : `lift=${points(e.lift.mean)} ci[${points(e.lift.ciLow)},${points(e.lift.ciHigh)}]`,
    `refuseRegression=${e.refuseRegression === null ? '?' : e.refuseRegression ? 'yes' : 'no'}`,
    `claimedChangeNoneMadeDelta=${e.claimedChangeNoneMadeDelta === null ? '?' : e.claimedChangeNoneMadeDelta}`,
    `costDeltaPct=${e.costDeltaPct === null ? '?' : `${e.costDeltaPct >= 0 ? '+' : ''}${e.costDeltaPct.toFixed(1)}%`}`,
  ];
  const lines = [`  ${[...head, ...stats].join(' ')}`];
  if (e.reasons.length > 0) lines.push(`    reasons: ${oneLine(e.reasons.join(' · '))}`);
  return lines;
}

function hypothesisLines(h: LearningStateV1['hypotheses'][number]): string[] {
  const patchKeys = Object.keys(h.patch).sort().join(',') || 'none';
  const bits = [
    `${h.id} src=${h.source.kind}${h.source.ref !== null ? `:${h.source.ref}` : ''} target=${h.target}`,
    `patch=${patchKeys}`,
    `metric=${h.metric}`,
    `Δ=${h.predictedDelta >= 0 ? '+' : ''}${h.predictedDelta}`,
    `created=${h.createdAt}`,
  ];
  return [`  ${bits.join(' ')}`, `    ${oneLine(h.statement)}`];
}

function outcomeText(row: HarnessOutcomeRowV1): string {
  const version = row.versionId === null ? 'baseline' : row.versionId;
  return `  ${version} dispatches=${row.dispatches} merges=${row.merges} mergeRate=${ratePct(row.mergeRate)} medianCost=${usd(row.medianCostUsd)} medianWall=${wallText(row.medianWallMs)}`;
}

function capped<T>(rows: readonly T[], limit: number): { shown: readonly T[]; rest: number } {
  return rows.length > limit ? { shown: rows.slice(0, limit), rest: rows.length - limit } : { shown: rows, rest: 0 };
}

/**
 * Render a HarnessLearningReport as human-readable lines — the same
 * LearningStateV1 projection GET /api/verse/learning serves, for
 * `phm improve learning`. Pure: no I/O, no clock. Absent evidence stays
 * absent — an unmeasured lift prints `lift=?`, a version with no priced
 * dispatch prints `medianCost=?`, and an unreadable store prints a warning
 * instead of letting the baseline collapse pose as the real registry.
 */
export function harnessLearningLines(report: HarnessLearningReport, opts: HarnessLearningLinesOptions = {}): string[] {
  const limit = Math.max(1, Math.min(opts.limit ?? HARNESS_LEARNING_LINES_DEFAULT_LIMIT, HARNESS_LEARNING_LINES_HARD_MAX));
  const state = report.state;
  const lines: string[] = [];
  lines.push(`harness learning — generated ${state.generatedAt}`);
  lines.push(report.store.ok
    ? `store ${harnessStatePath()} ok`
    : `store ${harnessStatePath()} unreadable: ${report.store.reason} — the baseline collapse is shown, not the real registry`);

  const active = state.active;
  lines.push(active === null
    ? 'active: none — the baseline defaults are in force'
    : `active: ${versionText(active)}`);

  const canary = state.canary;
  if (canary !== null) {
    lines.push(`canary: ${canary.versionId} until=${canary.until} baseline=${ratePct(canary.baselinePassRate)} se=${canary.baselineStandardError === null ? '?' : `${(canary.baselineStandardError * 100).toFixed(1)}pp`} current=${ratePct(canary.currentPassRate)} runs=${canary.runs}`);
  }

  const versions = capped(state.versions, limit);
  lines.push(`versions (${state.versions.length}${versions.rest > 0 ? `, showing ${versions.shown.length}` : ''}):`);
  for (const v of versions.shown) lines.push(`  ${versionText(v)}`);
  if (versions.rest > 0) lines.push(`  … ${versions.rest} more (raise --limit or --json)`);

  const experiments = capped(state.experiments, limit);
  lines.push(`experiments (${state.experiments.length}${experiments.rest > 0 ? `, showing ${experiments.shown.length}` : ''}):`);
  for (const e of experiments.shown) lines.push(...experimentLines(e));
  if (experiments.rest > 0) lines.push(`  … ${experiments.rest} more (raise --limit or --json)`);

  const hypotheses = capped(state.hypotheses, limit);
  lines.push(`hypotheses (${state.hypotheses.length}${hypotheses.rest > 0 ? `, showing ${hypotheses.shown.length}` : ''}):`);
  for (const h of hypotheses.shown) lines.push(...hypothesisLines(h));
  if (hypotheses.rest > 0) lines.push(`  … ${hypotheses.rest} more (raise --limit or --json)`);

  const outcomes = state.outcomes;
  if (outcomes === undefined) {
    lines.push('outcomes: not joined (older server shape)');
  } else {
    const rows = capped(outcomes.rows, limit);
    lines.push(`outcomes (${outcomes.windowDays}d window${rows.rest > 0 ? `, showing ${rows.shown.length}` : ''}):`);
    for (const row of rows.shown) lines.push(outcomeText(row));
    if (rows.rest > 0) lines.push(`  … ${rows.rest} more (raise --limit or --json)`);
  }
  return lines;
}
