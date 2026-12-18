/**
 * launchable.ts — core planner behind `phm fleet launchable`: per-lane count
 * of ready rows that can actually start, compared with each lane's free
 * launch slots.
 *
 * Ready rows are admitted exactly like the shared work market sees them:
 * `parseReadyMarketRows` applies the dispatcher's own checks — job id, repo
 * shape, market tier, requirements cell or the router-queue.md envelope for
 * a spec-less row — so a row the market would reject is dead work, never
 * launchable, and each surviving row counts toward the lane its resolved
 * hint names (requirements `preferred_lane` wins over the lane column; an
 * explicit null or empty lane cell is lane-open supply for the lanes that
 * accept open work — never the local lanes — and a hint naming no lane in
 * the status set is open-equivalent supply the market routes under an
 * `unknown_preference` override, counted the same way).
 * On top of that the launch-specific fences apply: jobs marked `drop` or
 * `defer` in queue/skipped-empty.tsv never launch, filler rows wait while
 * queue/FILLER_HOLD exists, and a row whose prompt file is absent cannot
 * start. Each job contributes supply once, using its first surviving row.
 * `free` counts against the launch target — the configured target
 * tightened by the controller's effective_target shed — so a shed lane has
 * no phantom room.
 *
 * When the market inputs (queue/slots.json, models.json,
 * queue/budget-overrides.json, queue/adaptive.json, HOLD) are readable,
 * surviving rows are replayed through the same per-lane view
 * `phm fleet lane-starve` and `phm fleet autopilot` derive: a hinted row
 * counts as launchable on its lane only when `derivedRowCodes` returns
 * nothing but `deferred_after_selection`, and lane-open rows count toward a
 * lane's `openSupply` only when the market would not reject them there —
 * the same eligibility bar, so a quota-exhausted, capability-less or
 * operator-held lane reads blocked, not supplied. Lane holds the market
 * view can see (slots.json `held`, the operator HOLD file) also zero that
 * lane's `free` a tick before status.json publishes them. When slots.json
 * is absent or unparseable the market is unmeasured: `launchable` keeps
 * the prompt-filtered hint count, `openSupply`/`blocked`/`scored` stay
 * null, and the supply comparison falls back to the global lane-open
 * count — the status-quo approximation, never a guessed zero, and never
 * a verdict: `launchableExitCode` reports the plan unknown (exit 2)
 * while the market is unmeasured. The fallback still
 * knows the one market rule measurement cannot change: the local lanes
 * (`codex-local`, `omlx`) run explicitly hinted jobs only, so lane-open
 * rows never count toward them.
 *
 * dispatchd's disk reuse-only gate is a pre-market fence the market replay
 * cannot see: inside the measured replay a job carrying a live
 * `queue/run/<job>.diskguard` mark was deferred before market selection and
 * cannot start on any lane, so a surviving row whose mark is live never
 * counts as `launchable`/`openSupply` and records the observed
 * `disk_guarded` verdict in `blocked` — the same masking `phm fleet unfed`
 * applies. A mark on a recovered volume is a stale leftover and its row
 * counts normally again; an unmeasured gate keeps marks as evidence,
 * matching dispatchd's fail-closed disk read.
 */
import { dispatcherAdmissionHeadroom, laneLaunchTarget } from './lane-launch-target.js';
import { FILLER_ID } from './lane-starve.js';
import { diskGateFromPublished, publishedDiskFreeGb, type RunsDiskGate } from './disk-gate.js';
import { queueStatusFreshnessAt } from './queue-status-read.js';
import { DRAIN_IN_FLIGHT, FIX_MAIN_IN_FLIGHT } from './ready-target-inflight.js';
import {
  admissionLocalGates, bumpMarketCode, derivedRowCodes, LOCAL_LANES, MARKET_LANE_ID, marketContext, marketHintIsOpen, marketLaneView,
  parseReadyMarketRows, type ReadyMarketRow, type UnfedMarketInputs,
} from './unfed-market.js';
import { isRecord } from '../util/is-record.js';

