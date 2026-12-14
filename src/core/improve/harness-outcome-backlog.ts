/**
 * Harness production outcomes → self-improvement backlog items.
 *
 * Phantom's self-modification track versions the fleet's harness config —
 * prompt overlays, effort, sampling, routing weights and enabled skills —
 * behind learn/harness-registry.ts: a candidate earns adoption only through
 * the held-out paired experiment and HARNESS_ADOPTION_GATE, then serves a
 * 48 h canary during which judgeCanary rolls it back the moment its live
 * pass rate falls below the recorded baseline minus one Agresti–Coull
 * standard error (passRateStandardError, CANARY_MIN_RUNS runs required).
 *
 * The canary's evidence stream does not stop at promotion — every G3
 * verification verdict still appends a {versionId, passed, at} row to the
 * registry's outcome ring through recordHarnessOutcome — but
 * judgeCanary returns 'none' the moment state.canary clears, so an
 * ADOPTED version's recorded outcomes are never judged again: a harness
 * that passed its canary and then slowly degraded in production keeps
 * accruing verdicts nobody reads.
 *
 * The second outcome view is learn/harness-outcomes.ts: projectHarnessOutcomes
 * folds fleet/runtime/runs.jsonl's dispatch and landing rows into a
 * per-version 30-day projection — dispatches, merges credited back to the
 * harness version that ran them (a revert clears the credit, a redispatch
 * inherits nothing), mergeRate, medianCostUsd and medianWallMs, with the
 * compiled baseline aggregated under versionId null over the same window.
 * readHarnessOutcomes is the only reader-facing entry and its single
 * consumer is the verse learning API (GET /api/verse/learning) — a
 * point-in-time surface nobody folds into backlog work, so a live harness
 * version whose production merges, cost or wall time regresses past the
 * canary's own horizon never became work.
 *
 * harnessOutcomeBacklogItems carries the same bounded read into
 * discoverBacklog, so `phm improve discover` and the scheduler's
 * autoDiscover queue it exactly like the sibling machinery feeds beside
 * it. Items emit only for versions the registry still records as
 * production-reached — status 'adopted' or 'canary' — because those are
 * the versions whose in-window outcomes describe live harness behavior;
 * 'candidate', 'rejected', 'rolled-back', 'baseline' and pruned or absent
 * versions' outcomes are history the experiment ledger and canary rollbacks
 * already judged.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. readHarnessOutcomes applies its own bounded tail reads to
 *    runs.jsonl and its rotated predecessor; loadHarnessState is the
 *    registry's own never-throwing private-file read. Nothing is written,
 *    no experiment is started or cancelled, and no network is touched.
 *  - Sample-gated evidence only. A version row counts only at
 *    HARNESS_OUTCOME_MIN_DISPATCHES recorded dispatches inside the
 *    projection window — the canary's own CANARY_MIN_RUNS evidence floor —
 *    so a handful of dispatches never reads as a rate. The baseline row
 *    must clear the same floor before it can anchor a comparison; without
 *    it only the absolute zero-merge cell can fire.
 *  - The materiality bars are the track's own. 'below-baseline' reuses the
 *    canary's decision rule shape — mergeRate below the baseline mergeRate
 *    minus one baseline standard error (passRateStandardError over the
 *    baseline's own merges/dispatches) — and 'cost-above-gate' and
 *    'wall-above-gate' reuse HARNESS_ADOPTION_GATE.maxCostIncreasePct, the
 *    +20% bound the adoption gate itself puts on the paired wall-time /
 *    cost delta (ExperimentResultV1.costDeltaPct). No invented margins;
 *    the wall cell alone adds the fleet's recorded merge-evidence floor
 *    (HARNESS_OUTCOME_MIN_WALL_MERGES) so a median over one or two merges
 *    never reads as a rate.
 *  - Zero merges is considered only for dispatches with a 72-hour observation
 *    opportunity. Within that cohort it emits when the dispatch floor
 *    is met unless the baseline row proves the whole fleet merged nothing
 *    in the window (then the merge pipeline, not the harness, owns the
 *    failure and this feed stays quiet).
 *  - Fleet machinery only: harness versions describe this install's own
 *    dispatch configuration, so items emit only for the fleet's repository
 *    ('phantom' last-segment match, the same rule the sibling feeds apply).
 *  - Dedup is downstream. The item id hashes the version id and cell kind —
 *    never the counts or timestamps — so a refresh re-derives the same id
 *    while the evidence persists, and a version that recovers or is rolled
 *    back simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing and the no-change
 *    escape: counts and medians are quoted only as recorded, the window is
 *    named, and the brief names the projection, the ledgers, the registry
 *    state file and the report surfaces with the honest alternatives —
 *    roll the version back through the sanctioned path, fix the attribution
 *    if the outcomes are misjoined, or report no-change when the version is
 *    already superseded or the window no longer reproduces.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readHarnessOutcomes } from '../learn/harness-outcomes.js';
import {
  CANARY_MIN_RUNS,
  loadHarnessState,
  passRateStandardError,
  type HarnessStateV1,
} from '../learn/harness-registry.js';
import {
  HARNESS_ADOPTION_GATE,
  type HarnessOutcomeRowV1,
  type HarnessOutcomesV1,
} from '../learn/harness-types.js';

/** Items one call may emit; live versions are few but unbounded in principle. */
export const HARNESS_OUTCOME_MAX_ITEMS = 8;
const HARNESS_OUTCOME_ITEM_HARD_MAX = 25;
/**
 * Recorded dispatches a version row needs inside the projection window
 * before its outcomes count — the canary's own CANARY_MIN_RUNS evidence
 * floor applied to the merge-outcome projection.
 */
