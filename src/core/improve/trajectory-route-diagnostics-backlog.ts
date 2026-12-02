/**
 * Generated-repair route-feasibility degradation → self-improvement backlog items.
 *
 * Phantom's trajectory join (`listTrajectoryRecords` +
 * `summarizeTrajectoryLearning`, the fold behind `trajectoryLearning` in
 * `phm fleet status --json`) reconstructs each dispatch-rooted trajectory
 * from the fleet's own ledgers and publishes, per window, a
 * `routeDiagnostics` partition for the records that never dispatched:
 * action-only agent-action events the daemon's generated-repair decision
 * pass stamped with a preclaim route-feasibility inspection
 * (`labelBasis 'preclaim-route-feasibility'`,
 * `routeSnapshot.assignedBy 'preclaim-route-inspection'`). The daemon
 * attaches the route snapshot only when
 * `inspectGeneratedRepairRouteFeasibility` (src/core/fleet/router.ts)
 * found NO feasible route, so every counted trajectory is a generated
 * repair item the fleet wanted to run but could not route — and the
 * per-reason tallies say why: no installed editing backend at all, no
 * backend at the required tier, only the excluded backend available, a
 * missing repair-parent tier, an inapplicable retry policy, saturated
 * route capacity, or a recorded reason outside the known vocabulary.
 *
 * Until now that partition only ever reached `phm fleet status --json`,
 * a report someone had to run and read — even though a fleet whose
 * generated repairs keep failing route inspection is the
 * self-improvement loop starving itself: repair work is how the factory
 * fixes its own defects, and every unrouted inspection is a repair that
 * silently never ran.
 *
 * trajectoryRouteDiagnosticsBacklogItems carries the same bounded
 * projection into discoverBacklog, so `phm improve discover` and the
 * scheduler's autoDiscover queue it exactly like the sibling
 * trajectory-gap and trajectory-skill-outcome feeds beside it.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The projection is computed by the same bounded,
 *    never-throwing reads `phm fleet status` performs —
 *    listTrajectoryRecords over the windowed ledger tails plus the pure
 *    summarizeTrajectoryLearning fold. Nothing is written and no network
 *    is touched; a read failure degrades the affected source quality
 *    inside the projection rather than throwing here.
 *  - Diagnostic partition only. routeDiagnostics counts action-only
 *    preclaim inspections the learning fold deliberately excludes from
 *    every outcome and coverage metric — the reasons are the
 *    inspection's own recorded verdicts mapped through the reader's
 *    enum validation (unknown spellings land in 'inspection-unavailable',
 *    never a guessed bucket). 'feasible' never describes these records
 *    under the current writer and is skipped defensively regardless: a
 *    route that was found is not degradation.
 *  - Recurring dominant-reason bars only. A reason cell emits only when
 *    the window saw at least TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES
 *    failed inspections, the reason reached
 *    TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_MIN absolute occurrences, and
 *    it covers at least TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_RATE of the
 *    diagnostic population — a majority signature, so scattered one-off
 *    capacity crunches or a single odd item stay quiet while a
 *    systematic routing starvation does not.
 *  - Fleet machinery only. The trajectory projection describes this
 *    fleet's own ledgers, so items emit only for the fleet's own
 *    repository (ashlrai/phantom or its bare phantom shorthand).
 *  - Dedup is downstream. The item id hashes only the reason identity —
 *    never the counts or timestamps — so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new.
 *  - Every emitted prompt keeps the evidence framing: counts are quoted
 *    only as recorded, the window is named, the brief names the
 *    projection, the ledgers, the producing functions and the report
 *    command with the usual no-change escape.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  listTrajectoryRecords,
  summarizeTrajectoryLearning,
  type TrajectoryLearningStatus,
} from '../autonomy/trajectory-records.js';
import type { GeneratedRepairRouteReason } from '../fleet/router.js';

/** Projection window: seven days, the same recurrence window the sibling trajectory feeds use. */
export const TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS = 24 * 7;
/** Trajectory cohort cap — the same 500 `phm fleet status` folds. */
export const TRAJECTORY_ROUTE_DIAGNOSTICS_RECORD_LIMIT = 500;
/** Items one call may emit; the reason set is bounded but unbounded in principle. */
export const TRAJECTORY_ROUTE_DIAGNOSTICS_MAX_ITEMS = 4;
const TRAJECTORY_ROUTE_DIAGNOSTICS_ITEM_HARD_MAX = 25;
/**
 * Failed route inspections needed inside the window before any reason
 * cell may emit — the fleet's recurring bar applied to unrouted repairs.
 */
