/**
 * tune-weights-sync.ts — the daemon-side writer for learned-weight proposals.
 *
 * `phm router tune --apply` (src/core/router/tune.ts) folds the recorded
 * router.outcome.v1 jobs ledger — enriched by work-market.v1 route_decision
 * rows and the route.shadow.jsonl advisory evaluations — into per-
 * (work_class, lane) cohorts and appends bounded router.weights.v1
 * proposals to <runs>/metrics/router-weights.jsonl. That journal's one
 * consumer is the route-shadow-eval-sync's tune-weights shadow policy
 * (tune-weight-ledger.ts → shadow-request-sync.ts): each new
 * route.shadow-request.v1 row also records what the recorded proposals
 * would have picked — prospective matched evidence on real traffic, the
 * channel a learned-weight change must accumulate before any promotion
 * gate will consider it.
 *
 * Until this sync the journal was only written when a human ran the CLI:
 * the prospective-evidence channel stayed dark between manual runs, so
 * the shadow policy replayed an empty or stale table and recorded
 * "no tune-weights evaluations" however much outcome evidence the fleet
 * had folded. This module closes that gap on the self-improvement
 * cadence: the same tuneRouterWeights computation the CLI runs, with
 * apply gated on the journal's own dedup read, appending the same
 * deduplicated rows — unattended.
 *
 * THE RULES, matching the sibling syncs:
 *   - REAL EVIDENCE ONLY. The fold is tuneRouterWeights itself — the
 *     same bounded outcome/market/shadow reads `phm router tune` uses —
 *     projected down to the tallies this pass reports. Nothing is
 *     synthesized: cohorts below min_sample resolved outcomes are
 *     refused inside the fold, never guessed, and unknown evidence
 *     stays null. The fold's whole join health rides along too: every
 *     side ledger the outcome fold and tune's own market/shadow reads
 *     joined reports its read state, so a degraded join (a broken
 *     revert or authority read inflating held merges, an unreadable
 *     market ledger dropping cohort attribution) can never pass for a
 *     healthy fold — the same per-source contract the sibling
 *     learn-propose pass journals.
 *   - THE JOURNAL GATES THE WRITE. An unreadable, non-file or oversized
 *     router-weights.jsonl cannot prove which proposal keys are already
 *     recorded, so this pass computes the proposals but does not append
 *     — 'ledger-blocked', the same refusal weight-replay-sync applies to
 *     its own journal. 'read' and 'missing' (a clean empty ledger) may
 *     write; tuneRouterWeights' internal dedupe then keeps only fresh
 *     (work_class, lane, weight, evidence_n) keys, so an unchanged
 *     evidence window appends nothing and a restarted daemon never
 *     rewrites history.
 *   - ADVISORY ONLY. The appended rows are router.weights.v1 proposals —
 *     observational evidence for the shadow policy. No router, bandit,
 *     queue or spend path routes on the journal, and this sync writes
 *     nothing else.
 *   - BOUNDED AND BEST-EFFORT. readRouterOutcomes applies its own
 *     bounded tails inside the fold; the journal gate read is capped at
 *     ROUTER_WEIGHTS_LEDGER_LIMIT (the same bound the writer's dedupe
 *     scan applies); the sync never throws — source problems come back
 *     as state.
 */
import { join } from 'node:path';

import {
  readLedgerFile,
  resolveRouterRunsDir,
  type LedgerRead,
  type LedgerReadState,
} from './outcomes.js';
import { tuneRouterWeights } from './tune.js';
import {
  ROUTER_WEIGHTS_LEDGER_LIMIT,
  ROUTER_WEIGHTS_RELATIVE,
} from './weights-journal.js';
import type {
  TuneWeightsSourceName,
  TuneWeightsSourceRead,
} from './tune-weight-sources.js';