export interface LaunchableLane {
  lane: string;
  running: number;
  /** The launch target: configured target tightened by the controller's effective_target shed. */
  target: number;
  /** Per-lane slot bound after lane holds, launch target and shared admission. */
  free: number;
  /**
   * Surviving hinted rows that can start on this lane. When the market was
   * measured this is the subset the market would not reject; when it was
   * not, every surviving hinted row counts (the status-quo approximation).
   */
  launchable: number;
  /**
   * Work-market reason codes over this lane's surviving hinted rows the
   * market rejected — why they do not count as launchable; null when the
   * market was not measured. A row dispatchd's disk reuse-only gate holds
   * before market selection records the observed `disk_guarded` verdict
   * instead of the post-selection deferral codes it would otherwise carry.
   */
  blocked: Record<string, number> | null;
  /** Surviving hinted rows the market evaluated on this lane; null when unmeasured. */
  scored: number | null;
  /**
   * Surviving lane-open rows the market would not reject on this lane —
   * the share of `openRows` that can actually reach it; null when
   * unmeasured, where the exit verdict stays unknown rather than falling
   * back to the global count.
   */
  openSupply: number | null;
}

export interface LaunchablePlan {
  /** Requested per-job lane alternatives. Null means the market or live status is unknown. */
  failover?: LaneFailoverJob[] | null;
  /** Lanes sorted by name; `launchable` counts only rows whose prompt file exists. */
  lanes: LaunchableLane[];
  /**
   * Lane-open rows whose prompt file exists — shared supply for the lanes
   * that accept open work. Rows whose hint names no lane in the status set
   * count here too: the market routes them like open work (only the
   * journaled `unknown_preference` override differs).
   */
  openRows: number;
  /**
   * status.json's `last_tick` as ISO-8601, or null when absent or
   * unparseable. Every count in this plan is only as current as this
   * timestamp.
   */
  statusAsOf: string | null;
  /**
   * Whether the snapshot is fresh enough to describe now: `last_tick`
   * parses, is not in the future, and is within two minutes of the
   * evaluation instant — the same rule `phm fleet unfed` applies. Null when
   * no evaluation clock was supplied: freshness stays unknown rather than
   * guessed.
   */
  statusFresh: boolean | null;
  /**
   * Whether the work-market replay ran: true when queue/slots.json parsed
   * into a market context, so each lane's `launchable`/`openSupply` and its
   * `blocked`/`scored` tallies are market-verified; false when the market
   * inputs were absent or unreadable and those fields fall back to the
   * prompt-filtered hint counts — the status-quo approximation, with
   * `blocked`/`scored`/`openSupply` staying null on every lane. The
   * fleet-wide counterpart of `statusFresh`: both say how much of the
   * report is live evidence versus last-published approximation, and both
   * stay honest rather than guessing a zero.
   */
  marketMeasured: boolean;
}

export interface LaneFailoverJob {
  job: string;
  lane: string;
  tier: string;
  reasons: string[];
  /** Independent alternatives at the observed tick, not reserved slots. */
  alternatives: Array<{ lane: string; free: number }>;
}

export interface LaunchableInputs {
  /** queue/status.json text: lanes with running, target and optional effective_target, held and healthy. */
  statusJson: string;
  /** queue/ready.tsv text; '' when absent. */
  readyTsv: string;
  /** queue/router-queue.md text; resolves spec-less rows' requirement envelopes. */
  routerQueue?: string | null;
  /** queue/skipped-empty.tsv text; '' when absent. */
  skippedEmpty?: string | null;
  /**
   * The dispatcher's market inputs (queue/slots.json, models.json,
   * queue/budget-overrides.json, queue/adaptive.json, HOLD at the runs
   * root). When slots.json parses, surviving rows replay through the shared
   * market per lane; absent or unparsable keeps the prompt-filtered counts.
   */
  market?: UnfedMarketInputs | null;
  /**
   * Job ids carrying dispatchd's `.diskguard` mark under `queue/run/` — the
   * disk reuse-only gate's pre-market deferral (`diskGuardedJobIds` over a
   * directory listing). When the market is measured, a surviving row whose
   * mark is live cannot start on any lane: it never counts as `launchable`
   * or `openSupply`, and its post-selection deferral codes record the
   * observed `disk_guarded` verdict instead — the same masking `phm fleet
   * unfed` applies. Null/undefined leaves the mark evidence unweighed.
   */
  diskGuarded?: ReadonlySet<string> | null;
  /**
   * The live runs-volume reading behind `diskGuarded` (see `RunsDiskGate`).
   * status.json's published `admission.disk_free_gb` sample is preferred
   * when it carries one — the frozen figure dispatchd's reuse-only verdict
   * derives from — with this live read as the fallback. An unmeasured gate
   * keeps marks as evidence, matching dispatchd's fail-closed disk read.
   */
  diskGate?: RunsDiskGate | null;
}

