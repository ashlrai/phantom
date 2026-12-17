/**
 * propose-sync.ts — the daemon-side recorder for jobs-ledger harness
 * proposals.
 *
 * `phm learn propose` folds the last 7 days of fleet outcomes
 * (metrics/jobs.jsonl plus the dispatch event log, the reaper's
 * termination journals, the merge pipeline's red-master journal, the
 * cross-review ledger's reject verdicts and merge-decision records,
 * the merge-events ledger's recorded check failures, the empty-tags
 * ledger's recorded WHY tags, and the standing revert sets every
 * sibling outcome consumer joins)
 * into failure clusters
 * and synthesizes bounded HarnessConfigV1 patch hypotheses — but only
 * when a human runs the CLI or the disabled weekly automation fires, so
 * on a fleet where nobody does the dispatch-outcome evidence never
 * reaches the OPEN hypothesis pool the reflection cycle's tuning
 * derivation feeds. This module runs the same dry-run fold on the
 * daemon's self-improvement cadence and records the surviving
 * hypotheses as OPEN through recordHypotheses — the same DATA-only
 * write the tuning path uses. No experiment is started here, nothing is
 * adopted, nothing spends; the daemon's hypothesis-promote off-tick job
 * (learn/experiments.ts promoteOpenHypotheses), the Leader's
 * experiment.start or `phm learn propose --apply` promotes a hypothesis,
 * and the adoption gate is unchanged.
 *
 * THE RULES:
 *   - DRY RUN ONLY. proposeHarnessChanges runs with apply:false; this
 *     module never calls startExperiment.
 *   - CONTENT-STABLE DEDUP. Hypothesis ids are `loop-<digest>` over the
 *     cluster key and patch, so a cadence re-deriving the same evidence
 *     produces the same id and recordHypotheses refuses it 'already
 *     recorded' — the OPEN pool does not accumulate daily duplicates,
 *     and a hypothesis already tested is never re-offered.
 *   - BOUNDED AND BEST-EFFORT. The proposal reads are the same bounded
 *     ledger tails the CLI uses, and recordHypotheses rewrites the
 *     harness store only when the state actually changed. Ledger or
 *     store problems come back in the result — the job never throws.
 *   - LANE HEALTH IS OPTIONAL. The CLI weighs clusters by `phm lanes
 *     health` error rates; the cadence runs without a fleet snapshot,
 *     so cluster scores fall back to each engine's share of failed
 *     outcomes inside the same proposal window (engineFailureShare) —
 *     real ledger evidence, and laneHealthKnown stays false because no
 *     snapshot was read. Ordering degrades honestly, never invented.
 *     The result now carries that flag through so the pass journal can
 *     record WHICH evidence mode scored each fold — a cadence that
 *     later gains a snapshot read shows lane=health instead of silently
 *     looking identical to the share-scored passes before it.
 */
import type { LaneHealthV1 } from '../fleet/lane-health.js';
import { openHypothesisCount, recordHypotheses } from './harness-registry.js';
import { proposeHarnessChanges, type ProposeOptions, type ProposeReport, type ProposeSourceName, type ProposeSourceRead } from './propose.js';

export interface HarnessProposeSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as propose). */
  runsDir?: string;
  now?: () => Date;
  signal?: AbortSignal;
  /** Lane health for cluster scoring; absent = unknown (score = raw failures). */
  laneHealth?: LaneHealthV1 | null;
  /** Test seams. */
  propose?: (opts: ProposeOptions) => Promise<ProposeReport>;
  record?: (hypotheses: readonly unknown[]) => { accepted: string[]; refused: { id: string | null; reason: string }[] };
  /** OPEN-pool depth reader (default: the registry's openHypothesisCount); a throw reads as null — unknown stays unknown. */
  openCount?: () => number | null;
}