export const HARNESS_OUTCOME_MIN_DISPATCHES = CANARY_MIN_RUNS;
/**
 * Realized merges each side of a wall-time comparison needs before its
 * median dispatch→merge time counts as a rate — the fleet feeds' own
 * merge-evidence floor (GROWTH_DARK_MIN_MERGES and the scorecard trend
 * floors all sit at 3). medianWallMs is a median over credited merges, so
 * below this floor one slow merge reads as the whole version's wall time.
 */
export const HARNESS_OUTCOME_MIN_WALL_MERGES = 3;
/** Let the merge observation horizon elapse before treating unmerged work as evidence. */
export const HARNESS_OUTCOME_MATURITY_MS = 72 * 60 * 60 * 1000;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
const FLEET_REPO = 'ashlrai/phantom';
/** Registry version ids are system-generated ('h-0007'); flatten anyway before quoting. */
const fieldText = (value: string): string => value.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();

/** Version statuses whose in-window outcomes describe live harness behavior. */
const LIVE_STATUSES = new Set(['adopted', 'canary']);

export interface HarnessOutcomeItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /**
   * Injected outcome projection (tests); skips the journal read when set.
   * Same contract as readHarnessOutcomes: an unreadable journal already
   * degrades to an empty projection inside the read itself.
   */
  outcomes?: HarnessOutcomesV1;
  /** As-of time for the live projection and its maturity horizon. */
  now?: Date;
  /**
   * Injected registry state (tests); skips the state-file read when set.
   * Same contract as loadHarnessState: an unreadable store degrades to the
   * empty registry, which records no live versions and emits nothing.
   */
  state?: HarnessStateV1;
  /** Most items one call emits (default HARNESS_OUTCOME_MAX_ITEMS, hard-capped). */
  limit?: number;
}

type CellKind = 'zero-merge' | 'below-baseline' | 'cost-above-gate' | 'wall-above-gate';

interface Candidate {
  versionId: string;
  row: HarnessOutcomeRowV1;
  baseline: HarnessOutcomeRowV1 | null;
  kind: CellKind;
}

const num = (value: number | null, digits = 4): string =>
  value === null ? 'unknown' : String(Number(value.toFixed(digits)));

const pct = (value: number | null): string => (value === null ? 'unknown' : `${(value * 100).toFixed(1)}%`);

function baselineRow(rows: readonly HarnessOutcomeRowV1[]): HarnessOutcomeRowV1 | null {
  return rows.find((row) => row.versionId === null) ?? null;
}

/** The baseline row can anchor a comparison only at the same dispatch floor. */
function baselineAdequate(baseline: HarnessOutcomeRowV1 | null): baseline is HarnessOutcomeRowV1 {
  return baseline !== null && baseline.dispatches >= HARNESS_OUTCOME_MIN_DISPATCHES;
}