export interface LaunchableOptions {
  /** Include job-level eligibility for blocked preferred lanes. */
  failover?: boolean;
  /** queue/FILLER_HOLD exists: filler rows are held. */
  fillerHold?: boolean;
  /** Prompt path -> whether the file exists; the only IO the plan needs. */
  promptExists: (path: string) => boolean | Promise<boolean>;
  /** Evaluation clock in ms since epoch; decides `statusFresh` and adaptive.json freshness. */
  now?: number;
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Job ids queue/skipped-empty.tsv marks `drop` or `defer` — the empty-run
 * gate's declines. Columns are `time, job, decision, reason`; anything else
 * is not an exclusion.
 */
function dropDeferIds(skippedEmpty: string | null | undefined): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const line of (skippedEmpty ?? '').split('\n')) {
    const cols = line.split('\t');
    const decision = cols[2]?.trim();
    if (cols[1] && (decision === 'drop' || decision === 'defer')) ids.add(cols[1].trim());
  }
  return ids;
}

/** The one code `derivedRowCodes` returns for a row the market would not reject on the lane. */
const ELIGIBLE = 'deferred_after_selection';

/**
 * The post-selection deferral verdicts dispatchd's `.diskguard` mark
 * precedes — the same set `phm fleet unfed` masks to `disk_guarded`: the
 * disk reuse-only check sits before the market and before the
 * fix_main/drain same-target waits in the launch fill, so a live mark
 * rewrites any of them to the observed disk verdict.
 */
const DISK_DEFER_CODES: ReadonlySet<string> = new Set([ELIGIBLE, FIX_MAIN_IN_FLIGHT, DRAIN_IN_FLIGHT]);

function planFailover(
  rows: readonly ReadyMarketRow[], views: ReadonlyMap<string, ReturnType<typeof marketLaneView>>,
  slots: Record<string, unknown>, health: ReadonlyMap<string, boolean>, sharedFree: number | null,
  diskGuarded: ReadonlySet<string> | null | undefined,
): LaneFailoverJob[] {
  const candidates = [...views].filter(([lane]) => MARKET_LANE_ID.test(lane)).map(([lane, view]) => {
    const slot = slots[lane];
    const target = isRecord(slot)
      ? laneLaunchTarget(laneLaunchTarget(view.target, count(slot.target) ? slot.target : null), count(slot.hard_cap) ? slot.hard_cap : null)
      : view.target;
    const unavailable = health.get(lane) === false || (isRecord(slot) && slot.executor_ready === false) ? 'lane_unhealthy'
      : slot !== undefined && !isRecord(slot) ? 'lane_unknown' : null;
    const free = Math.max(0, Math.min(target - view.running, sharedFree ?? Infinity));
    return { lane, view: { ...view, target }, unavailable, free };
  });
  return rows.flatMap(row => {
    if (row.hint === null) return [];
    const codes = (candidate: typeof candidates[number]): string[] => candidate.unavailable
      ? [candidate.unavailable] : derivedRowCodes(row, candidate.lane, candidate.view);
    const source = candidates.find(candidate => candidate.lane === row.hint);
    const reasons = source ? codes(source) : ['lane_missing'];
    if (reasons.length === 1 && reasons[0] === ELIGIBLE) return [];
    const alternatives = diskGuarded?.has(row.id) ? [] : candidates.filter(candidate => {
      if (candidate.lane === row.hint || candidate.free === 0) return false;
      if (candidate.view.costClass === 'metered' && row.maxCostClass !== 'metered') return false;
      const verdict = codes(candidate);
      return verdict.length === 1 && verdict[0] === ELIGIBLE;
    }).map(({ lane, free }) => ({ lane, free })).sort((a, b) => b.free - a.free || a.lane.localeCompare(b.lane));
    return [{ job: row.id, lane: row.hint, tier: row.tier, reasons, alternatives }];
  });
}

/**
 * The launchable supply plan. Throws on an unreadable status snapshot —
 * the CLI reports that as its exit-2 failure; every other input degrades
 * to fewer counted rows, never to invented supply.
 */