export interface HarnessProposeSyncResult {
  /** 'ok' = the pass ran to completion; 'error' = a call threw (bounded text in error). */
  state: 'ok' | 'error';
  /** Terminal job facts folded inside the proposal window. */
  jobs: number;
  failed: number;
  merged: number;
  /** Failure clusters the fold produced (all sizes; the floor is MIN_CLUSTER_FAILURES). */
  clusters: number;
  /** Hypotheses validateProposals accepted this pass. */
  proposed: number;
  /** Hypothesis ids recordHypotheses accepted this pass. */
  recorded: number;
  /** recordHypotheses refusals this pass ('already recorded' dupes included). */
  refused: number;
  /**
   * The OPEN hypothesis pool depth observed when the pass finished —
   * after this pass's own recordHypotheses write, so it includes the
   * hypotheses just accepted. Null when the pass errored or aborted
   * before the fold returned, or the harness store could not be read:
   * unknown stays unknown, never a guessed 0. A missing store reads 0 —
   * the empty registry is the honest empty pool.
   */
  openHypotheses: number | null;
  /**
   * Whether the fold scored clusters against a real lane-health snapshot
   * (the CLI's `phm lanes health` read). False means every cluster fell
   * back to its engine's in-window failure share — real ledger evidence,
   * but a different population than fleet run health.
   */
  laneHealthKnown: boolean;
  /**
   * Per-ledger read states the fold reported (ProposeReport.sources) —
   * which evidence actually reached the fold this pass. Absent keys mean
   * the pass never reached the fold (aborted or errored before propose
   * returned): unknown stays unknown, never a guessed 'read'.
   */
  sources?: Partial<Record<ProposeSourceName, ProposeSourceRead>>;
  /** Bounded error text when state is 'error'. */
  error?: string;
}

function resultOf(report: ProposeReport, recorded: number, refused: number, open: number | null): HarnessProposeSyncResult {
  return {
    state: 'ok',
    jobs: report.totals.jobs,
    failed: report.totals.failed,
    merged: report.totals.merged,
    clusters: report.clusters.length,
    proposed: report.hypotheses.length,
    recorded,
    refused,
    openHypotheses: open,
    laneHealthKnown: report.laneHealthKnown === true,
    sources: report.sources,
  };
}

/**
 * Run one proposal pass and record its hypotheses as OPEN. Runs inside
 * the daemon's learn-propose off-tick job on the self-improvement
 * cadence; safe to call any time. Never throws: a failed pass comes
 * back as state 'error' with zeroed counts.
 */
export async function syncHarnessProposals(opts: HarnessProposeSyncOptions = {}): Promise<HarnessProposeSyncResult> {
  const propose = opts.propose ?? proposeHarnessChanges;
  const record = opts.record ?? recordHypotheses;
  const zeroed = (error?: string): HarnessProposeSyncResult => ({
    state: error === undefined ? 'ok' : 'error',
    jobs: 0, failed: 0, merged: 0, clusters: 0, proposed: 0, recorded: 0, refused: 0,
    openHypotheses: null,
    laneHealthKnown: false,
    ...(error === undefined ? {} : { error }),
  });
  // The OPEN pool is read after the fold — and after this pass's own
  // recordHypotheses write on the record path — so the depth reported is
  // the standing pool the pass finished with. A throwing seam or an
  // unreadable store reads null, never a guessed count.
  const openNow = (): number | null => {
    try {
      return (opts.openCount ?? openHypothesisCount)();
    } catch {
      return null;
    }
  };
  try {
    if (opts.signal?.aborted) return zeroed();
    const report = await propose({
      apply: false,
      now: (opts.now ?? (() => new Date()))(),
      runsDir: opts.runsDir,
      laneHealth: opts.laneHealth ?? null,
    });
    if (opts.signal?.aborted || report.hypotheses.length === 0) return resultOf(report, 0, 0, openNow());
    const res = record(report.hypotheses.map((p) => p.hypothesis));
    return resultOf(report, res.accepted.length, res.refused.length, openNow());
  } catch (err) {
    return zeroed(err instanceof Error ? err.message.slice(0, 200) : 'proposal sync failed');
  }
}
