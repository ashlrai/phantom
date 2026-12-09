/**
 * tune-sync.ts — the daemon-side recorder for router.weight proposals.
 *
 * `phm router tune --apply` (src/core/router/tune.ts, CLI in
 * src/cli/router-tune.ts) folds the same bounded outcome projection every
 * sibling feed shares — metrics/jobs.jsonl through readRouterOutcomes,
 * enriched by work-market.v1 route_decision rows and route.shadow.v1
 * advisory evaluations — into per-(work_class, lane) cohorts and appends
 * deduplicated router.weights.v1 rows to
 * `<runs>/metrics/router-weights.jsonl`. Those rows are the proposal
 * ledger the route-shadow-eval-sync off-tick job's `tune-weights` shadow
 * policy replays against real `route decide` requests: each recorded
 * proposal accrues prospective matched evidence under
 * `policy: "tune-weights"` in metrics/route.shadow.jsonl — the channel
 * the promotion gate requires before any live routing change.
 *
 * Until this sync the only writer was the manual CLI verb: on an
 * autonomous fleet the journal stayed empty, syncRouteShadowEvaluations
 * found no class-scoped proposal to evaluate, and the whole
 * outcome-signals-to-weights chain produced zero prospective evidence —
 * the weight-replay-sync sibling already computes the same fold every
 * self-improvement cadence but only journals the in-sample replay
 * verdict, never the proposal rows the shadow channel consumes.
 *
 * syncRouterTuneProposals closes that gap: it runs the identical fold
 * the CLI's --apply path runs — same outcome/market/shadow reads, same
 * community-seat and controller-quality advisory reads, same dedupe
 * against the existing journal — on the self-improvement cadence. The
 * journal is a proposal ledger by contract: no router, bandit, queue or
 * spend path routes on it, so recording proposals on a schedule grants
 * no new authority; it only feeds the observational shadow replay.
 *
 * THE RULES, matching the sibling syncs:
 *   - REAL EVIDENCE ONLY. The fold is tuneRouterWeights itself — the
 *     same code `phm router tune --apply` executes — so cohort
 *     evidence, refusal states and dedupe behave identically whether a
 *     human or the daemon ran the pass. Cohorts below the evidence bar
 *     stay refused; unmeasured figures stay null inside the report.
 *   - UNKNOWN STAYS UNKNOWN. The pass state is the outcome fold's own
 *     jobs-ledger read state: 'missing' is the designed absence (no
 *     ledger yet — a fresh install), 'read' means the fold ran and the
 *     report was produced (zero proposals over a readable empty window
 *     is an honest result, not a failure), and every degraded read
 *     state passes through for the tick ledger to count. Side-ledger
 *     states (work_market, route_shadow, community seats, controller
 *     quality) are reported on the result but never gate the pass —
 *     they are advisory joins whose absence the fold already records.
 *   - BOUNDED AND BEST-EFFORT. readRouterOutcomes applies its own
 *     bounded tails; the weights journal dedupe read is capped at
 *     ROUTER_WEIGHTS_LEDGER_LIMIT; one pass appends at most the
 *     proposed cohort count. The sync never throws — source problems
 *     come back as state, and an unexpected failure reports 'error'.
 */
import {
  COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS,
  readOutsidePrCommunitySeats,
  type OutsidePrCommunitySeatsRead,
} from './community-seats.js';
import {
  readControllerQuality,
  type ControllerQualityRead,
} from './controller-quality.js';
import { resolveRouterRunsDir } from './outcomes.js';
import {
  tuneRouterWeights,
  type RouterTuneOptions,
  type RouterTuneReport,
} from './tune.js';

/** Pass states the off-tick settle mapping understands (settleOffTickSyncState vocabulary plus 'error'). */
export type RouterTuneSyncState =
  | 'read'
  | 'missing'
  | 'unreadable'
  | 'not-file'
  | 'too-large'
  | 'skipped'
  | 'error';

export interface RouterTuneSyncApplied {
  appended: number;
  deduplicated: number;
  /** Jobs-ledger journal state observed before appending; 'read' enabled dedupe. */
  prior_state: string;
}

export interface RouterTuneSyncResult {
  state: RouterTuneSyncState;
  /** Human-readable detail for skipped/degraded settlement (never a secret). */
  detail?: string;
  /** router.weights.v1 proposals the fold emitted this pass (weights.length). */
  proposals: number | null;
  /** Cohorts the fold grouped outcomes into. */
  cohorts: number | null;
  /** Member outcomes no lane could be attributed to. */
  unattributed: number | null;
  /** What --apply did: rows appended, rows deduplicated, prior journal state. Null when no proposals or apply never ran. */
  applied: RouterTuneSyncApplied | null;
  /** Side-input read states, for observability — advisory context, never the pass verdict. */
  work_market_state: string | null;
  route_shadow_state: string | null;
  community_seats_state: string | null;
  controller_quality_state: string | null;
}