/** The fold's own tallies — everything the pass needs from the tune report. */
export interface TuneWeightsFold {
  /** inputs.outcomes.state — the jobs-ledger read behind the cohorts. */
  outcomesState: LedgerReadState;
  /**
   * Per-side-source join states the fold reported — which of the
   * outcome fold's fourteen side ledgers and tune's own work-market /
   * route-shadow reads actually reached the cohorts this pass, with
   * each bounded tail's truncation flag. Absent keys mean the fold
   * never reported them: unknown stays unknown, never a guessed 'read'.
   */
  sources?: Partial<Record<TuneWeightsSourceName, TuneWeightsSourceRead>>;
  /** Cohort count the fold emitted (proposed and refused alike). */
  cohorts: number;
  /** router.weights.v1 proposal rows the fold emitted. */
  weightsProposed: number;
  /** Apply tallies; null when apply was off or the fold emitted no proposals. */
  applied: {
    appended: number;
    deduplicated: number;
    /** Ledger state the writer's dedupe scan observed before appending. */
    prior_state: LedgerReadState;
  } | null;
}

/** Default fold: tuneRouterWeights projected to the tallies this pass reports. */
async function defaultTuneFold(opts: { runsDir: string; apply: boolean; now?: Date }): Promise<TuneWeightsFold> {
  const report = await tuneRouterWeights({
    runsDir: opts.runsDir,
    apply: opts.apply,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  const evidence = report.inputs.evidence;
  return {
    outcomesState: report.inputs.outcomes.state,
    sources: {
      eval: { state: evidence.eval, truncated: false },
      spend: { state: evidence.spend.state, truncated: evidence.spend.truncated },
      market: { state: evidence.market.state, truncated: evidence.market.truncated },
      emptyTags: { state: evidence.empty_tags.state, truncated: evidence.empty_tags.truncated },
      dupcheck: { state: evidence.dupcheck.state, truncated: evidence.dupcheck.truncated },
      mergeEvents: { state: evidence.merge_events.state, truncated: evidence.merge_events.truncated },
      redMaster: { state: evidence.red_master.state, truncated: evidence.red_master.truncated },
      revertLedger: { state: evidence.revert_ledger, truncated: false },
      authority: { state: evidence.authority, truncated: false },
      reward: { state: evidence.reward.state, truncated: evidence.reward.truncated },
      launchCost: { state: evidence.launch_cost.state, truncated: evidence.launch_cost.truncated },
      crossReview: { state: evidence.cross_review.state, truncated: evidence.cross_review.truncated },
      reviewSignal: { state: evidence.review_signal.state, truncated: evidence.review_signal.truncated },
      jobCost: { state: evidence.job_cost.state, truncated: evidence.job_cost.truncated },
      workMarket: { state: report.inputs.work_market.state, truncated: report.inputs.work_market.truncated },
      routeShadow: { state: report.inputs.route_shadow.state, truncated: report.inputs.route_shadow.truncated },
    },
    cohorts: report.cohorts.length,
    weightsProposed: report.weights.length,
    applied: report.applied === null ? null : {
      appended: report.applied.appended,
      deduplicated: report.applied.deduplicated,
      prior_state: report.applied.prior_state,
    },
  };
}

export interface TuneWeightsSyncOptions {
  /** Fleet runs dir; defaults to ASHLR_RUNS_DIR then ~/.ashlr-runs (same as the sibling syncs). */
  runsDir?: string;
  /** Clock for the proposals' updated_at stamps; defaults to the fold's own now. */
  now?: Date;
  signal?: AbortSignal;
  /** Injected journal dedup-gate read; defaults to readLedgerFile under ROUTER_WEIGHTS_LEDGER_LIMIT. */
  readWeightsJournal?: (path: string) => Promise<LedgerRead>;
  /** Injected proposal fold; defaults to tuneRouterWeights projected to TuneWeightsFold. */
  fold?: (opts: { runsDir: string; apply: boolean; now?: Date }) => Promise<TuneWeightsFold>;
}

export interface TuneWeightsSyncResult {
  /**
   * 'ok' — the fold ran and the journal accepted (or already held) its
   * proposals; 'unavailable' — the jobs ledger was not read ('missing',
   * 'unreadable', 'not-file', 'too-large'), so there is no honest fold to
   * propose from; 'ledger-blocked' — the fold computed but the weights
   * journal cannot be read, so dedup is unverifiable and nothing was
   * appended; 'skipped' — the abort signal fired before the fold;
   * 'error' — an unexpected failure (reported, never thrown).
   */
  state: 'ok' | 'unavailable' | 'ledger-blocked' | 'skipped' | 'error';
  /** inputs.outcomes.state behind the fold; 'not-read' when the pass never reached it. */
  ledgerState: LedgerReadState | 'not-read';
  /** Weights-journal gate read state; 'not-read' when the pass aborted before it. */
  journalState: LedgerReadState | 'not-read';
  /**
   * Per-side-source join states the fold reported (TuneWeightsFold.sources)
   * — which evidence actually reached the cohorts this pass. Absent when
   * the pass never reached a reporting fold: unknown stays unknown, never
   * a guessed all-read map.
   */
  sources?: Partial<Record<TuneWeightsSourceName, TuneWeightsSourceRead>>;
  /** Cohort count on the computed fold; null when none was built. */
  cohorts: number | null;
  /** router.weights.v1 proposal rows the fold emitted; null when none was built. */
  weightsProposed: number | null;
  /** Proposal rows appended this pass; null when the write never ran or had nothing to write. */
  appended: number | null;
  /** Proposal rows deduplicated against the journal this pass; null when the write never ran. */
  deduplicated: number | null;
  /** Bounded failure text when state is 'error'; absent otherwise. */
  error?: string;
}

function syncResult(
  state: TuneWeightsSyncResult['state'],
  over: Partial<TuneWeightsSyncResult> = {},
): TuneWeightsSyncResult {
  return {
    state,
    ledgerState: 'not-read',
    journalState: 'not-read',
    cohorts: null,
    weightsProposed: null,
    appended: null,
    deduplicated: null,
    ...over,
  };
}

/**
 * Fold recorded outcomes into router.weights.v1 proposals and append the
 * deduplicated rows to metrics/router-weights.jsonl — the same write
 * `phm router tune --apply` performs by hand. Runs inside the daemon's
 * tune-weights-sync off-tick job on the self-improvement cadence; safe to
 * call any time. Never throws: source problems come back as state.
 */
export async function syncTuneWeights(opts: TuneWeightsSyncOptions = {}): Promise<TuneWeightsSyncResult> {
  const runsDir = resolveRouterRunsDir(opts.runsDir);
  try {
    if (opts.signal?.aborted) {
      return syncResult('skipped');
    }
    const journalPath = join(runsDir, ROUTER_WEIGHTS_RELATIVE);
    const readJournal = opts.readWeightsJournal
      ?? ((path: string): Promise<LedgerRead> => readLedgerFile(path, ROUTER_WEIGHTS_LEDGER_LIMIT));
    const journal = await readJournal(journalPath);
    // The journal gates the write: without a readable (or genuinely
    // absent) journal the dedupe key set is unverifiable, so an adverse
    // state computes the fold but skips the append — 'ledger-blocked'.
    const canApply = journal.state === 'read' || journal.state === 'missing';
    const fold = opts.fold ?? defaultTuneFold;
    const folded = await fold({
      runsDir,
      apply: canApply,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    });
    // Write tallies exist only when the journal gate permitted the
    // append — a blocked pass reports null, never the fold's own claim.
    // A permitted pass with no proposals wrote nothing: 0, not null.
    let appended: number | null = null;
    let deduplicated: number | null = null;
    if (canApply) {
      if (folded.applied !== null) {
        appended = folded.applied.appended;
        deduplicated = folded.applied.deduplicated;
      } else if (folded.weightsProposed === 0) {
        appended = 0;
        deduplicated = 0;
      }
    }
    const tallies = {
      ledgerState: folded.outcomesState,
      journalState: journal.state,
      sources: folded.sources,
      cohorts: folded.cohorts,
      weightsProposed: folded.weightsProposed,
      appended,
      deduplicated,
    };
    if (folded.outcomesState !== 'read') {
      return syncResult('unavailable', tallies);
    }
    if (!canApply) {
      return syncResult('ledger-blocked', tallies);
    }
    return syncResult('ok', tallies);
  } catch (err) {
    return syncResult('error', { error: err instanceof Error ? err.message : String(err) });
  }
}