/**
 * The canary's own materiality rule applied to the merge projection: the
 * version's merge rate must sit below the baseline merge rate minus one
 * baseline standard error — passRateStandardError over the baseline's own
 * merges/dispatches, the same Agresti–Coull bound judgeCanary subtracts.
 */
function belowBaseline(row: HarnessOutcomeRowV1, baseline: HarnessOutcomeRowV1): boolean {
  if (row.mergeRate === null || baseline.mergeRate === null) return false;
  const se = passRateStandardError(baseline.merges, baseline.dispatches);
  if (se === null) return false;
  return row.mergeRate < baseline.mergeRate - se;
}

/**
 * The adoption gate's own cost bound: the version's median recorded spend
 * per dispatch sits more than HARNESS_ADOPTION_GATE.maxCostIncreasePct
 * above the baseline's median over the same window.
 */
function costAboveGate(row: HarnessOutcomeRowV1, baseline: HarnessOutcomeRowV1): boolean {
  if (row.medianCostUsd === null || baseline.medianCostUsd === null) return false;
  if (baseline.medianCostUsd <= 0) return row.medianCostUsd > 0;
  return row.medianCostUsd > baseline.medianCostUsd * (1 + HARNESS_ADOPTION_GATE.maxCostIncreasePct / 100);
}

/**
 * The same adoption bound on the wall axis: the version's median recorded
 * dispatch→merge time sits more than
 * HARNESS_ADOPTION_GATE.maxCostIncreasePct above the baseline's median over
 * the same window — costDeltaPct is the gate's paired wall-time / cost
 * delta, so the +20% bound applies to both. Both sides must clear
 * HARNESS_OUTCOME_MIN_WALL_MERGES realized merges first: the median is a
 * sample over credited merges, and a median of one or two merges is a
 * single slow landing, not a rate.
 */
function wallAboveGate(row: HarnessOutcomeRowV1, baseline: HarnessOutcomeRowV1): boolean {
  if (row.merges < HARNESS_OUTCOME_MIN_WALL_MERGES || baseline.merges < HARNESS_OUTCOME_MIN_WALL_MERGES) return false;
  if (row.medianWallMs === null || baseline.medianWallMs === null) return false;
  if (baseline.medianWallMs <= 0) return row.medianWallMs > 0;
  return row.medianWallMs > baseline.medianWallMs * (1 + HARNESS_ADOPTION_GATE.maxCostIncreasePct / 100);
}

function cellFor(row: HarnessOutcomeRowV1, baseline: HarnessOutcomeRowV1 | null): CellKind | null {
  if (row.dispatches < HARNESS_OUTCOME_MIN_DISPATCHES) return null;
  // Zero merges is absolute adverse evidence — unless the baseline proves
  // the whole fleet merged nothing in the window, where the merge pipeline
  // owns the failure and no harness attribution is honest.
  if (row.merges === 0) {
    if (baselineAdequate(baseline) && baseline.mergeRate === 0) return null;
    return 'zero-merge';
  }
  if (baselineAdequate(baseline) && belowBaseline(row, baseline)) return 'below-baseline';
  if (baselineAdequate(baseline) && costAboveGate(row, baseline)) return 'cost-above-gate';
  if (baselineAdequate(baseline) && wallAboveGate(row, baseline)) return 'wall-above-gate';
  return null;
}

const KIND_LABEL: Record<CellKind, string> = {
  'zero-merge': 'recorded dispatches and zero merges',
  'below-baseline': 'merge rate below the baseline by over one standard error',
  'cost-above-gate': 'median dispatch cost above the adoption gate bound',
  'wall-above-gate': 'median dispatch→merge time above the adoption gate bound',
};