export async function planLaunchable(
  inputs: LaunchableInputs,
  options: LaunchableOptions,
): Promise<LaunchablePlan> {
  const data: unknown = JSON.parse(inputs.statusJson);
  if (!isRecord(data) || !isRecord(data.lanes)) throw new Error('invalid status');
  const nowMs = options.now;
  const { statusAsOf, statusFresh } = queueStatusFreshnessAt(data, nowMs);
  const paused = data.paused === true || (typeof data.paused === 'string' && data.paused.trim().length > 0);
  const sharedFree = paused ? 0 : dispatcherAdmissionHeadroom(data.admission, data.last_tick);
  const market = inputs.market ?? null;
  const ctx = market === null ? null
    : marketContext({
      ...market, nowMs: market.nowMs ?? nowMs, routerQueue: inputs.routerQueue ?? market.routerQueue,
      ...admissionLocalGates(data.admission, data.last_tick),
    });
  // dispatchd writes a job's queue/run/<job>.diskguard mark when its disk
  // reuse-only gate defers the job before market selection and clears it on
  // launch; the mark persists after the volume recovers, so a carried mark
  // is live deferral evidence only while the reuse-only verdict still
  // holds — status.json's published disk_free_gb sample when it carries one
  // (the frozen figure dispatchd's verdict derives from), else the caller's
  // live read. An unmeasured gate keeps marks as evidence, the same
  // fail-closed read dispatchd applies when its own statvfs fails.
  const diskGate = diskGateFromPublished(publishedDiskFreeGb(data.admission)) ?? inputs.diskGate ?? null;
  const marksLive = diskGate?.reuseOnly !== false;
  const lanes = new Map<string, LaunchableLane>();
  const statusHeld = new Map<string, boolean>();
  const laneHealthy = new Map<string, boolean>();
  for (const [lane, value] of Object.entries(data.lanes)) {
    if (!isRecord(value) || !count(value.running) || !count(value.target)) throw new Error('invalid lane');
    const target = laneLaunchTarget(value.target, count(value.effective_target) ? value.effective_target : null);
    statusHeld.set(lane, value.held === true);
    if (typeof value.healthy === 'boolean') laneHealthy.set(lane, value.healthy);
    lanes.set(lane, {
      lane, running: value.running, target, free: 0, launchable: 0,
      blocked: null, scored: null, openSupply: null,
    });
  }
  const views = new Map<string, ReturnType<typeof marketLaneView>>();
  for (const entry of lanes.values()) {
    const held = statusHeld.get(entry.lane) === true;
    let viewHeld = held;
    if (ctx !== null) {
      // A hold the market view can see — slots.json `held` or the operator
      // HOLD file — zeroes free a tick before status.json publishes it,
      // matching how `phm fleet unfed` applies the operator hold early.
      const view = marketLaneView(entry.lane, entry.running, entry.target, held, ctx,
        laneHealthy.get(entry.lane) ?? null);
      views.set(entry.lane, view);
      viewHeld = view.held;
    }
    const laneFree = viewHeld ? 0 : Math.max(0, entry.target - entry.running);
    entry.free = sharedFree === null ? laneFree : Math.min(laneFree, sharedFree);
  }
  const excluded = dropDeferIds(inputs.skippedEmpty);
  const fillerHold = options.fillerHold === true;
  const countedJobs = new Set<string>();
  const surviving: ReadyMarketRow[] = [];
  for (const row of parseReadyMarketRows(inputs.readyTsv, inputs.routerQueue, market?.promptTexts, market?.admission, market?.retryBlocks, market?.emptySkips, market?.deadJobs, market?.worktrees, market?.activeAttempts, market?.duplicateRequests, market?.repoPauses, market?.recoveryWaits, market?.terminalNoops, market?.precheckSkips, market?.launchHolds, market?.parks, market?.recuts, market?.targetWaits, market?.inflight).rows) {
    if (countedJobs.has(row.id) || excluded.has(row.id) || (fillerHold && FILLER_ID.test(row.id))) continue;
    if (!(await options.promptExists(row.prompt))) continue;
    countedJobs.add(row.id);
    surviving.push(row);
  }
  const hinted = new Map<string, ReadyMarketRow[]>();
  const open: ReadyMarketRow[] = [];
  // The lanes this plan counts supply for — status.json's set, which
  // mirrors the dispatcher's view. A hint naming none of them is
  // open-equivalent supply (marketHintIsOpen): the market routes it like
  // lane-open work under an unknown_preference override, so it must count
  // toward every lane that accepts open work instead of matching no lane
  // and vanishing. Local-execution hints keep their bucket — with their
  // lane absent they are local_execution_required dead supply everywhere.
  const knownLanes = new Set(lanes.keys());
  for (const row of surviving) {
    if (row.hint === null || marketHintIsOpen(row.hint, knownLanes)) { open.push(row); continue; }
    const bucket = hinted.get(row.hint);
    if (bucket === undefined) hinted.set(row.hint, [row]);
    else bucket.push(row);
  }
  const openRows = open.length;
  if (ctx === null) {
    for (const [lane, rows] of hinted) {
      const entry = lanes.get(lane);
      if (entry !== undefined) entry.launchable = rows.length;
    }
  } else {
    for (const entry of lanes.values()) {
      const view = views.get(entry.lane)!;
      const rows = hinted.get(entry.lane) ?? [];
      const blocked: Record<string, number> = {};
      let launchable = 0;
      for (const row of rows) {
        const codes = derivedRowCodes(row, entry.lane, view);
        // dispatchd consults the disk reuse-only mark before the market, so
        // a live-marked row cannot start on any lane: it is not launchable
        // here even when the market would pass it, and the post-selection
        // deferral codes it would otherwise record become the observed disk
        // verdict — the same masking `phm fleet unfed` applies.
        const guarded = marksLive && inputs.diskGuarded != null && inputs.diskGuarded.has(row.id);
        // `deferred_after_selection` alone means the market passed the row —
        // it waits on deferral, batch or tick order, not on a rejection.
        if (!guarded && codes.length === 1 && codes[0] === ELIGIBLE) { launchable++; continue; }
        let masked = false;
        for (const code of codes) {
          const effective = guarded && DISK_DEFER_CODES.has(code) ? 'disk_guarded' : code;
          if (effective !== code) masked = true;
          bumpMarketCode(blocked, effective, 1, null);
        }
        // The mark is observed evidence independent of the market replay: a
        // guarded row this lane would reject anyway still records it —
        // unless a masked verdict already counted the mark once.
        if (guarded && !masked) bumpMarketCode(blocked, 'disk_guarded', 1, null);
      }
      let openSupply = 0;
      for (const row of open) {
        const codes = derivedRowCodes(row, entry.lane, view);
        const guarded = marksLive && inputs.diskGuarded != null && inputs.diskGuarded.has(row.id);
        if (!guarded && codes.length === 1 && codes[0] === ELIGIBLE) openSupply++;
      }
      entry.launchable = launchable;
      entry.blocked = blocked;
      entry.scored = rows.length;
      entry.openSupply = openSupply;
    }
  }
  return {
    lanes: [...lanes.values()].sort((a, b) => a.lane.localeCompare(b.lane)),
    openRows,
    statusAsOf,
    statusFresh,
    marketMeasured: ctx !== null,
    ...(options.failover ? { failover: ctx !== null && statusFresh === true
      ? planFailover(surviving, views, ctx.slots, laneHealthy, sharedFree, marksLive ? inputs.diskGuarded : null)
      : null } : {}),
  };
}

/**
 * Exit status for the live verdict: a stale or unproven-fresh snapshot
 * cannot support one — the same rule `phm fleet unfed` applies — and
 * neither can an unmeasured market: when `marketMeasured` is false every
 * lane's `launchable`/`openSupply` is the prompt-filtered hint
 * approximation, so a 0 or 1 computed from it would report a guessed
 * verdict as a measured one. The rows still print; only the exit refuses
 * to call them a verdict. On a measured plan a lane is under-supplied
 * only when even all of its market-eligible lane-open rows could not
 * fill its free slots — lane-open supply is shared work the market may
 * place on any lane that accepts open work, never a local lane.
 */
export function launchableExitCode(plan: LaunchablePlan): 0 | 1 | 2 {
  if (plan.statusFresh !== true || plan.marketMeasured !== true) return 2;
  return plan.lanes.some(l => l.free > l.launchable + (l.openSupply ?? 0)) ? 1 : 0;
}