export interface RouterTuneSyncOptions {
  /** Runs dir override; resolves like readRouterOutcomes (ASHLR_RUNS_DIR, then ~/.ashlr-runs). */
  runsDir?: string;
  /** Pass clock; defaults to the wall clock. */
  now?: Date;
  /** Abort signal — an aborted pass settles 'skipped' before the fold runs. */
  signal?: AbortSignal;
  /** Test seam: the fold itself. Defaults to tuneRouterWeights. */
  tune?: (opts: RouterTuneOptions) => Promise<RouterTuneReport>;
  /** Test seam: the community-seat read. Defaults to readOutsidePrCommunitySeats. */
  readSeats?: (opts: { runsDir: string; now?: Date }) => Promise<OutsidePrCommunitySeatsRead>;
  /** Test seam: the controller-quality read. Defaults to readControllerQuality. */
  readQuality?: (opts: { runsDir: string }) => Promise<ControllerQualityRead>;
}

function result(state: RouterTuneSyncState, over: Partial<RouterTuneSyncResult> = {}): RouterTuneSyncResult {
  return {
    state,
    proposals: null,
    cohorts: null,
    unattributed: null,
    applied: null,
    work_market_state: null,
    route_shadow_state: null,
    community_seats_state: null,
    controller_quality_state: null,
    ...over,
  };
}

/**
 * Run one router-tune proposal pass: the same fold `phm router tune
 * --apply` runs, with apply always on — the daemon's whole purpose here
 * is recording the proposals the shadow channel replays. Runs inside the
 * daemon's router-tune-sync off-tick job on the self-improvement cadence;
 * safe to call any time. Never throws: source problems come back as state.
 */
export async function syncRouterTuneProposals(opts: RouterTuneSyncOptions = {}): Promise<RouterTuneSyncResult> {
  try {
    const runsDir = resolveRouterRunsDir(opts.runsDir);
    if (opts.signal?.aborted) {
      return result('skipped', { detail: 'router-tune-sync: aborted' });
    }
    // The community-seat and controller-quality reads are advisory
    // context like the CLI's: a journal problem degrades to an
    // 'unreadable' state on the report, never to a pass failure. Both are
    // independent of the jobs ledger, so they are read even when the
    // outcome fold will find no usable jobs ledger.
    const readSeats = opts.readSeats ?? ((o: { runsDir: string; now?: Date }) => readOutsidePrCommunitySeats(o));
    const readQuality = opts.readQuality ?? ((o: { runsDir: string }) => readControllerQuality(o));
    const [communitySeats, controllerQuality] = await Promise.all([
      readSeats({ runsDir, ...(opts.now !== undefined ? { now: opts.now } : {}) }).catch(
        (): OutsidePrCommunitySeatsRead => ({
          state: 'unreadable', path: '', truncated: false, ignored_rows: null,
          window_days: COMMUNITY_SEATS_DEFAULT_WINDOW_DAYS, since: '', seats: [],
          areas: { cells: [], unknown: null, empty: null }, coverage: null,
        })),
      readQuality({ runsDir }).catch(
        (): ControllerQualityRead => ({ state: 'unreadable', path: '', receipts: [], invalid_rows: null })),
    ]);
    if (opts.signal?.aborted) {
      return result('skipped', { detail: 'router-tune-sync: aborted' });
    }
    const tune = opts.tune ?? tuneRouterWeights;
    const report = await tune({
      runsDir,
      apply: true,
      ...(opts.now !== undefined ? { now: opts.now } : {}),
      communitySeats,
      controllerQuality,
    });
    // The pass state is the outcome fold's own jobs-ledger read: 'read'
    // means the fold ran and the report was produced — zero proposals
    // over a readable window is an honest result — while 'missing' is
    // the designed absence and every degraded read state settles
    // degraded through the tick ledger.
    const state = report.inputs.outcomes.state;
    const applied = report.applied === null ? null : {
      appended: report.applied.appended,
      deduplicated: report.applied.deduplicated,
      prior_state: report.applied.prior_state,
    };
    return result(state, {
      ...(state === 'read' ? {} : { detail: `router-tune-sync: jobs ledger ${state}` }),
      proposals: report.weights.length,
      cohorts: report.cohorts.length,
      unattributed: report.unattributed_outcomes,
      applied,
      work_market_state: report.inputs.work_market.state,
      route_shadow_state: report.inputs.route_shadow.state,
      community_seats_state: report.community_seats_state,
      controller_quality_state: report.controller_quality_state,
    });
  } catch {
    return result('error', { detail: 'router-tune-sync: pass failed' });
  }
}