function versionPrompt(candidate: Candidate, windowDays: number): string {
  const { versionId, row, baseline, kind } = candidate;
  const vid = fieldText(versionId);
  const comparison = baselineAdequate(baseline)
    ? `Baseline over the same window and maturity horizon: ${baseline.dispatches} dispatches, ${baseline.merges} merges, merge rate ${pct(baseline.mergeRate)}, median cost ${baseline.medianCostUsd === null ? 'unknown' : `$${num(baseline.medianCostUsd, 2)}`}, median dispatch→merge ${baseline.medianWallMs === null ? 'unknown' : `${num(baseline.medianWallMs / 3_600_000, 2)}h`}.`
    : 'No adequate baseline row exists in the window (the compiled-baseline group needs the same dispatch floor), so only absolute evidence is quoted.';
  const own = `Version ${vid}: ${row.dispatches} dispatches, ${row.merges} merges, merge rate ${pct(row.mergeRate)}, median cost ${row.medianCostUsd === null ? 'unknown' : `$${num(row.medianCostUsd, 2)}`}, median dispatch→merge ${row.medianWallMs === null ? 'unknown' : `${num(row.medianWallMs / 3_600_000, 2)}h`}.`;
  return [
    `Phantom's harness outcome projection recorded adverse production outcomes on live harness version ${vid} inside the trailing ${windowDays}-day window (dispatches at least 72 hours old) — ${KIND_LABEL[kind]} — the self-improvement work this backlog exists for.`,
    '',
    own,
    comparison,
    '',
    'The evidence is learn/harness-outcomes.ts (projectHarnessOutcomes / readHarnessOutcomes): a bounded fold of fleet/runtime/runs.jsonl dispatch and landing rows attributing each merge back to the harness version that ran it, exposed on GET /api/verse/learning as outcomes. Version lifecycle comes from the registry state file ~/.ashlr/learn/harness/state.json (loadHarnessState in src/core/learn/harness-registry.ts). The canary machinery judges only the 48 h canary window on per-verdict outcomes; after promotion nothing re-judges either evidence stream, so a version that degraded after its canary passed is exactly the case this item exists for.',
    '',
    'Find out why before changing anything: check the version\'s status and config in the registry state file (adopted vs canary vs already superseded or rolled back), whether its experiment attribution or the journal\'s harnessVersionId join is misattributing outcomes, and whether the recorded merges/costs are real. If the version is live and genuinely underperforming, the sanctioned response is a rollback through the harness registry (the same path canary rollbacks take) or a follow-up experiment — never a hand edit of the state file or ledger. If the version was already superseded, rolled back, or the window no longer reproduces the tallies, report no-change and name the evidence. Run the affected suite. If an open RQ item already covers this version, the fleet queue owns that work — report no-change.',
  ].join('\n');
}

function versionItem(candidate: Candidate, repo: string, windowDays: number): CloudBacklogItem {
  const vid = fieldText(candidate.versionId);
  const display = vid.length > 60 ? `${vid.slice(0, 59)}…` : vid;
  const title = `Harness version ${display} ${KIND_LABEL[candidate.kind]} in production outcomes`;
  const id = `harness-outcome-${createHash('sha256').update(`harness-outcome:${candidate.versionId}:${candidate.kind}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: versionPrompt(candidate, windowDays),
    area: 'harness-outcomes',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

const KIND_ORDER: Record<CellKind, number> = { 'zero-merge': 0, 'below-baseline': 1, 'cost-above-gate': 2, 'wall-above-gate': 3 };

/**
 * Backlog items for live harness versions whose recorded production
 * outcomes are adverse. Total: another repository, an empty or degraded
 * projection, an unreadable registry or any read failure yields no items
 * rather than throwing into discovery.
 */
export async function harnessOutcomeBacklogItems(opts: HarnessOutcomeItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const projection = opts.outcomes ?? await readHarnessOutcomes(opts.now, undefined, HARNESS_OUTCOME_MATURITY_MS);
    if (projection.rows.length === 0) return [];
    const state = opts.state ?? loadHarnessState();
    const live = new Set(state.versions.filter((v) => LIVE_STATUSES.has(v.status)).map((v) => v.id));
    const baseline = baselineRow(projection.rows);

    const candidates: Candidate[] = [];
    for (const row of projection.rows) {
      if (row.versionId === null) continue;
      if (!live.has(row.versionId)) continue;
      const kind = cellFor(row, baseline);
      if (kind === null) continue;
      candidates.push({ versionId: row.versionId, row, baseline, kind });
    }
    // Strongest recorded evidence first; identity fields last so the order is total.
    candidates.sort((a, b) =>
      KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
      || b.row.dispatches - a.row.dispatches
      || a.versionId.localeCompare(b.versionId));
    const limit = Math.max(1, Math.min(opts.limit ?? HARNESS_OUTCOME_MAX_ITEMS, HARNESS_OUTCOME_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((candidate) => versionItem(candidate, repo, projection.windowDays));
  } catch {
    return [];
  }
}