export const TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES = 8;
/**
 * Occurrences one reason needs before its cell emits, and the share of
 * the diagnostic population it must cover — absolute recurrence plus a
 * majority-rate signature.
 */
export const TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_MIN = 4;
export const TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_RATE = 0.5;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;

export interface TrajectoryRouteDiagnosticsItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Projection window in hours (default TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS). */
  windowHours?: number;
  /** Trajectory cohort cap for the real read (default TRAJECTORY_ROUTE_DIAGNOSTICS_RECORD_LIMIT). */
  recordLimit?: number;
  /** Most items one call emits (default TRAJECTORY_ROUTE_DIAGNOSTICS_MAX_ITEMS, hard-capped). */
  limit?: number;
  /**
   * Injected projection (tests); skips the trajectory read when set. Same
   * contract as summarizeTrajectoryLearning's output: an explicit null
   * means the evidence is withheld, never zero-filled tallies.
   */
  summary?: TrajectoryLearningStatus | null;
}

interface RouteReasonMeta {
  /** Short noun phrase used in the item title. */
  label: string;
  /** What the recorded verdict means mechanically. */
  meaning: string;
  /** Where the fleet should look first. */
  check: string;
}

/**
 * Per-reason framing, keyed by the reader-validated enum. 'feasible' is
 * deliberately absent: the daemon only attaches a route snapshot for
 * inspections that found no route, so a feasible count is not
 * degradation and never becomes a cell.
 */
const REASON_META: Partial<Record<GeneratedRepairRouteReason, RouteReasonMeta>> = {
  'provenance-unavailable': {
    label: 'missing repair-parent tier provenance',
    meaning: 'the item is a trusted diagnostic-reslice or tier-bound capture repair but its recorded repairParentTier is absent, so the inspection cannot prove which engine tier the route must match',
    check: 'whether the repair item producers stopped stamping repairParentTier (or stamp it under a key the reader no longer honors), and whether trusted-capture repair items are being minted without tier provenance',
  },
  'lifecycle-unavailable': {
    label: 'repair retry lifecycle unavailable',
    meaning: 'the generated-repair retry policy evaluated not-applicable or unavailable for the item, so the inspection never reached backend selection',
    check: 'the retry policy inputs — cooldown and repair-recovery health gates plus the policy availability flags — rather than backend installation, since no route was even attempted',
  },
  'editing-backend-unavailable': {
    label: 'no installed editing backend',
    meaning: 'no engine survived the allowedBackends ∩ permitted ∩ installed funnel, so the fleet has no editing backend it may route repair work to at all',
    check: 'foundry.allowedBackends against which editing engines are installed and permitted on this machine — a config change or an uninstall can empty the candidate set without any code defect',
  },
  'same-tier-backend-unavailable': {
    label: 'no backend at the required tier',
    meaning: 'editing backends are installed but none sits at the repair item\'s required tier, so exact-tier repair routing found no candidate',
    check: 'the engine-tier registry against the tiers repair items actually require — a tier rename, a missing mid/frontier install, or repair items minted at a tier nothing serves starves exact-tier repairs',
  },
  'same-tier-alternative-unavailable': {
    label: 'no alternative backend at the required tier',
    meaning: 'same-tier candidates existed but every one was the excluded backend the retry policy forbids re-selecting, leaving no alternative',
    check: 'whether requireAlternative repairs keep arriving for items whose only same-tier backend is the one being retried away from — a policy shape problem rather than an install problem',
  },
  'inspection-unavailable': {
    label: 'unrecognized inspection reason',
    meaning: 'the recorded route reason did not match the GeneratedRepairRouteReason vocabulary, so the reader fell back to its unknown bucket',
    check: 'the routeSnapshot.reason writers in src/core/daemon/loop.ts against the enum in src/core/fleet/router.ts — a new reason shipped without updating the reader, or free text leaking into the field',
  },
  'route-capacity-unavailable': {
    label: 'route capacity exhausted',
    meaning: 'route candidates existed but every one failed the capacity gate — the per-backend concurrency limit, or the subscription max-percent ceiling for subscription engines',
    check: 'per-backend concurrency limits and subscription utilization — recurring capacity starvation wants more seats or a capacity-aware retry, not a routing fix',
  },
};

/** Canonical reason enumeration; cells are re-sorted by count before emit. */
const REASON_ORDER: readonly GeneratedRepairRouteReason[] = [
  'editing-backend-unavailable',
  'same-tier-backend-unavailable',
  'same-tier-alternative-unavailable',
  'route-capacity-unavailable',
  'provenance-unavailable',
  'lifecycle-unavailable',
  'inspection-unavailable',
];

