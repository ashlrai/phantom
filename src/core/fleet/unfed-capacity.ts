/**
 * Per-resource utilization and unfed capacity for the shared work queue
 * (RQ-SHARED-QUEUE-1). A resource is unfed when it has free slots while
 * runnable rows wait under another lane's hint. Pure: text in, report out.
 * Counts, reason codes and bounded fleet-stop reason text only; no job ids,
 * task text or credentials.
 */
import { parseLedgerTs } from '../metrics/loop.js';
import { foldRouterOutcomes } from '../router/outcomes.js';
import { diskGateFromPublished, diskGateReading, publishedDiskFreeGb, type RunsDiskGate } from './disk-gate.js';
import { laneLaunchTarget, validDispatcherAdmissionDecision } from './lane-launch-target.js';
import { DRAIN_IN_FLIGHT, FIX_MAIN_IN_FLIGHT } from './ready-target-inflight.js';
import { parsePauseFile } from './pause-state.js';
import { admissionLocalGates, derivedRowCodes, marketContext, marketLaneView, marketBlockedCodes as codes, MARKET_REASON_CODE as CODE, MARKET_RECORDED_LANE as LANE, MAX_MARKET_CODES as MAX_CODES, unfedTickLanes, parseReadyMarketRows, stoppedReadyHints, type ReadyAdmission, type ReadyMarketRow, type UnfedMarketInputs } from './unfed-market.js';

export const FLEET_UNFED_SCHEMA = 'fleet.unfed.v1';

/** Same freshness rule as the spend projection: a dispatcher tick in the last two minutes. */
const STATUS_FRESH_MS = 120_000;

/** The pre-market deferral verdicts dispatchd's disk reuse-only mark
 * precedes: the post-selection deferral and the fix_main/drain
 * same-target waits all sit behind the `.diskguard` check in the launch
 * fill, so a live mark rewrites any of them to the observed disk verdict. */
const DISK_DEFER_CODES: ReadonlySet<string> = new Set([
  'deferred_after_selection', FIX_MAIN_IN_FLIGHT, DRAIN_IN_FLIGHT,
]);

interface UnfedResource {
  lane: string;
  running: number;
  target: number;
  held: boolean;
  /** running / target, capped at 1; null when the target is 0. */
  utilization: number | null;
  /** Free slots: target minus running, never negative. */
  headroom: number;
  /** Ready rows whose lane hint names this resource. */
  readyHinted: number | null;
  /** Ready rows hinted elsewhere (or unhinted) while this resource had headroom. */
  waitingElsewhere: number | null;
  unfed: boolean | null;
  /** Why those rows did not run here, by reason code. Empty when neither the dispatcher nor derivable market inputs say. */
  blocked: Record<string, number>;
  /**
   * Why this lane's own hinted ready rows did not run on it, by reason code —
   * the same derived market verdict `blocked` carries for rows waiting
   * elsewhere, evaluated over rows whose resolved hint names this lane. A
   * hinted row the lane does not reject records `deferred_after_selection`
   * (or `disk_guarded` while the disk gate's mark is live), and a fleet stop
   * stamps its code for the lane's hinted rows exactly as `blocked` does for
   * elsewhere rows. Null when the lane's unfed evaluation never ran — a
   * published dispatcher verdict, a held/full/zero-target lane, missing
   * ready.tsv, or market inputs that leave no lane view — so "not evaluated"
   * never reads as "no hinted work was blocked".
   */
  hintedBlocked: Record<string, number> | null;
  /**
   * Waiting-elsewhere rows this lane does not reject — the
   * `deferred_after_selection` blocked count: rows eligible on paper that
   * still waited (deferral, batch limit, tick end, or a pre-choose gate the
   * view cannot see). Rows the dispatcher's disk reuse-only gate deferred
   * carry the observed `disk_guarded` code instead and never count here —
   * but only while `diskGate.reuseOnly` holds; a mark on a recovered volume
   * is stale and its row records ordinary market codes again.
   * Null when per-row eligibility was never evaluated: `waitingElsewhere`
   * is unknown, or the lane recorded no blocked codes at all, so "does not
   * reject" cannot be told from "never checked".
   */
  feedable: number | null;
}

interface UnfedHistoryLane {
  lane: string;
  /** Dispatcher ticks in the window that left this lane unfed. */
  unfedTicks: number;
  /** Sum over those ticks of min(headroom, waiting rows): slots that could have been filled. */
  slotTicks: number;
  lastUnfedAt: string | null;
  blocked: Record<string, number>;
}

interface UnfedHistory {
  windowHours: number;
  /** False when metrics/work-market.jsonl is absent or unreadable. */
  available: boolean;
  /** Ticks with at least one unfed lane. */
  ticks: number;
  lanes: UnfedHistoryLane[];
}

/** One hinted->chosen lane pair an override took, with its reason. */
interface UnfedOverrideLane {
  /** Hinted lane, or null when the job carried an open (undeclared) hint. */
  from: string | null;
  /** Lane the market chose. */
  to: string;
  /** Why the decision left the hint: resource_fit, preferred_lane_fallback or unknown_preference. */
  reason: string;
  /** Distinct jobs whose latest in-window decision took this route. */
  jobs: number;
}

/** lane_override accounting over the window's route_decision rows. */
interface UnfedOverrides {
  /** False when metrics/work-market.jsonl is absent or unreadable. */
  available: boolean;
  /** Distinct jobs with a route decision in the window. */
  decided: number;
  /** Distinct jobs whose latest decision left the hinted lane. */
  overridden: number;
  /** overridden count by override reason. */
  byReason: Record<string, number>;
  /** overridden count by hinted->chosen lane and reason, largest first. */
  lanes: UnfedOverrideLane[];
}

/** One hinted->launched lane pair a claim override took, with its reason. */
interface UnfedClaimLane {
  /** Hinted lane, or null when the claim carried an open (undeclared) hint. */
  from: string | null;
  /** Lane the job actually launched on. */
  to: string;
  /** Why the claim left the hint: batch_session, resource_fit, preferred_lane_fallback or unknown_preference. */
  reason: string;
  /** Claim launches that took this route. */
  claims: number;
}

/** lane_override accounting over the window's jobs.jsonl claim events. */
type UnfedClaims = {
  /** overridden count by lane_override reason. */
  byReason: Record<string, number>;
  /** overridden count by hinted->launched lane and reason, largest first. */
  lanes: UnfedClaimLane[];
} & (
  | { available: false; truncated: false; claimed: null; overridden: null; unclaimedLaunches: null }
  | {
    available: true;
    /** True when the ledger exceeded the retained tail: counts are a lower bound. */
    truncated: boolean;
    /** Job claim events in the window, including batch members. */
    claimed: number;
    /** Of those, launches that left their hinted lane (a lane_override was recorded). */
    overridden: number;
    /**
     * `launch` receipts in the window no claim record could pair with —
     * launches the ledger proves happened but whose hint/override detail was
     * never journaled (a dispatcher predating claim journaling, or a launch
     * outside the market's claim path). `claimed: 0` beside a positive
     * count here means launch activity is real and override accounting is
     * unknown — never that nothing launched.
     */
    unclaimedLaunches: number;
  }
);

type FleetStopCode = 'admission_stopped' | 'global_admission';

/** Outcome tallies for one group of decided jobs; every count is explicit ledger evidence. */
interface UnfedDecisionOutcomeTally {
  /** Distinct jobs whose latest in-window decision fell in this group. */
  decided: number;
  /** Decided jobs with a recorded terminal merge state in the retained jobs tail. */
  known: number;
  /** Known jobs whose latest recorded state is merged. */
  merged: number;
  /** Known jobs whose latest recorded state is closed without a merge. */
  unmerged: number;
  /** Decided jobs carrying explicit revert evidence (usually also counted merged: the work landed, then was reverted). */
  reverted: number;
  /** Decided jobs with no terminal outcome in the retained jobs tail — still running or never launched. */
  unresolved: number;
}

/**
 * Route-decision outcome correlation: each waiting job counts once, by its
 * latest in-window decision, and joins the job id to the newest recorded
 * outcome in the retained jobs.jsonl tail. `overrides` counts how often the
 * market left a hint; this answers whether those routed jobs merged.
 */
interface UnfedDecisionOutcomes {
  /** False when metrics/work-market.jsonl is absent or unreadable. */
  available: boolean;
  /** False when metrics/jobs.jsonl is absent or unreadable; every decided job then reads unresolved. */
  jobsAvailable: boolean;
  /** True when the jobs ledger exceeded the retained tail: outcome joins are a lower bound. */
  jobsTruncated: boolean;
  /** Latest in-window route decisions collapsed per job (same window as overrides). */
  decided: number;
  /** Chosen lane equals the declared preferred lane. */
  hinted: UnfedDecisionOutcomeTally;
  /** The decision recorded a well-formed lane_override (left the hint with a reason). */
  overridden: UnfedDecisionOutcomeTally;
  /** A lane was chosen with no declared preference to honor. */
  open: UnfedDecisionOutcomeTally;
  /** The latest decision chose no lane (e.g. no_runnable_lane); never joined as a route. */
  unrouted: UnfedDecisionOutcomeTally;
  /** A lane was chosen off a declared preference with no well-formed override record — the market's own account is incomplete. */
  unexplained: UnfedDecisionOutcomeTally;
  /** Overridden decided count by override reason (same reasons as overrides.byReason). */
  byReason: Record<string, number>;
  /** Outcome tallies per recorded work_class; 'unclassified' holds decisions without a valid class. */
  byClass: Record<string, UnfedDecisionOutcomeTally>;
}

/** One lane the market rejected for decided jobs, with its reason tally. */
interface UnfedRejectionLane {
  lane: string;
  /** Distinct jobs whose latest in-window decision rejected this lane. */
  jobs: number;
  /** Rejection reason counts for this lane, per job-lane pair. */
  reasons: Record<string, number>;
}

/**
 * Per-lane rejection accounting over the window's route_decision rows. The
 * market records every lane it would not run each job on, with the reason
 * codes that say why — evidence the overrides and outcome folds do not
 * carry. Each job counts once, by its latest in-window decision (the same
 * collapse `overrides` and `decisionOutcomes` use), so a job that waited
 * for hours is not re-counted every tick.
 */
interface UnfedRejections {
  /** False when metrics/work-market.jsonl is absent or unreadable. */
  available: boolean;
  /** Latest in-window route decisions collapsed per job (same set as overrides.decided). */
  decided: number;
  /** Of those, decisions that chose no lane. */
  unrouted: number;
  /** Rejected-lane tallies, most jobs first. */
  lanes: UnfedRejectionLane[];
  /** Jobs affected per reason code: a job counts once per reason however many lanes rejected it. */
  byReason: Record<string, number>;
}

/** One hinted->target lane pair Leader re-hints took in the window, with its reason. */
interface UnfedRerouteLane {
  /** Hint the row carried before the re-hint; null for open (undeclared) work. */
  from: string | null;
  /** Lane the Leader re-hinted the row toward. */
  to: string;
  /** Expiring-quota reason that drove the move (expiring_included_quota or expiring_reset_bank). */
  reason: string;
  /** queue_reroute receipts that took this route. */
  receipts: number;
  /** Distinct jobs among those receipts. */
  jobs: number;
}

/**
 * queue_reroute accounting over the window's work-market.jsonl rows: the
 * Leader's own lane moves. routeExpiringCapacity re-hints READY rows toward
 * under-target included lanes ahead of an expiring quota deadline and
 * appends one receipt per moved row — an event the market's route_decision
 * stream never records, so `overrides`, `claims` and `decisionOutcomes`
 * cannot see it, and the rewritten hint then reads as an ordinary
 * preferred_lane the market honored. Each receipt is one applied re-hint
 * (a route_decision re-states every waiting job each tick; a re-hint
 * happens once per move), so every valid row counts while `jobs` reports
 * the distinct jobs touched.
 */
interface UnfedReroutes {
  /** False when metrics/work-market.jsonl is absent or unreadable. */
  available: boolean;
  /** Valid queue_reroute receipts in the window. */
  receipts: number;
  /** Distinct jobs the receipts re-hinted. */
  jobs: number;
  /** Receipts by expiring-quota reason code. */
  byReason: Record<string, number>;
  /** Receipts by hinted->target lane and reason, largest first. */
  lanes: UnfedRerouteLane[];
  /**
   * Receipts whose rewrite moved the job's cost ceiling off a
   * metered-permitting value — `max_cost_class_before` null (the market's
   * metered default) or 'metered' — to the pinned 'included', revoking
   * metered fallback. Null when no in-window receipt carried the
   * well-formed `max_cost_class_before`/`max_cost_class_after` pair
   * (writers predating the disclosure), so unknown stays unknown rather
   * than reading as a fabricated zero.
   */
  costClassPinned: number | null;
}

/**
 * The runs-volume disk reading behind the `.diskguard` evidence — the
 * shared `RunsDiskGate` shape (`src/core/fleet/disk-gate.ts`): dispatchd
 * samples the volume once per process start and writes a job's
 * `queue/run/<job>.diskguard` mark only while its reuse-only gate is
 * active, but the mark persists after the volume recovers until the job
 * launches, so a carried mark is live evidence only while the volume
 * still reads below the reuse-only threshold (`reuseOnly` is that live
 * verdict at read time; all three fields stay null when the volume could
 * not be measured — an unmeasured gate keeps marks as evidence, the same
 * fail-closed read dispatchd applies to its own statvfs). The report's
 * `diskGate` prefers dispatchd's own published sample — status.json's
 * `admission.disk_free_gb`, the frozen figure its verdict derives from —
 * over the caller's live read, which is the fallback when the snapshot
 * carries no usable figure.
 */
type UnfedDiskGate = RunsDiskGate;