const NO_CHANGE = 'If the window has rolled forward or repair generation paused, the counts trace to a bounded-cohort edge or deliberate operator state — an intentionally narrowed foundry.allowedBackends, a repair cooldown, or seats deliberately taken offline — report no-change and name the evidence.';

const EVIDENCE = 'The evidence is the trajectory-learning projection\'s routeDiagnostics partition (`trajectoryLearning.routeDiagnostics` in `phm fleet status --json`), computed by listTrajectoryRecords + summarizeTrajectoryLearning (src/core/autonomy/trajectory-records.ts) over the bounded windowed tails of the agent-action ledger; the daemon stamps these records in recordGeneratedRepairDecisionAgentActions (src/core/daemon/loop.ts) from inspectGeneratedRepairRouteFeasibility (src/core/fleet/router.ts).';

interface Cell {
  key: string;
  count: number;
  title: string;
  prompt: string;
}

function reasonCells(summary: TrajectoryLearningStatus): Cell[] {
  const diagnostics = summary.routeDiagnostics;
  if (!diagnostics) return [];
  const total = diagnostics.trajectories ?? 0;
  if (total < TRAJECTORY_ROUTE_DIAGNOSTICS_MIN_TRAJECTORIES) return [];
  const counts = diagnostics.reasonCounts ?? ({} as Record<GeneratedRepairRouteReason, number>);
  const cells: Cell[] = [];
  for (const reason of REASON_ORDER) {
    const meta = REASON_META[reason];
    if (!meta) continue;
    const count = counts[reason] ?? 0;
    // Absolute recurrence plus a majority-rate signature: scattered
    // one-off inspection failures stay quiet, a systematic routing
    // starvation does not.
    if (count < TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_MIN || count < total * TRAJECTORY_ROUTE_DIAGNOSTICS_REASON_RATE) continue;
    cells.push({
      key: reason,
      count,
      title: `Repair routing starved: ${meta.label} on ${count} of ${total} failed route inspections`,
      prompt: [
        `Phantom's generated-repair decision pass ran preclaim route-feasibility inspections on repair items inside the ${summary.windowHours ?? TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS}-hour window and ${total} of them found no feasible route — the daemon attaches the inspection's route snapshot only for inspections that failed, so every counted trajectory is generated repair work the fleet wanted to run but could not route.`,
        '',
        `The dominant recorded reason is '${reason}' (${count} of ${total}): ${meta.meaning}.`,
        '',
        `${EVIDENCE}`,
        '',
        `Look at ${meta.check}. Fix the capture, policy or routing inputs in this repository's src/. ` + NO_CHANGE,
      ].join('\n'),
    });
  }
  // Dominant reason first, then reason name — a total deterministic order.
  cells.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return cells;
}

function cellItem(cell: Cell, repo: string): CloudBacklogItem {
  const id = `trajectory-route-diag-${createHash('sha256').update(`trajectory-route-diag:${cell.key}`).digest('hex').slice(0, 16)}`;
  return {
    id,
    title: cell.title.slice(0, MAX_TITLE_CHARS),
    prompt: cell.prompt,
    area: 'trajectory-evidence',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for generated-repair route-feasibility degradation: one
 * item per inspection reason that dominates the window's failed
 * preclaim route inspections. Total: a withheld projection, another
 * repository, a quiet window or any read failure yields no items rather
 * than throwing into discovery.
 */
export async function trajectoryRouteDiagnosticsBacklogItems(
  opts: TrajectoryRouteDiagnosticsItemsOptions,
): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const target = repo.toLowerCase();
    if (target !== 'ashlrai/phantom' && target !== 'phantom') return [];
    const windowHours = opts.windowHours ?? TRAJECTORY_ROUTE_DIAGNOSTICS_WINDOW_HOURS;
    const summary = opts.summary !== undefined
      ? opts.summary
      : summarizeTrajectoryLearning(
          listTrajectoryRecords({ windowHours, limit: opts.recordLimit ?? TRAJECTORY_ROUTE_DIAGNOSTICS_RECORD_LIMIT }),
          windowHours,
        );
    if (summary === null) return [];

    const cells = reasonCells(summary);
    const limit = Math.max(1, Math.min(opts.limit ?? TRAJECTORY_ROUTE_DIAGNOSTICS_MAX_ITEMS, TRAJECTORY_ROUTE_DIAGNOSTICS_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => cellItem(cell, repo));
  } catch {
    return [];
  }
}