export interface UnfedReport {
  schema: typeof FLEET_UNFED_SCHEMA;
  readOnly: true;
  resourcePlan?: { lane: string; running: number | null; target: number | null; unfedSlots: number | null }[] | null;
  /**
   * `dispatcher`: the tick's own verdict from status.json, with reason codes.
   * `derived`: computed here from lane counts and ready.tsv, because the
   * running dispatcher does not publish the block.
   */
  source: 'dispatcher' | 'derived';
  /** True when a derived report also recomputed reason codes from market inputs (slots.json and friends). */
  derivedReasons: boolean;
  /**
   * status.json's `last_tick` as ISO-8601, or null when absent or unparseable.
   * Every "now" figure in this report is only as current as this timestamp.
   */
  statusAsOf: string | null;
  /**
   * Whether the snapshot is fresh enough to describe now: `last_tick` parses,
   * is not in the future, and is within STATUS_FRESH_MS of the evaluation
   * instant — the same rule metrics-glance and the spend projection apply.
   * Null when no evaluation clock was supplied (market.nowMs): freshness stays
   * unknown rather than guessed.
   */
  statusFresh: boolean | null;
  /**
   * The fleet-wide stop in effect this tick, in the dispatcher's own codes:
   * `admission_stopped` when the launch gate (pause, disk hard stop or a
   * tripped load gate) kept the market from running, `global_admission` when
   * the per-tick launch budget or fleet-wide cap was spent. Read from
   * status.json's own admission verdict, with published blocked codes as
   * fallback evidence. Null when no stop is recorded.
   */
  fleetStop: FleetStopCode | null;
  /**
   * Why the recorded fleet stop fired, in the dispatcher's own words where
   * it kept them: the PAUSE file's parsed reasons (the same parse
   * pause-state.ts applies), the admission gate's reasons, the joined
   * `admission.reason`, or the cap/launch-budget comparison — bounded plain
   * text assembled only from status.json's own fields. Null when no stop
   * was recorded or the stop kept no readable detail.
   */
  fleetStopWhy: string | null;
  /** Ready rows still waiting (market-evaluated rows; see invalidRows). */
  waiting: number | null;
  /**
   * Ready rows the work market cannot evaluate — a malformed job id, tier or
   * requirements spec, including a router-queue envelope that fails
   * validation, plus rows dispatchd's candidate gate rejects (missing repo
   * clone, prompt outside queue/prompts or prompt file absent) when the
   * caller supplied admission verdicts. They never launch; a
   * market-evaluated tick excludes them from `waiting`, exactly like the
   * dispatcher's `_waiting` set. On an admission-stopped tick the
   * dispatcher counts them anyway (its stopped `_waiting` never parses
   * requirements), so they can appear in `waiting` while still being listed
   * here.
   */
  invalidRows: number | null;
  /**
   * Market-evaluated waiting rows whose job id carries the dispatcher's
   * `.diskguard` mark in queue/run — dispatchd's disk reuse-only gate
   * deferred them before market selection and has not launched them since
   * (the mark clears on launch). The count is the carried marks themselves:
   * a mark is live deferral evidence only while `diskGate.reuseOnly` is not
   * false — on a recovered volume the mark is a stale leftover that records
   * ordinary market codes instead of `disk_guarded` and can count as
   * `feedable`. Null when the queue/run listing or ready.tsv is unavailable.
   */
  diskGuardedRows: number | null;
  /**
   * The runs-volume disk reading behind the `.diskguard` evidence (see
   * `UnfedDiskGate`): whether the volume still reads below dispatchd's
   * reuse-only threshold, with the free space and threshold it was computed
   * from — dispatchd's own published `admission.disk_free_gb` sample when
   * status.json carries it (the frozen figure its verdict derives from),
   * else the caller's live read. Null when neither source measured;
   * an unmeasured reading keeps marks as evidence rather than guessing
   * the gate state.
   */
  diskGate: UnfedDiskGate | null;
  unfedLanes: string[];
  /** Upper bound from lane headroom and waiting rows, capped by total waiting work. */
  unfedSlots: number | null;
  /** Unfed lanes with at least one waiting-elsewhere row they do not reject. */
  feedableLanes: string[];
  /**
   * Upper bound on slots feedable work could fill: each unfed lane's smaller
   * count of headroom and feedable rows, capped by total waiting work because
   * lanes can see the same rows. Null when any lane's feedable count is
   * unknown, or the waiting total cannot bound a positive estimate.
   */
  feedableSlots: number | null;
  resources: UnfedResource[];
  /** Whether older work-market journal bytes were omitted from the window folds. */
  marketTruncated: boolean;
  history: UnfedHistory;
  /** lane_override accounting over the same window's route_decision rows. */
  overrides: UnfedOverrides;
  /** lane_override accounting over the same window's jobs.jsonl claim events. */
  claims: UnfedClaims;
  /** Route-decision outcome correlation over the same window's decisions joined to jobs.jsonl outcomes. */
  decisionOutcomes: UnfedDecisionOutcomes;
  /** Per-lane rejection accounting over the same window's route_decision rows. */
  rejections: UnfedRejections;
  /** Leader re-hint accounting over the same window's queue_reroute rows. */
  reroutes: UnfedReroutes;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Bump one journal-supplied reason code's count in a `Record<string,
 * number>` tally. Codes are validated only by the market reason-code
 * shape (`MARKET_REASON_CODE`), which admits `constructor` — the one
 * Object.prototype member that spelling reaches — so a plain `{}` tally
 * resolves the inherited constructor through `in`, `!== undefined` and
 * `?? 0` reads, and `+ by` then concatenates a string into a field the
 * report schema types as numbers. Own-property checks keep every tally
 * numeric; a code already counted still updates past the cap while a new
 * one respects it. `cap` bounds distinct codes where the fold sets one
 * (MAX_CODES); pass null where the tally is bounded by its input rows
 * instead — the per-tick derived maps in currentUnfed carry no code cap.
 */
const bumpReason = (tally: Record<string, number>, code: string, by = 1, cap: number | null = MAX_CODES): void => {
  const own = Object.hasOwn(tally, code);
  if (!own && cap !== null && Object.keys(tally).length >= cap) return;
  const prior = own ? (tally[code] ?? 0) : 0;
  tally[code] = prior + by;
};

function utilization(running: number, target: number): number | null {
  return target > 0 ? Math.round(Math.min(1, running / target) * 1000) / 1000 : null;
}

/**
 * Dispatcher ready.tsv rows: job, repo, lane hint, tier, prompt[, requirements].
 * Parked rows are not runnable. The hint is each row's resolved preferred_lane
 * (the requirements column — or the router-queue.md envelope for a spec-less
 * row — may override the lane column), matching the dispatcher's own unfed
 * accounting. Rows the market would reject (bad job id, tier, spec or a
 * dispatchd candidate-gate verdict supplied through `admission`) are
 * counted in `invalid`. Each job contributes once, using its first valid row.
 */
export function readyHints(readyTsv: string, routerQueue?: string | null,
  promptTexts?: ReadonlyMap<string, string> | null, admission?: ReadyAdmission | null,
  retryBlocks?: ReadonlyMap<string, ReadonlyMap<string, string>> | null,
  emptySkips?: ReadonlyMap<string, string> | null,
  deadJobs?: ReadonlyMap<string, string> | null,
  worktrees?: ReadonlyMap<string, string> | null,
  activeAttempts?: ReadonlySet<string> | null,
  duplicateRequests?: ReadonlyMap<string, string> | null,
  repoPauses?: ReadonlySet<string> | null,
  recoveryWaits?: ReadonlySet<string> | null,
  terminalNoops?: ReadonlyMap<string, string> | null,
  precheckSkips?: ReadonlySet<string> | null,
  launchHolds?: ReadonlyMap<string, string> | null,
  parks?: ReadonlyMap<string, string> | null,
  recuts?: ReadonlyMap<string, string> | null,
  targetWaits?: ReadonlyMap<string, string> | null,
  inflight?: ReadonlyMap<string, string> | null):
  { waiting: number; byLane: Map<string, number>; rows: ReadyMarketRow[]; invalid: number } {
  const { rows: parsed, invalid } = parseReadyMarketRows(readyTsv, routerQueue, promptTexts, admission, retryBlocks, emptySkips, deadJobs, worktrees, activeAttempts, duplicateRequests, repoPauses, recoveryWaits, terminalNoops, precheckSkips, launchHolds, parks, recuts, targetWaits, inflight);
  const jobs = new Set<string>();
  const rows: ReadyMarketRow[] = [];
  const byLane = new Map<string, number>();
  for (const row of parsed) {
    if (jobs.has(row.id)) continue;
    jobs.add(row.id);
    rows.push(row);
    const lane = row.hint ?? '';
    byLane.set(lane, (byLane.get(lane) ?? 0) + 1);
  }
  return { waiting: rows.length, byLane, rows, invalid };
}

/**
 * The fleet-stop verdict status.json carries, in the dispatcher's own codes.
 * `admission_stopped`: dispatchd's launch gate (PAUSE file, disk hard stop or
 * a tripped load gate — disk feeds the gate's reasons) failed before the
 * market ran, so every waiting row recorded admission_stopped on every unfed
 * lane. `global_admission`: the market ran but the per-tick launch budget or
 * the fleet-wide cap was spent; rows evaluated after the limit record
 * global_admission on every lane. Null when the tick admitted work or
 * published no admission verdict (older dispatcher).
 */
function fleetStopVerdict(data: Record<string, unknown>): FleetStopCode | null {
  if (data.paused) return 'admission_stopped';
  const admission = isRecord(data.admission) ? data.admission : null;
  if (admission === null || (admission.ts !== undefined && admission.ts !== data.last_tick)) return null;
  const { admit, decision } = admission;
  if (!validDispatcherAdmissionDecision(admit, decision)) return null;
  const gateReason = admission.gate_reason;
  if (typeof gateReason === 'string' && gateReason.trim().length > 0) return 'admission_stopped';
  const cap = count(admission.cap) ? admission.cap : null;
  const running = count(admission.running) ? admission.running : null;
  const launched = Array.isArray(data.launched_this_tick) ? data.launched_this_tick.length : null;
  const claimLimit = count(admission.claim_limit) ? admission.claim_limit : null;
  if ((cap !== null && running !== null && running >= cap)
      || (launched !== null && claimLimit !== null && launched >= claimLimit)
      || admission.admit === false || admission.decision === 'stop') {
    return 'global_admission';
  }
  return null;
}

/** Read the fleet-stop code back out of dispatcher-published blocked reasons. */
function publishedFleetStop(resources: readonly UnfedResource[]): FleetStopCode | null {
  let global = false;
  for (const r of resources) {
    if (r.blocked['admission_stopped']) return 'admission_stopped';
    if (r.blocked['global_admission']) global = true;
  }
  return global ? 'global_admission' : null;
}

/** One line of dispatcher- or operator-authored reason text, bounded for the report. */
function clipReason(value: string, max = 240): string {
  const plain = Array.from(value, char => {
    const code = char.codePointAt(0)!;
    return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029 ? ' ' : char;
  }).join('').replace(/\s+/g, ' ').trim();
  const points = Array.from(plain);
  return points.length > max ? `${points.slice(0, max - 1).join('')}…` : plain;
}

/**
 * The recorded reason a tick's fleet stop fired, assembled only from
 * status.json's own fields: the `paused` marker parsed exactly like the
 * PAUSE file pause-state.ts reads, the same-tick admission block's
 * `gate_reason`/`reason`, and — when the dispatcher kept no reason string —
 * the cap and launch-budget comparisons fleetStopVerdict already reads.
 * Null when the stop carried no readable detail; the caller keeps its
 * generic wording rather than inventing a cause.
 */
function stopWhy(data: Record<string, unknown>): string | null {
  const clauses: string[] = [];
  const paused = data.paused;
  if (typeof paused === 'string' && paused.trim().length > 0) {
    const p = parsePauseFile(paused);
    const since = p.since === null ? '' : `, since ${p.since}`;
    clauses.push(p.reasons.length > 0
      ? `pause file: ${clipReason(p.reasons.join('; '))}${since}`
      : `pause file on${since}`);
  } else if (paused === true) {
    clauses.push('pause file on');
  } else if (paused) {
    clauses.push('pause recorded');
  }
  const admission = isRecord(data.admission) ? data.admission : null;
  // The same tick guard fleetStopVerdict applies: a stale or foreign
  // admission block is not this tick's stop evidence.
  const tickAdmission = admission !== null &&
    (admission.ts === undefined || admission.ts === data.last_tick) ? admission : null;
  const gate = tickAdmission?.gate_reason;
  if (typeof gate === 'string' && gate.trim().length > 0) {
    clauses.push(`admission gate: ${clipReason(gate)}`);
  }
  const reason = tickAdmission?.reason;
  if (clauses.length === 0 && typeof reason === 'string' && reason.trim().length > 0) {
    clauses.push(clipReason(reason));
  }
  if (clauses.length === 0 && tickAdmission !== null) {
    const launched = Array.isArray(data.launched_this_tick) ? data.launched_this_tick.length : null;
    const claimLimit = count(tickAdmission.claim_limit) ? tickAdmission.claim_limit : null;
    if (launched !== null && claimLimit !== null && launched >= claimLimit) {
      clauses.push(`launch budget spent: ${launched} launches reached claim_limit ${claimLimit}`);
    }
    const cap = count(tickAdmission.cap) ? tickAdmission.cap : null;
    const running = count(tickAdmission.running) ? tickAdmission.running : null;
    if (cap !== null && running !== null && running >= cap) {
      clauses.push(`fleet cap reached: running ${running} >= cap ${cap}`);
    }
  }
  return clauses.length === 0 ? null : clipReason(clauses.join('; '), 400);
}

/**
 * The current picture from queue/status.json and queue/ready.tsv (null when unavailable).
 * Throws when status.json has no usable lanes map. `market` carries the
 * dispatcher's own input files; when present and slots.json parses, a derived
 * report recomputes per-lane reason codes instead of leaving them unknown.
 * `diskGuarded` is the set of job ids carrying the dispatcher's `.diskguard`
 * mark (see `diskGuardedJobIds` in lane-starve.ts); when it is a set, derived
 * blocked codes name the observed disk gate (`disk_guarded`) for those rows
 * instead of the post-selection deferral they never reached, and the report
 * totals them in `diskGuardedRows`. Pass `null`/omit when the queue/run
 * listing is unavailable — the counts then stay null, never a guessed zero.
 * `diskGate` is the runs-volume reading behind the marks (see `UnfedDiskGate`):
 * a carried mark is live evidence only while `reuseOnly` is not false — the
 * gate writes the mark when it defers a job but leaves it in place after the
 * volume recovers until the job launches, so on a recovered volume the mark
 * is a stale leftover that records ordinary market codes and can count as
 * `feedable`. The reading prefers dispatchd's own published
 * `admission.disk_free_gb` — the sample it froze at process start, the
 * figure its `disk_reuse_only` verdict derives from — over the caller's
 * live `statvfs`, which stays the fallback when the snapshot carries no
 * usable figure: the daemon's verdict is frozen while the volume moves, so
 * a fresh read can call a live mark stale (or a stale mark live) against a
 * verdict dispatchd is not applying. An unmeasured gate (`null`/`reuseOnly:
 * null`) keeps marks as evidence, matching dispatchd's fail-closed disk
 * read.
 * Published `unfed_capacity` blocks stay the dispatcher's own verdict: the
 * live mark set is not folded into them.
 */
export function currentUnfed(statusJson: string, readyTsv: string | null, market?: UnfedMarketInputs, diskGuarded?: ReadonlySet<string> | null, diskGate?: UnfedDiskGate | null): Omit<UnfedReport, 'marketTruncated' | 'history' | 'overrides' | 'claims' | 'decisionOutcomes' | 'rejections' | 'reroutes'> {
  const data: unknown = JSON.parse(statusJson);
  if (!isRecord(data) || !isRecord(data.lanes)) throw new Error('invalid status');
  const tickMs = typeof data.last_tick === 'string' ? Date.parse(data.last_tick) : NaN;
  const statusAsOf = Number.isFinite(tickMs) ? new Date(tickMs).toISOString() : null;
  const nowMs = market?.nowMs;
  const statusFresh = nowMs === undefined || !Number.isFinite(nowMs) ? null
    : data.schema === 'dispatchd.status.v1' && Number.isFinite(tickMs) && nowMs >= tickMs && nowMs - tickMs <= STATUS_FRESH_MS;
  const published = isRecord(data.unfed_capacity) ? data.unfed_capacity : null;
  // status.json's admission block carries dispatchd's codex-local gate
  // verdicts (local_mid, local_mid_cap, codex_local_healthy) — the same
  // scalars its per-row market loop applies, so the replay can name
  // local_unhealthy/local_scope_unavailable instead of guessing.
  const ctx = published === null
    ? marketContext(market === undefined ? undefined
      : { ...market, ...admissionLocalGates(data.admission, data.last_tick) })
    : null;
  const operatorHolds = ctx === null
    ? new Set((market?.hold ?? '').split(/\s+/u).filter(Boolean)) : null;
  const stop = fleetStopVerdict(data);
  // An admission-stopped tick never ran the market: the dispatcher's own
  // _waiting then uses the raw lane column from JID+tier-valid rows.
  const strict = readyTsv === null ? null : readyHints(readyTsv, market?.routerQueue, market?.promptTexts, market?.admission, market?.retryBlocks, market?.emptySkips, market?.deadJobs, market?.worktrees, market?.activeAttempts, market?.duplicateRequests, market?.repoPauses, market?.recoveryWaits, market?.terminalNoops, market?.precheckSkips, market?.launchHolds, market?.parks, market?.recuts, market?.targetWaits, market?.inflight);
  const hints = strict !== null && readyTsv !== null && published === null && stop === 'admission_stopped'
    ? { ...stoppedReadyHints(readyTsv), rows: strict.rows, invalid: strict.invalid }
    : strict;
  const publishedLanes = published && isRecord(published.lanes) ? published.lanes : {};
  // A `.diskguard` mark is live deferral evidence only while dispatchd's
  // reuse-only gate is still active. The gate froze its disk_free_gb at
  // process start and publishes it on every status.json admission block —
  // the figure the verdict derives from — so that published sample is the
  // better evidence: the daemon's verdict stays frozen while the volume
  // moves, and a fresh statvfs can call a live mark stale (or a stale mark
  // live) against a verdict dispatchd is not applying. The gate writes the
  // mark when it defers a job but leaves it in place after recovery until
  // the job launches, so a mark under an inactive verdict is a stale
  // leftover, not a current block. An unmeasured gate keeps marks as
  // evidence — the same fail-closed read dispatchd applies when its own
  // statvfs fails.
  const gate = diskGateFromPublished(publishedDiskFreeGb(data.admission)) ?? diskGate ?? null;
  const marksLive = gate?.reuseOnly !== false;
  const waiting = published === null ? hints?.waiting ?? null
    : count(published.waiting) ? published.waiting : null;
  const resources: UnfedResource[] = [];
  for (const [lane, value] of Object.entries(data.lanes)) {
    if (!LANE.test(lane) || !isRecord(value) || !count(value.running)) throw new Error('invalid lane');
    if (!count(value.target)) throw new Error('invalid lane');
    const tickTarget = laneLaunchTarget(value.target, count(value.effective_target) ? value.effective_target : null);
    const slot = ctx?.slots[lane];
    const configuredTarget = isRecord(slot) && count(slot.target) ? slot.target : null;
    const hardCap = isRecord(slot) && count(slot.hard_cap) ? slot.hard_cap : null;
    const target = laneLaunchTarget(laneLaunchTarget(tickTarget, configuredTarget), hardCap);
    const statusHeld = value.held === true;
    // dispatchd fills a missing slots.json lane with its defaults, so an
    // absent entry still has a market view. A present non-object entry is one
    // the dispatcher cannot read: its eligibility reasons stay unknown rather
    // than being replayed against invented defaults. Holds still apply.
    const view = ctx === null || (slot !== undefined && !isRecord(slot)) ? null
      : marketLaneView(lane, value.running, target, statusHeld, ctx,
        typeof value.healthy === 'boolean' ? value.healthy : null);
    const held = view?.held ?? (statusHeld || (ctx?.holds ?? operatorHolds)?.has(lane) === true);
    const headroom = Math.max(0, target - value.running);
    const readyHinted = hints === null ? null : hints.byLane.get(lane) ?? 0;
    const entry = publishedLanes[lane];
    const canBeUnfed = headroom > 0 && !held;
    // work_market.unfed_capacity only counts waiting work for a lane that
    // was unheld with headroom in that tick, and sets `unfed` exactly when the
    // count is positive. A record that breaks either rule is not that tick's
    // evidence. The check uses the tick's own hold and headroom: a HOLD file
    // written since then does not discredit what the tick observed.
    const tickHeadroom = Math.max(0, tickTarget - value.running);
    const tickOpen = tickHeadroom > 0 && !statusHeld;
    const consistentEntry = isRecord(entry) &&
      (entry.running === undefined || entry.running === value.running) &&
      (entry.target === undefined || entry.target === tickTarget) &&
      (entry.headroom === undefined || entry.headroom === tickHeadroom) &&
      (entry.held === undefined || entry.held === statusHeld) &&
      (tickOpen || entry.waiting_elsewhere === 0) &&
      (entry.unfed === undefined || entry.unfed === (count(entry.waiting_elsewhere) && entry.waiting_elsewhere > 0));
    // The live ready file may already differ from the dispatcher's tick.
    let waitingElsewhere: number | null = canBeUnfed && waiting !== 0 ? null : 0;
    let blocked: Record<string, number> = {};
    let hintedBlocked: Record<string, number> | null = null;
    if (consistentEntry && count(entry.waiting_elsewhere) &&
        (waiting === null || entry.waiting_elsewhere <= waiting)) {
      waitingElsewhere = entry.waiting_elsewhere;
      blocked = codes(entry.blocked, waitingElsewhere);
    } else if (!published && hints !== null && readyHinted !== null && canBeUnfed) {
      waitingElsewhere = hints.waiting - readyHinted;
      // A fleet stop outranks every per-lane code: the dispatcher never ran
      // (or never launched past) the market, so eligibility was not the
      // binding constraint for the rows still waiting. The lane's own hinted
      // rows carry the same stamp `blocked` gives elsewhere rows.
      if (stop !== null) {
        if (waitingElsewhere > 0) blocked[stop] = waitingElsewhere;
        hintedBlocked = readyHinted > 0 ? { [stop]: readyHinted } : {};
      } else if (view !== null) {
        hintedBlocked = {};
        for (const row of hints.rows) {
          const rowCodes = derivedRowCodes(row, lane, view);
          const guarded = marksLive && diskGuarded != null && diskGuarded.has(row.id);
          // Rows hinting this lane answer "why did my hinted work not run
          // here"; every other row keeps feeding `blocked`/`feedable`.
          const map = row.hint === lane ? hintedBlocked : blocked;
          // dispatchd consults the disk reuse-only mark before the market
          // and before its fix_main/drain same-target deferrals, so a
          // guarded row the replay would otherwise defer pre-market
          // records the observed disk verdict instead — the same masking
          // deferred_after_selection already gets.
          let masked = false;
          for (const code of rowCodes) {
            // A disk-guarded row the market would have passed did not wait on
            // a post-selection gate — dispatchd's disk reuse-only mark
            // deferred it before the market ran. Name the observed gate so
            // feedable does not count a row that cannot launch.
            const effective = guarded && DISK_DEFER_CODES.has(code) ? 'disk_guarded' : code;
            if (effective !== code) masked = true;
            bumpReason(map, effective, 1, null);
          }
          // The mark is observed evidence independent of the market replay:
          // a guarded row this lane would reject anyway still records it —
          // unless a masked verdict already counted the mark once.
          if (guarded && !masked) {
            bumpReason(map, 'disk_guarded', 1, null);
          }
        }
      }
    }
    resources.push({
      lane, running: value.running, target, held, utilization: utilization(value.running, target), headroom,
      readyHinted, waitingElsewhere, unfed: canBeUnfed && (waitingElsewhere === null ? null : waitingElsewhere > 0), blocked,
      hintedBlocked,
      // `deferred_after_selection` is the one blocked code that means "this
      // lane did not reject the row" — every other code is a rejection. A
      // lane with waiting rows elsewhere but no blocked codes at all never
      // had per-row eligibility evaluated, so its feedable count stays
      // unknown rather than reading as zero.
      feedable: waitingElsewhere === null ? null
        : waitingElsewhere === 0 ? 0
        : Object.keys(blocked).length === 0 ? null
        : blocked['deferred_after_selection'] ?? 0,
    });
  }
  resources.sort((a, b) => a.lane.localeCompare(b.lane));
  const unfed = resources.filter(r => r.unfed === true);
  const slotBound = unfed.reduce((sum, r) => sum + Math.min(r.headroom, r.waitingElsewhere ?? 0), 0);
  const feedableBound = unfed.reduce((sum, r) => sum + Math.min(r.headroom, r.feedable ?? 0), 0);
  // An admission stop outranks a spent budget or cap from either source: the
  // market never ran, so it is the binding constraint for that tick.
  const laneStop = publishedFleetStop(resources);
  const fleetStop = stop === 'admission_stopped' || laneStop === 'admission_stopped'
    ? 'admission_stopped' : stop ?? laneStop;
  return {
    schema: FLEET_UNFED_SCHEMA,
    readOnly: true,
    source: published ? 'dispatcher' : 'derived',
    derivedReasons: ctx !== null && readyTsv !== null,
    statusAsOf,
    statusFresh,
    fleetStop,
    // status.json's reason describes its own verdict. When published codes
    // raised the verdict past it, that text would name the wrong stop.
    fleetStopWhy: fleetStop === null || (stop !== null && stop !== fleetStop) ? null : stopWhy(data),
    waiting,
    invalidRows: strict?.invalid ?? null,
    diskGuardedRows: diskGuarded == null || hints === null ? null
      : hints.rows.reduce((n, row) => n + (diskGuarded.has(row.id) ? 1 : 0), 0),
    diskGate: gate,
    unfedLanes: unfed.map(r => r.lane),
    unfedSlots: resources.some(r => r.unfed === null) ? null
      : waiting === null ? (slotBound === 0 ? 0 : null) : Math.min(waiting, slotBound),
    feedableLanes: unfed.filter(r => (r.feedable ?? 0) > 0).map(r => r.lane),
    feedableSlots: resources.some(r => r.feedable === null) ? null
      : waiting === null ? (feedableBound === 0 ? 0 : null) : Math.min(waiting, feedableBound),
    resources,
  };
}

/** Exit status for the live verdict in a successfully read unfed report. */
export function unfedExitCode(report: UnfedReport): 0 | 1 | 2 {
  if (report.statusFresh !== true) return 2;
  if (report.unfedLanes.length > 0) return 1;
  return report.unfedSlots === null ? 2 : 0;
}

/**
 * Fold `unfed_capacity` rows from metrics/work-market.jsonl over a window.
 * Null text means the file was absent or unreadable. Malformed rows are skipped.
 * The last usable snapshot for each dispatcher tick wins.
 */
export function foldUnfedHistory(jsonl: string | null, nowMs: number, windowHours: number): UnfedHistory {
  const history: UnfedHistory = { windowHours, available: jsonl !== null, ticks: 0, lanes: [] };
  if (jsonl === null) return history;
  const until = nowMs / 1000;
  const since = until - windowHours * 3600;
  const ticks = new Map<number, ReturnType<typeof unfedTickLanes>>();
  const lanes = new Map<string, UnfedHistoryLane & { last: number }>();
  for (const line of jsonl.split('\n')) {
    // Cheap prefilter: the file is mostly route decisions.
    if (!line.includes('"unfed_capacity"')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || row.schema !== 'work-market.v1' || row.event !== 'unfed_capacity') continue;
    const ts = row.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < since || ts > until) continue;
    const snapshot = unfedTickLanes(row);
    if (snapshot.length > 0) ticks.set(ts, snapshot);
  }
  history.ticks = ticks.size;
  for (const [ts, snapshot] of ticks) {
    for (const { lane, slots, blocked } of snapshot) {
      const entry = lanes.get(lane) ?? { lane, unfedTicks: 0, slotTicks: 0, lastUnfedAt: null, blocked: {}, last: 0 };
      entry.unfedTicks++;
      entry.slotTicks += slots;
      entry.last = Math.max(entry.last, ts);
      for (const [code, n] of Object.entries(blocked)) {
        bumpReason(entry.blocked, code, n);
      }
      lanes.set(lane, entry);
    }
  }
  history.lanes = [...lanes.values()]
    .map(({ last, ...entry }) => ({ ...entry, lastUnfedAt: new Date(last * 1000).toISOString() }))
    .sort((a, b) => b.slotTicks - a.slotTicks || a.lane.localeCompare(b.lane));
  return history;
}

/** work_class values the market producer writes (contrib/mac/work_market.py requirements). */
const MARKET_WORK_CLASSES: ReadonlySet<string> = new Set(['bulk', 'standard', 'judgment']);

/** One job's latest in-window route decision, with the fields outcome joins need. */
interface LatestRouteDecision {
  ts: number;
  override: { from: string | null; to: string; reason: string } | null;
  /** Declared preferred lane, or null when the job carried an open hint. */
  preferred: string | null;
  /** Lane the market chose, or null when the decision routed nowhere. */
  chosen: string | null;
  /** The fleet cap or per-tick launch limit overrode the market decision. */
  globallyBlocked: boolean;
  /** Recorded work_class when it is one of the market's closed values. */
  workClass: string | null;
  /** Lanes the market rejected for this job, with their recorded reason codes. */
  rejected: { lane: string; codes: string[] }[];
}

const laneField = (value: unknown): string | null =>
  typeof value === 'string' && LANE.test(value) ? value : null;

/**
 * A decision's `rejected_lanes` entries: each names a lane the market would
 * not run the job on, with the closed reason-code list that says why
 * (missing_capability, quota_exhausted, saturated, lower_rank, ...). Only
 * well-formed lane/code pairs survive — a malformed entry or code is
 * skipped, never guessed, matching the override and claim folds' strictness.
 */
const rejectedLanes = (value: unknown, chosen: string | null): { lane: string; codes: string[] }[] => {
  if (!Array.isArray(value)) return [];
  const out: { lane: string; codes: string[] }[] = [];
  const seenLanes = new Set<string>();
  for (const entry of value) {
    if (out.length >= MAX_CODES || !isRecord(entry)) continue;
    const lane = laneField(entry['lane']);
    const rawCodes = entry['reason_codes'];
    if (lane === null || lane === chosen || seenLanes.has(lane) || !Array.isArray(rawCodes)) continue;
    const seen = new Set<string>();
    const codes: string[] = [];
    for (const code of rawCodes) {
      if (codes.length >= MAX_CODES) break;
      if (typeof code === 'string' && CODE.test(code) && !seen.has(code)) {
        seen.add(code);
        codes.push(code);
      }
    }
    if (codes.length === 0) continue;
    seenLanes.add(lane);
    out.push({ lane, codes });
  }
  return out;
};

/**
 * Collapse work-market.jsonl route_decision rows to each job's latest
 * in-window decision. The dispatcher re-decides every waiting job each tick,
 * so rows collapse before counting — a job that waited for hours counts once,
 * by where the market currently sends it. For equal tick timestamps, the
 * later valid append wins. Rows outside the window, malformed
 * JSON, non-route_decision events and missing or malformed decision fields
 * are skipped. An explicit null lane is valid evidence.
 */
function latestRouteDecisions(jsonl: string, nowMs: number, windowHours: number): Map<string, LatestRouteDecision> {
  const until = nowMs / 1000;
  const since = until - windowHours * 3600;
  const latest = new Map<string, LatestRouteDecision>();
  for (const line of jsonl.split('\n')) {
    // Cheap prefilter: route decisions are the bulk of the file.
    if (!line.includes('"route_decision"')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || row.schema !== 'work-market.v1' || row.event !== 'route_decision') continue;
    const ts = row.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < since || ts > until) continue;
    const job = row.job;
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const prev = latest.get(job);
    if (prev !== undefined && prev.ts > ts) continue;
    const preferred = laneField(row.preferred_lane);
    const chosen = laneField(row.chosen_lane);
    if (chosen === null && row.chosen_lane !== null) continue;
    const globallyBlocked = chosen === null && Array.isArray(row.reason_codes)
      && row.reason_codes.includes('global_admission');
    // Requirements validation fails before the dispatcher can decode a lane hint.
    const invalidRequirements = row.chosen_lane === null && row.preferred_lane === undefined
      && Array.isArray(row.reason_codes) && row.reason_codes.includes('invalid_requirements');
    if (preferred === null && row.preferred_lane !== null && !invalidRequirements) continue;
    let override: LatestRouteDecision['override'] = null;
    if (preferred !== null && chosen !== null && preferred !== chosen && isRecord(row.override)) {
      const { from, to, reason } = row.override;
      if (from === preferred && to === chosen && typeof reason === 'string' && CODE.test(reason)) {
        override = { from: preferred, to: chosen, reason };
      }
    }
    const workClass = typeof row.work_class === 'string' && MARKET_WORK_CLASSES.has(row.work_class)
      ? row.work_class : null;
    latest.set(job, {
      ts,
      override,
      preferred,
      chosen,
      globallyBlocked,
      workClass,
      rejected: globallyBlocked ? [] : rejectedLanes(row.rejected_lanes, chosen),
    });
  }
  return latest;
}

/**
 * Fold `route_decision` rows from metrics/work-market.jsonl over a window:
 * lane_override accounting. Counts and lane/reason codes only; no job ids,
 * task text or credentials. Null text means the file was absent or unreadable;
 * malformed rows are skipped.
 */
export function foldMarketOverrides(jsonl: string | null, nowMs: number, windowHours: number): UnfedOverrides {
  const tally: UnfedOverrides = { available: jsonl !== null, decided: 0, overridden: 0, byReason: {}, lanes: [] };
  if (jsonl === null) return tally;
  const latest = latestRouteDecisions(jsonl, nowMs, windowHours);
  const pairs = new Map<string, UnfedOverrideLane>();
  for (const decision of latest.values()) {
    tally.decided++;
    const override = decision.override;
    if (override === null) continue;
    tally.overridden++;
    bumpReason(tally.byReason, override.reason);
    const key = `${override.from ?? ''}\t${override.to}\t${override.reason}`;
    const entry = pairs.get(key) ?? { from: override.from, to: override.to, reason: override.reason, jobs: 0 };
    entry.jobs++;
    pairs.set(key, entry);
  }
  tally.lanes = [...pairs.values()]
    .sort((a, b) => b.jobs - a.jobs || (a.from ?? '').localeCompare(b.from ?? '')
      || a.to.localeCompare(b.to) || a.reason.localeCompare(b.reason))
    .slice(0, MAX_OVERRIDE_LANES);
  return tally;
}

/**
 * Fold `claim`/`batch_claim` rows from metrics/jobs.jsonl over a window:
 * lane_override accounting at launch time — the record the dispatcher writes
 * when a claim actually leaves its hinted lane. `overrides` counts market
 * decisions; this counts what launched, including `batch_session` moves a
 * combined session makes after each member's own decision. The synthetic
 * RQ-BATCH-* session claim is excluded because members have their own events.
 * A launch-dedupe reservation counts only after a matching launch receipt.
 * A `batch_claim` naming an RQ-BATCH-* session is the same kind of
 * reservation: dispatchd journals it before the route lock and spawn, so it
 * counts only when that session's own `launch` receipt confirms the attempt;
 * a `launch_terminal` receipt — or a release that journals no receipt at all,
 * like a busy route lock — leaves the member uncounted, and the member's next
 * claim (solo or under a new batch id) is what counts. Member rows keyed by
 * job keep only the newest claim per session, so a re-batched attempt cannot
 * double-count one launch. Each re-launched job attempt counts again.
 * Timestamps are the ledger's ISO strings (parseLedgerTs handles dispatchd's
 * %z offset); rows outside the window, malformed fields and non-claim events
 * are skipped. A `launch` receipt no claim record can pair with still counts,
 * as `unclaimedLaunches`: every dispatcher version writes `launch`, but only
 * the dedupe protocol writes `claim`, so a ledger from an older pinned
 * dispatcher shows real launch activity here while `claimed` stays zero —
 * override accounting unknown, never "nothing launched". An RQ-BATCH-*
 * `launch` receipt with no pending member claims stays excluded like the
 * session claim itself. Null text means the file was absent or unreadable.
 * Counts and lane/reason codes only; no job ids, task text or credentials.
 */
export function foldClaimOverrides(
  jsonl: string | null, nowMs: number, windowHours: number, truncated = false,
): UnfedClaims {
  if (jsonl === null) {
    return { available: false, truncated: false, claimed: null, overridden: null, unclaimedLaunches: null, byReason: {}, lanes: [] };
  }
  const tally: UnfedClaims = {
    available: true, truncated,
    claimed: 0, overridden: 0, unclaimedLaunches: 0, byReason: {}, lanes: [],
  };
  const since = nowMs - windowHours * 3_600_000;
  const pairs = new Map<string, UnfedClaimLane>();
  const reservations = new Map<string, { row: Record<string, unknown>; at: number }>();
  // Member batch_claims waiting on their session's launch receipt, keyed by
  // batch id then member job so a re-batched attempt supersedes the stale one.
  const batchClaims = new Map<string, Map<string, { row: Record<string, unknown>; lane: string }>>();
  const recordClaim = (claim: Record<string, unknown>, lane: string): void => {
    tally.claimed++;
    const reason = claim.lane_override;
    if (typeof reason !== 'string' || !CODE.test(reason)) return;
    // lane_override is only meaningful with its recorded origin: absent or
    // malformed lane_hint means the pair cannot be named honestly.
    const hint = claim.lane_hint;
    if (hint !== null && (typeof hint !== 'string' || !LANE.test(hint))) return;
    if (hint === lane) return;
    tally.overridden++;
    bumpReason(tally.byReason, reason);
    const from = typeof hint === 'string' ? hint : null;
    const key = `${from ?? ''}\t${lane}\t${reason}`;
    const entry = pairs.get(key) ?? { from, to: lane, reason, claims: 0 };
    entry.claims++;
    pairs.set(key, entry);
  };
  for (const line of jsonl.split('\n')) {
    if (!line.includes('claim') && !line.includes('launch')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row)) continue;
    const { event } = row;
    if (event !== 'claim' && event !== 'batch_claim' && event !== 'launch' && event !== 'launch_terminal') continue;
    const job = row.job;
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    const batchJob = job.startsWith('RQ-BATCH-');
    // A batch session's own rows stay excluded except its launch receipts,
    // which settle the member batch_claims pending under the same id.
    if (batchJob && event !== 'launch' && event !== 'launch_terminal') continue;
    const at = parseLedgerTs(row.ts);
    if (at === null || at > nowMs) continue;
    if (batchJob) {
      const members = batchClaims.get(job);
      batchClaims.delete(job);
      if (event === 'launch' && row.launched !== false && at >= since && members !== undefined) {
        for (const member of members.values()) recordClaim(member.row, member.lane);
      }
      continue;
    }
    const pending = reservations.get(job);
    const supersedes = pending === undefined || at >= pending.at;
    if (supersedes) reservations.delete(job);
    if (row.launched === false || event === 'launch_terminal') continue;
    const lane = row.lane;
    if (typeof lane !== 'string' || !LANE.test(lane)) continue;
    if (event === 'claim' && row.launch_dedupe === true) {
      if (supersedes) reservations.set(job, { row, at });
      continue;
    }
    if (event === 'batch_claim') {
      const batch = row.batch;
      if (typeof batch === 'string' && batch.startsWith('RQ-BATCH-') && batch.length <= 200) {
        // Same reservation rule as launch_dedupe: the claim is journaled
        // before the route lock and spawn, so it counts only when the batch
        // session's own launch receipt confirms the attempt. A batch_claim
        // without a session id cannot be confirmed and counts as before.
        const members = batchClaims.get(batch) ?? new Map<string, { row: Record<string, unknown>; lane: string }>();
        members.set(job, { row, lane });
        batchClaims.set(batch, members);
        continue;
      }
    }
    if (at < since || (event === 'launch' && !supersedes)) continue;
    const claim = event === 'launch' ? pending?.row : row;
    if (!claim || claim.lane !== lane) {
      // Only a `launch` receipt reaches this branch — claim/batch_claim rows
      // always pair with themselves — so it is launch activity the claim
      // fold cannot attribute rather than a row to drop.
      if (event === 'launch') tally.unclaimedLaunches++;
      continue;
    }
    recordClaim(claim, lane);
  }
  tally.lanes = [...pairs.values()]
    .sort((a, b) => b.claims - a.claims || (a.from ?? '').localeCompare(b.from ?? '')
      || a.to.localeCompare(b.to) || a.reason.localeCompare(b.reason))
    .slice(0, MAX_OVERRIDE_LANES);
  return tally;
}

const MAX_CLASS_KEYS = 8;

const emptyOutcomeTally = (): UnfedDecisionOutcomeTally =>
  ({ decided: 0, known: 0, merged: 0, unmerged: 0, reverted: 0, unresolved: 0 });

const tallyOutcome = (
  tally: UnfedDecisionOutcomeTally,
  outcome: { merged: boolean | null; reverted: boolean | null } | undefined,
): void => {
  tally.decided++;
  if (outcome === undefined || outcome.merged === null) { tally.unresolved++; return; }
  tally.known++;
  if (outcome.merged) tally.merged++; else tally.unmerged++;
  if (outcome.reverted === true) tally.reverted++;
};

/**
 * Fold the window's route decisions against the retained jobs.jsonl tail:
 * outcome correlation for market routing. Each waiting job counts once, by
 * its latest in-window decision (the same collapse foldMarketOverrides
 * uses), then joins the job id to the newest recorded outcome — merged,
 * closed-unmerged or unresolved — dated from that decision through report
 * time via the router outcome fold, so revert
 * evidence keeps the same sticky-true semantics as `phm router outcomes`.
 * Groups partition the decided jobs: `hinted` chose the declared preferred
 * lane, `overridden` recorded a well-formed lane_override, `open` chose a
 * lane with no declared preference, `unrouted` chose no lane, and
 * `unexplained` left a declared preference with no well-formed override
 * record. `byReason` counts overridden jobs by override reason and `byClass`
 * tallies outcomes per recorded work_class ('unclassified' when absent or
 * outside the market's closed values). Counts and class/reason codes only;
 * no job ids, task text or credentials. Null market text means the journal
 * was absent or unreadable; null jobs text means no outcome join ran and
 * every decided job reads unresolved. jobsTruncated marks a retained-tail
 * lower bound on outcomes.
 */
export function foldDecisionOutcomes(
  marketJsonl: string | null,
  jobsJsonl: string | null,
  nowMs: number,
  windowHours: number,
  jobsTruncated = false,
): UnfedDecisionOutcomes {
  const report: UnfedDecisionOutcomes = {
    available: marketJsonl !== null,
    jobsAvailable: jobsJsonl !== null,
    jobsTruncated: jobsJsonl !== null && jobsTruncated,
    decided: 0,
    hinted: emptyOutcomeTally(),
    overridden: emptyOutcomeTally(),
    open: emptyOutcomeTally(),
    unrouted: emptyOutcomeTally(),
    unexplained: emptyOutcomeTally(),
    byReason: {},
    byClass: {},
  };
  if (marketJsonl === null) return report;
  const decisions = latestRouteDecisions(marketJsonl, nowMs, windowHours);
  const outcomes = new Map<string, { merged: boolean | null; reverted: boolean | null }>();
  if (jobsJsonl !== null && decisions.size > 0) {
    for (const outcome of foldRouterOutcomes(jobsJsonl, {
      verdictAsOfMs: nowMs,
      verdictSinceMsFor: job => {
        const decision = decisions.get(job);
        return decision === undefined ? undefined : decision.ts * 1000;
      },
    }).outcomes) {
      outcomes.set(outcome.job_id, { merged: outcome.merged, reverted: outcome.reverted });
    }
  }
  const bumpClass = (workClass: string | null, outcome: { merged: boolean | null; reverted: boolean | null } | undefined): void => {
    const key = workClass ?? 'unclassified';
    if (report.byClass[key] === undefined && Object.keys(report.byClass).length >= MAX_CLASS_KEYS) return;
    const tally = report.byClass[key] ??= emptyOutcomeTally();
    tallyOutcome(tally, outcome);
  };
  for (const [job, decision] of decisions) {
    report.decided++;
    const outcome = outcomes.get(job);
    const group = decision.chosen === null
      ? report.unrouted
      : decision.override !== null
        ? report.overridden
        : decision.preferred !== null && decision.chosen === decision.preferred
          ? report.hinted
          : decision.preferred === null
            ? report.open
            : report.unexplained;
    tallyOutcome(group, outcome);
    if (group === report.overridden && decision.override !== null) {
      bumpReason(report.byReason, decision.override.reason);
    }
    bumpClass(decision.workClass, outcome);
  }
  return report;
}

const MAX_REJECTION_LANES = 16;

/**
 * Fold `rejected_lanes` from the window's route_decision rows: for each
 * job's latest in-window decision, every lane the market rejected with its
 * recorded reason codes. `lanes` keeps the per-lane detail (a job counts
 * once under each lane that rejected it); `byReason` counts each job once
 * per reason across all its rejected lanes, so a job rejected by three
 * lanes for the same cause is one affected job, not three. A fleet admission
 * stop counts at job level because its lane ranking was provisional. Null text means
 * the journal was absent or unreadable; malformed rows and entries are
 * skipped. Counts and lane/reason codes only; no job ids, task text or
 * credentials.
 */
export function foldRouteRejections(
  marketJsonl: string | null,
  nowMs: number,
  windowHours: number,
): UnfedRejections {
  const report: UnfedRejections = { available: marketJsonl !== null, decided: 0, unrouted: 0, lanes: [], byReason: {} };
  if (marketJsonl === null) return report;
  const perLane = new Map<string, { jobs: number; reasons: Record<string, number> }>();
  for (const [, decision] of latestRouteDecisions(marketJsonl, nowMs, windowHours)) {
    report.decided++;
    if (decision.chosen === null) report.unrouted++;
    const jobReasons = new Set<string>(decision.globallyBlocked ? ['global_admission'] : []);
    for (const rej of decision.rejected) {
      const entry = perLane.get(rej.lane) ?? { jobs: 0, reasons: {} };
      entry.jobs++;
      for (const code of rej.codes) {
        bumpReason(entry.reasons, code);
        jobReasons.add(code);
      }
      perLane.set(rej.lane, entry);
    }
    for (const code of jobReasons) {
      bumpReason(report.byReason, code);
    }
  }
  report.lanes = [...perLane.entries()]
    .map(([lane, value]) => ({ lane, jobs: value.jobs, reasons: value.reasons }))
    .sort((a, b) => b.jobs - a.jobs || a.lane.localeCompare(b.lane))
    .slice(0, MAX_REJECTION_LANES);
  return report;
}

/** The fixed first reason code on every queue_reroute receipt (docs/QUEUE.md). */
const REROUTE_MARKER = 'resource_plan_under_target';
/** Expiring-quota reason codes the writer records begin with this prefix. */
const REROUTE_EXPIRING_PREFIX = 'expiring_';
/** The spec's declared max_cost_class values the market accepts (unfed-market MARKET_COSTS). */
const REROUTE_COST_CLASSES = new Set(['local', 'included', 'metered']);

/**
 * Fold `queue_reroute` rows from metrics/work-market.jsonl over a window:
 * the Leader's re-hints of READY rows toward under-target included lanes
 * (resource-queue-route.ts), recorded outside the market's route_decision
 * stream, so the overrides, claims and decision-outcome folds never see
 * them — and the rewritten preferred_lane then reads as an ordinary hint
 * the market honored. Each valid receipt counts once: unlike a
 * route_decision it is not re-stated every tick, it is one applied lane
 * move. Validation follows the writer's contract exactly — schema
 * 'work-market.v1', event 'queue_reroute', an epoch-seconds `ts` inside
 * the window, a bounded job id, `preferred_lane` present and null-or-lane
 * (open-hint rows reroute too), a lane-id `target_lane`, a parseable
 * `deadline_at`, non-negative integer `running`/`target` counts, and
 * `reason_codes` carrying the writer's marker plus at least one
 * 'expiring_*' code. Malformed rows are skipped, never guessed. Counts,
 * lane and reason codes only; no job ids, task text or credentials. The
 * additive `max_cost_class_before`/`max_cost_class_after` disclosure the
 * writer records is tallied into `costClassPinned` — receipts whose
 * ceiling moved off a metered-permitting value — while receipts from
 * writers predating the pair leave the tally null (unknown), never a
 * fabricated zero. Null text means the file was absent or unreadable.
 */
export function foldReroutes(jsonl: string | null, nowMs: number, windowHours: number): UnfedReroutes {
  const tally: UnfedReroutes = { available: jsonl !== null, receipts: 0, jobs: 0, byReason: {}, lanes: [], costClassPinned: null };
  if (jsonl === null) return tally;
  const until = nowMs / 1000;
  const since = until - windowHours * 3600;
  const jobs = new Set<string>();
  const pairs = new Map<string, { from: string | null; to: string; reason: string; receipts: number; jobSet: Set<string> }>();
  let costClassPinned = 0;
  let sawCostClass = false;
  for (const line of jsonl.split('\n')) {
    // Cheap prefilter: re-hints are rare next to route decisions.
    if (!line.includes('"queue_reroute"')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || row.schema !== 'work-market.v1' || row.event !== 'queue_reroute') continue;
    const ts = row.ts;
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < since || ts > until) continue;
    const job = row.job;
    if (typeof job !== 'string' || job.length === 0 || job.length > 200) continue;
    if (!('preferred_lane' in row)) continue;
    const preferred = row.preferred_lane;
    const from = preferred === null ? null : laneField(preferred);
    if (preferred !== null && from === null) continue;
    const to = laneField(row.target_lane);
    if (to === null) continue;
    const deadline = row.deadline_at;
    if (typeof deadline !== 'string' || deadline === '' || !Number.isFinite(Date.parse(deadline))) continue;
    if (!count(row.running) || !count(row.target)) continue;
    const rawCodes = row.reason_codes;
    if (!Array.isArray(rawCodes)) continue;
    let marker = false;
    const expiring = new Set<string>();
    for (const code of rawCodes.slice(0, MAX_CODES)) {
      if (typeof code !== 'string' || !CODE.test(code)) continue;
      if (code === REROUTE_MARKER) marker = true;
      else if (code.startsWith(REROUTE_EXPIRING_PREFIX)) expiring.add(code);
    }
    if (!marker || expiring.size === 0) continue;
    tally.receipts++;
    jobs.add(job);
    for (const reason of expiring) {
      bumpReason(tally.byReason, reason);
      const key = `${from ?? ''}\t${to}\t${reason}`;
      const entry = pairs.get(key) ?? { from, to, reason, receipts: 0, jobSet: new Set<string>() };
      entry.receipts++;
      entry.jobSet.add(job);
      pairs.set(key, entry);
    }
    // The cost-class disclosure is a pair: both fields well-formed or the
    // row's ceiling evidence is ignored entirely — a receipt from a writer
    // predating the fields simply never sets sawCostClass.
    const costBefore = row.max_cost_class_before;
    const costAfter = row.max_cost_class_after;
    const costBeforeOk = costBefore === null ||
      (typeof costBefore === 'string' && REROUTE_COST_CLASSES.has(costBefore));
    const costAfterOk = typeof costAfter === 'string' && REROUTE_COST_CLASSES.has(costAfter);
    if (costBeforeOk && costAfterOk) {
      sawCostClass = true;
      if ((costBefore === null || costBefore === 'metered') && costAfter === 'included') costClassPinned++;
    }
  }
  tally.jobs = jobs.size;
  tally.costClassPinned = sawCostClass ? costClassPinned : null;
  tally.lanes = [...pairs.values()]
    .map(({ jobSet, ...entry }) => ({ ...entry, jobs: jobSet.size }))
    .sort((a, b) => b.receipts - a.receipts || b.jobs - a.jobs
      || (a.from ?? '').localeCompare(b.from ?? '')
      || a.to.localeCompare(b.to) || a.reason.localeCompare(b.reason))
    .slice(0, MAX_OVERRIDE_LANES);
  return tally;
}

const MAX_OVERRIDE_LANES = 16;

const topCodes = (blocked: Record<string, number>): string =>
  Object.entries(blocked).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([code, n]) => `${code} ${n}`).join(', ');

function formatOutcomeTally(tally: UnfedDecisionOutcomeTally): string {
  return `${tally.decided} decided, ${tally.merged} merged, ${tally.unmerged} unmerged, ${tally.unresolved} unresolved${tally.reverted ? `, ${tally.reverted} reverted` : ''}`;
}

/** Plain-text rendering; one line per resource, then the window summary. */
export function renderUnfed(report: UnfedReport): string[] {
  const lines: string[] = [];
  for (const r of report.resources) {
    const use = r.utilization === null ? 'no target' : `${Math.round(r.utilization * 100)}%`;
    const state = r.held ? '  HELD'
      : r.unfed === null ? `  UNFED?: ${r.headroom} free, elsewhere rows unknown`
      : r.unfed ? `  UNFED: ${r.headroom} free, ${r.waitingElsewhere} rows waiting elsewhere${Object.keys(r.blocked).length ? ` (${topCodes(r.blocked)})` : ''}, ${r.feedable === null ? 'feedable unknown' : `${r.feedable} feedable`}` : '';
    // hintedBlocked names why the lane's own hinted rows did not run on it —
    // the same verdict `blocked` gives rows waiting elsewhere.
    const hinted = r.hintedBlocked !== null && Object.keys(r.hintedBlocked).length > 0
      ? ` (${topCodes(r.hintedBlocked)})` : '';
    lines.push(`${r.lane}  ${r.running}/${r.target} running (${use}), ${r.readyHinted ?? 'unknown'} hinted here${hinted}${state}`);
  }
  for (const lane of report.resourcePlan ?? []) {
    if (lane.target === null) continue;
    lines.push(`plan ${lane.lane}: ${lane.running ?? 'unknown'}/${lane.target ?? 'unknown'} running, ${lane.unfedSlots ?? 'unknown'} unfilled plan slots with waiting work`);
  }
  if (report.resources.length === 0) lines.push('No lanes in queue/status.json.');
  if (report.unfedSlots === null) {
    lines.push(`Unfed capacity unknown: ${report.waiting ?? 'unknown'} rows waiting.`);
  } else if (report.unfedLanes.length === 0) {
    lines.push(`No unfed capacity: ${report.waiting ?? 'unknown'} rows waiting.`);
  } else {
    // feedableSlots qualifies the unfed bound: zero means every unfed lane
    // rejects each row waiting elsewhere — unless a fleet stop, not lane
    // eligibility, kept the rows from running, in which case the stop line
    // below already says why nothing was feedable. Disk-guarded rows are
    // named separately: they are held by dispatchd's disk gate, not by a
    // lane's market verdict — but only while the volume still reads below
    // the reuse-only threshold; stale marks record ordinary market codes.
    const liveMarks = report.diskGate?.reuseOnly !== false &&
      report.diskGuardedRows !== null && report.diskGuardedRows > 0;
    let unfedLine = `Up to ${report.unfedSlots} unfed slot(s) across ${report.unfedLanes.join(', ')}; ${report.waiting ?? 'unknown'} rows waiting.`;
    if (report.feedableSlots === 0 && report.fleetStop === null) {
      unfedLine += liveMarks
        ? ' Every row waiting elsewhere is lane-rejected or disk-guarded.'
        : ' Unfed lanes reject every row waiting elsewhere.';
    } else if (report.feedableSlots !== null && report.feedableSlots > 0) {
      unfedLine += ` Up to ${report.feedableSlots} feedable slot(s) across ${report.feedableLanes.join(', ')}.`;
    }
    lines.push(unfedLine);
  }
  if (report.diskGuardedRows !== null && report.diskGuardedRows > 0) {
    const gate = report.diskGate;
    lines.push(gate?.reuseOnly === false
      ? `Disk guard: ${report.diskGuardedRows} waiting row(s) still carry queue/run/*.diskguard marks${diskGateReading(gate)}, but that reading is at/above the reuse-only threshold — the marks are stale leftovers, not a live block; each clears when its job launches.`
      : `Disk guard: ${report.diskGuardedRows} waiting row(s) carry queue/run/*.diskguard — dispatchd's disk reuse-only gate deferred them before market selection; the mark clears when the job launches.`);
  }
  if (report.statusFresh === false) {
    lines.push(report.statusAsOf === null
      ? 'Status snapshot age unknown: status.json has no readable last_tick; counts above are the last published state.'
      : `Status snapshot is stale: last dispatcher tick ${report.statusAsOf}; counts above are the last published state, not live.`);
  }
  if (report.invalidRows !== null && report.invalidRows > 0) {
    lines.push(`${report.invalidRows} ready row(s) fail work-market validation (job id, tier, requirements or dispatchd's repo/prompt candidate gate) and can never launch; fix or drop them.`);
  }
  if (report.fleetStop !== null) {
    const why = report.fleetStopWhy;
    lines.push(report.fleetStop === 'admission_stopped'
      ? `Fleet admission stopped${why === null ? ' (pause, disk guard or load gate)' : ` (${why})`}: the market was not evaluated this tick.`
      : `Fleet admission closed${why === null ? ' at the global cap or launch budget' : ` (${why})`}: rows evaluated after the limit record global_admission.`);
  }
  if (report.source === 'derived') {
    lines.push(report.derivedReasons
      ? 'Derived from lane counts, ready.tsv requirements and slots.json advertisements: the dispatcher did not publish its verdict.'
      : report.fleetStop !== null
        ? 'Derived from lane counts, ready.tsv hints and the status.json admission verdict: the dispatcher did not publish reasons, but the fleet stop above is its own record.'
        : 'Derived from lane counts and ready.tsv hints: this dispatcher does not publish reasons.');
  }
  const h = report.history;
  if (report.marketTruncated) {
    lines.push(`Last ${h.windowHours}h: work-market journal tail only. History, route decisions, re-hints, rejections and linked outcomes may be incomplete.`);
  }
  if (!h.available) lines.push(`Last ${h.windowHours}h: no metrics/work-market.jsonl history.`);
  else if (h.lanes.length === 0) lines.push(`Last ${h.windowHours}h: no unfed ticks recorded.`);
  else {
    lines.push(`Last ${h.windowHours}h: ${h.ticks} tick(s) left capacity unfed.`);
    for (const l of h.lanes) {
      lines.push(`  ${l.lane}: ${l.unfedTicks} tick(s), ${l.slotTicks} slot-tick(s) lost${Object.keys(l.blocked).length ? ` (${topCodes(l.blocked)})` : ''}`);
    }
  }
  const o = report.overrides;
  if (o.available) {
    if (o.decided === 0) lines.push(`Last ${h.windowHours}h: no route decisions recorded.`);
    else {
      lines.push(`Last ${h.windowHours}h: ${o.decided} job(s) decided, ${o.overridden} left their hinted lane.`);
      if (o.overridden > 0) {
        lines.push(`  override reasons: ${topCodes(o.byReason)}`);
        for (const l of o.lanes.slice(0, 3)) {
          lines.push(`  ${l.from ?? 'open'} -> ${l.to} (${l.reason}): ${l.jobs} job(s)`);
        }
      }
    }
  }
  const rr = report.reroutes;
  if (rr.available) {
    if (rr.receipts === 0) lines.push(`Last ${h.windowHours}h: no queue re-hints recorded.`);
    else {
      lines.push(`Last ${h.windowHours}h: ${rr.receipts} queue re-hint(s) moved ${rr.jobs} job(s) toward expiring-quota lanes.`);
      lines.push(`  re-hint reasons: ${topCodes(rr.byReason)}`);
      // Printed only as a real count: null means every receipt predated the
      // cost-class disclosure, so the pin count is unknown — never a zero.
      if (rr.costClassPinned !== null && rr.costClassPinned > 0) {
        lines.push(`  ${rr.costClassPinned} re-hint(s) also pinned max_cost_class to 'included' — those jobs can no longer fall back to metered lanes.`);
      }
      for (const l of rr.lanes.slice(0, 3)) {
        lines.push(`  ${l.from ?? 'open'} -> ${l.to} (${l.reason}): ${l.receipts} re-hint(s)`);
      }
    }
  }
  const j = report.rejections;
  if (j.available && j.decided > 0) {
    const nowhere = j.unrouted > 0 ? `, ${j.unrouted} routed nowhere` : '';
    if (j.lanes.length === 0 && Object.keys(j.byReason).length === 0) {
      lines.push(`Last ${h.windowHours}h: no lane rejections recorded across ${j.decided} decided job(s)${nowhere}.`);
    } else {
      lines.push(`Last ${h.windowHours}h: lane rejections across ${j.decided} decided job(s)${nowhere}: ${topCodes(j.byReason)}`);
      for (const l of j.lanes.slice(0, 3)) {
        lines.push(`  ${l.lane}: ${l.jobs} job(s) rejected${Object.keys(l.reasons).length ? ` (${topCodes(l.reasons)})` : ''}`);
      }
    }
  }
  const c = report.claims;
  if (!c.available) {
    lines.push(`Last ${h.windowHours}h: claim counts unknown — metrics/jobs.jsonl is missing or unreadable.`);
  } else {
    const tail = c.truncated ? ' (ledger tail only)' : '';
    if (c.claimed === 0 && c.unclaimedLaunches === 0) {
      lines.push(`Last ${h.windowHours}h: no claims recorded${tail}.`);
    } else if (c.claimed === 0) {
      // Launch receipts exist but no claim record covers them: launches are
      // real, their hint/override detail was never journaled — unknown, not zero.
      lines.push(`Last ${h.windowHours}h: ${c.unclaimedLaunches} launch(es) recorded without claim detail${tail}; whether they left their hinted lane is unknown.`);
    } else {
      lines.push(`Last ${h.windowHours}h: ${c.claimed} claim(s) launched, ${c.overridden} left their hinted lane${tail}.`);
      if (c.unclaimedLaunches > 0) {
        lines.push(`  ${c.unclaimedLaunches} further launch(es) carry no claim record${tail}; their lane overrides are unknown.`);
      }
      if (c.overridden > 0) {
        lines.push(`  claim override reasons: ${topCodes(c.byReason)}`);
        for (const l of c.lanes.slice(0, 3)) {
          lines.push(`  ${l.from ?? 'open'} -> ${l.to} (${l.reason}): ${l.claims} claim(s)`);
        }
      }
    }
  }
  const d = report.decisionOutcomes;
  if (d.available) {
    if (!d.jobsAvailable) {
      lines.push(`Last ${h.windowHours}h: route-decision outcomes unknown — metrics/jobs.jsonl is missing or unreadable.`);
    } else {
      const groups: [string, UnfedDecisionOutcomeTally][] = [
        ['hinted', d.hinted], ['overridden', d.overridden], ['open', d.open],
        ['unrouted', d.unrouted], ['unexplained', d.unexplained],
      ];
      const used = groups.filter(([, t]) => t.decided > 0);
      // decided === 0 needs no line here: the overrides block above already
      // reports "no route decisions recorded" for the same collapsed set.
      if (d.decided > 0) {
        const total = groups.reduce((sum, [, t]) => sum + t.decided, 0);
        const merged = groups.reduce((sum, [, t]) => sum + t.merged, 0);
        const unmerged = groups.reduce((sum, [, t]) => sum + t.unmerged, 0);
        const unresolved = groups.reduce((sum, [, t]) => sum + t.unresolved, 0);
        const reverted = groups.reduce((sum, [, t]) => sum + t.reverted, 0);
        lines.push(`Last ${h.windowHours}h: outcomes for ${total} decided job(s): ${merged} merged${reverted ? ` (${reverted} reverted)` : ''}, ${unmerged} unmerged, ${unresolved} unresolved${d.jobsTruncated ? ' (jobs tail only)' : ''}.`);
        for (const [label, t] of used) {
          lines.push(`  ${label}: ${formatOutcomeTally(t)}`);
        }
        for (const workClass of [...MARKET_WORK_CLASSES, 'unclassified']) {
          const tally = d.byClass[workClass];
          if (tally && tally.decided > 0) {
            lines.push(`  class ${workClass}: ${formatOutcomeTally(tally)}`);
          }
        }
      }
    }
  }
  return lines;
}
