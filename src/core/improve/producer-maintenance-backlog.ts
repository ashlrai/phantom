/**
 * Daemon producer-maintenance recurring failures → backlog items.
 *
 * Every resident daemon producer-maintenance pass runs
 * queueProposalRepairWorkForPendingProposals
 * (src/core/fleet/proposal-repair-work.ts): it re-reads the proposals
 * inbox, the dispatch-production ledger and the repair-handoff journals,
 * then queues repair work items for pending proposals, rejected-capture
 * recoveries, capture-gate repairs and no-diff reslices while pruning
 * and lifecycle-managing the generated-repair inventory. The same tick
 * also resolves diagnostic-reslice parents, blocks repair roots whose
 * attempt reservations cannot be reconciled, and — behind the
 * foundry.selfImprove gate inside the ancillary budget — runs
 * sweepRejectionLearning. Each pass records its outcome on the tick as
 * producerMaintenance.* fields, persisted on each entry of the `ticks`
 * history daemon.json keeps (capped at 100): proposalRepair{Eligible,
 * Queued,Failed}, the per-subsystem dispatchCaptureRepair and
 * dispatchNoDiffReslice tallies, dispatchRepair{Retired,Exhausted,
 * Quarantined,Pruned,PruneFailed,LifecycleUnavailable}, the
 * repairRootAdmission* guard tallies, repairHandoff{Observations,
 * InvalidRows,ConflictingIds,SourceState,Compacted,
 * CompactionUnavailable} plus the authority-proof fields,
 * proposalRepairInboxAvailable, the dispatchRepairSource{State,Complete,
 * InvalidRows,UnreadableFiles,StopReasons} read verdict, the
 * repairAttemptReservation{State,ReservationsBlocked} dispatch-selection
 * block, diagnosticResliceParents{Resolved,Missing}, and the
 * rejectionLearning{Scanned,Written,Skipped,SourceComplete} sweep
 * tallies. Until now the only reader was `phm daemon status`, which
 * prints the LAST tick's summary: a proposals inbox that stays
 * degraded, a dispatch-event source that keeps failing its completeness
 * bar, a repair-handoff journal that keeps failing its healthy
 * projection, a lifecycle store or queue prune that keeps erroring, or
 * a rejection-learning sweep whose source keeps reporting incomplete
 * was invisible as a pattern — each bad pass looked like a one-off, and
 * the repair queue is the machinery that turns failed dispatches back
 * into work, so a pass that keeps aborting starves the self-improvement
 * loop's own repair lane. producerMaintenanceBacklogItems carries the
 * retained history into discoverBacklog, so `phm improve discover` and
 * the scheduler's autoDiscover queue it exactly like the credit-release
 * feed beside it (same state file, same bounded read, same
 * fleet-repo gate).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. daemon.json is read through readSource's bounded
 *    no-follow whole-file read; nothing is written and no network is
 *    touched. Only the `ticks[].ts` and `ticks[].producerMaintenance.*`
 *    fields are consumed — the state file's spend, dispatch and backlog
 *    fields never reach a prompt, and the postMergeCredit* fields are
 *    deliberately NOT folded here: credit-release-backlog.ts already
 *    owns that sweep's per-reason evidence.
 *  - Healthy-only evidence. A missing state file yields no items (a
 *    fresh install has no daemon — that is normal, not a finding); an
 *    unreadable, oversized or unparseable file, or a `ticks` value that
 *    is not an array, yields no items — unknown stays unknown, never a
 *    guessed tally. A cell fires only on fields the writer actually
 *    recorded: absent fields are unknown, never zero.
 *  - Recency-windowed. Only ticks whose `ts` parses inside
 *    PRODUCER_MAINTENANCE_WINDOW_MS of the clock count, so a daemon
 *    that stopped maintaining weeks ago never queues work for stale
 *    failures; a tick with no parseable timestamp cannot be placed in
 *    the window and is ignored.
 *  - Recurring means recorded across passes. A cell emits only after
 *    PRODUCER_MAINTENANCE_RECURRING distinct in-window ticks carried it
 *    — the fleet's RECURRING_FAILURES convention applied to passes,
 *    not rows: one degraded pass that skips two hundred proposals
 *    counts once, because the pass-level record is what proves the
 *    machinery stayed broken.
 *  - Designed holds never emit. skippedByCadence ticks (the maintenance
 *    interval had not elapsed), proposalRepair:false (the repair pass
 *    did not run — config gate, cadence or phase skip), 'missing' source
 *    states on fresh installs, the lifecycle dispositions
 *    retired/exhausted/quarantined (repairs completing their lifecycle),
 *    the repair-root-admission rootless/depth-rejected/already-active
 *    tallies (guards rejecting
 *    malformed or duplicate repair items), and every postMergeCredit*
 *    field are context only. The two abort paths the pass records —
 *    proposalRepairInboxAvailable:false and a degraded or incomplete
 *    dispatchRepairSource* — each get their own cell; a pass-level
 *    throw is folded into the inbox cell because the daemon's catch
 *    fabricates the same record, and the unexplained-failure cell
 *    counts proposalRepairFailed only when neither abort path explains
 *    it (the mutation-lock refusal on rejected-capture proposals is
 *    the only remaining writer of that counter).
 *  - Known blind spot, stated: queueProposalRepairWorkForPendingProposals
 *    never throws by contract, but if it did the daemon's catch writes
 *    a fabricated degraded record — the fold reports what the tick
 *    recorded, and the inbox cell's prompt names both possibilities.
 *    Ticks whose producerMaintenance carries none of a cell's fields
 *    are passes where that machinery did not run — context, never
 *    evidence.
 *  - The daemon's machinery is this repository's: the repair queue,
 *    its journals and ledgers are Phantom's own code. Items therefore
 *    emit only when the backlog target's repository name is 'phantom',
 *    the same last-segment rule the sibling fleet-evidence sources
 *    apply; self-improvement pointed at another repository never
 *    inherits this install's repair-machinery evidence it cannot
 *    attribute.
 *  - Dedup is downstream. The item id embeds a stable hash of the cell
 *    kind (never the counts or timestamps), so a refresh re-derives the
 *    same id and appendUserBacklogItems adds only what is new; a pass
 *    that recovers simply stops re-adding.
 *  - Every emitted prompt keeps the evidence framing: recorded field
 *    names and closed-vocabulary values are quoted, counts are quoted
 *    only as recorded, stop reasons are scrubbed and capped before
 *    they reach the prompt, and the brief carries the usual no-change
 *    escape.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readSource } from '../fleet/runs-parked-queue.js';
import { scrubSecrets } from '../util/scrub.js';

/** Items one call may emit; the cell vocabulary is fixed at ten. */
export const PRODUCER_MAINTENANCE_MAX_ITEMS = 8;
const PRODUCER_MAINTENANCE_ITEM_HARD_MAX = 25;
/**
 * Ticks inside the retained window a cell needs before it counts as
 * recurring — the same absolute-evidence bar CREDIT_RELEASE_RECURRING
 * and TICK_HEALTH_RECURRING apply.
 */
export const PRODUCER_MAINTENANCE_RECURRING = 3;
/** Evidence window: the daemon maintains far more often than this, so it covers the whole retained history of a live install. */
export const PRODUCER_MAINTENANCE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** daemon.json is metadata-only state; 4 MiB is many times the realistic size (100 ticks × bounded ledgers). */
const PRODUCER_MAINTENANCE_MAX_STATE_BYTES = 4 * 1024 * 1024;
/** The writer caps ticks at 100; the fold re-caps defensively. */
const PRODUCER_MAINTENANCE_MAX_TICKS = 200;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Recorded stop-reason strings are closed vocabulary but unbounded text; flatten, scrub and cap before use. */
const MAX_REASON_CHARS = 120;
/** Distinct stop reasons quoted inside one prompt. */
const MAX_STOP_REASONS = 8;
/** Future-skew allowance on tick timestamps, same convention the credit-release fold applies. */
const PRODUCER_MAINTENANCE_FUTURE_SKEW_MS = 60_000;
/** The fleet's own repository label: repair-machinery evidence is this install's, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** State-file path named inside item prompts, relative to the ASHLR root. */
const DAEMON_STATE_RELATIVE = 'daemon.json';

/**
 * The adverse cells the fold can emit, one per recorded field group.
 * Order is the id-hash input only; emission order is by recorded ticks.
 */
export const PRODUCER_MAINTENANCE_CELLS = [
  'inbox-unavailable',
  'dispatch-source',
  'handoff-journal',
  'handoff-compaction',
  'repair-queue-failures',
  'repair-lifecycle-unavailable',
  'repair-prune-failed',
  'repair-reservations-blocked',
  'reslice-parents-missing',
  'rejection-learning-incomplete',
] as const;
export type ProducerMaintenanceCell = typeof PRODUCER_MAINTENANCE_CELLS[number];

/** Which recorded denominator a cell's "N of M" evidence line quotes. */
type CellScope = 'repair-pass' | 'maintenance-tick' | 'rejection-sweep';

export interface ProducerMaintenanceItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** ASHLR root override for the state file (default: ~/.ashlr, daemonStatePath()'s own resolution — ASHLR_HOME does not relocate daemon.json). */
  rootDir?: string;
  /** Most items one call emits (default PRODUCER_MAINTENANCE_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the evidence window (default: now). */
  now?: Date;
}

/** The repository name both vocabularies record: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

/** ASHLR root the daemon state file lives under: explicit override, else ~/.ashlr — daemonStatePath()'s own resolution (ASHLR_HOME is NOT consulted for daemon.json). */
function ashlrRoot(rootDir: string | undefined): string {
  if (rootDir !== undefined && rootDir.trim() !== '') return rootDir;
  return join(homedir(), '.ashlr');
}

/** Recorded strings are unbounded text; scrub secrets, flatten to one line and cap. */
function fieldText(value: string, max: number): string {
  return scrubSecrets(value).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Tolerant fold of daemon.json's ticks[] producerMaintenance.*
// ---------------------------------------------------------------------------

/** A finite recorded count, or null when the field is absent or not a usable number. */
function finiteCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A recorded boolean, or null when the field is absent or not a boolean. */
function boolField(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** A recorded non-empty string, or null. Compared against closed vocabularies only — never embedded raw. */
function stringField(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Context tallies one tick's producerMaintenance record adds to the fold — every field optional in the record, summed only when finite. */
interface MaintenanceAdd {
  eligible: number;
  queued: number;
  failed: number;
  captureQueued: number;
  noDiffQueued: number;
  retired: number;
  exhausted: number;
  quarantined: number;
  pruned: number;
  lifecycleUnavailable: number;
  pruneFailed: number;
  rootless: number;
  depthRejected: number;
  alreadyActive: number;
  handoffObservations: number;
  handoffCompacted: number;
  resliceResolved: number;
  resliceMissing: number;
  reservationBlocked: number;
  rejectionScanned: number;
  rejectionWritten: number;
  rejectionSkipped: number;
}

const ZERO_ADD: MaintenanceAdd = {
  eligible: 0, queued: 0, failed: 0,
  captureQueued: 0, noDiffQueued: 0,
  retired: 0, exhausted: 0, quarantined: 0,
  pruned: 0, lifecycleUnavailable: 0, pruneFailed: 0,
  rootless: 0, depthRejected: 0, alreadyActive: 0,
  handoffObservations: 0, handoffCompacted: 0,
  resliceResolved: 0, resliceMissing: 0,
  reservationBlocked: 0,
  rejectionScanned: 0, rejectionWritten: 0, rejectionSkipped: 0,
};

interface MaintenanceTick {
  tsMs: number;
  ts: string;
  /** The tick carried a producerMaintenance record at all. */
  maintenance: boolean;
  /** proposalRepair === true — the proposal-repair pass ran and recorded a result. */
  repairRan: boolean;
  /** proposalRepair === false — the repair pass did not run (config gate, cadence or phase skip; designed hold). */
  repairSkipped: boolean;
  /** skippedByCadence === true — the maintenance interval had not elapsed (designed hold). */
  cadenceSkipped: boolean;
  /** rejectionLearningScanned recorded — the self-improve-gated sweep ran. */
  rejectionRan: boolean;
  /** Adverse cells this tick's record carries. */
  cells: ProducerMaintenanceCell[];
  /** Sanitized dispatch-source stop reasons on this tick (bounded). */
  stopReasons: string[];
  add: MaintenanceAdd;
}

/**
 * Parse one persisted tick; null when it cannot be placed inside the
 * evidence window. Cell evaluation happens here because every predicate
 * reads the same parsed fields — absent fields stay null and can never
 * satisfy an adverse check.
 */
function maintenanceTick(value: unknown, windowStartMs: number, windowEndMs: number): MaintenanceTick | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row['ts'] !== 'string') return null;
  const tsMs = Date.parse(row['ts']);
  if (!Number.isFinite(tsMs) || tsMs < windowStartMs || tsMs > windowEndMs) return null;

  const pm = typeof row['producerMaintenance'] === 'object' && row['producerMaintenance'] !== null && !Array.isArray(row['producerMaintenance'])
    ? row['producerMaintenance'] as Record<string, unknown>
    : null;
  if (pm === null) {
    return {
      tsMs, ts: row['ts'], maintenance: false, repairRan: false, repairSkipped: false,
      cadenceSkipped: false, rejectionRan: false, cells: [], stopReasons: [], add: { ...ZERO_ADD },
    };
  }

  const inboxAvailable = boolField(pm['proposalRepairInboxAvailable']);
  const dispatchState = stringField(pm['dispatchRepairSourceState']);
  const dispatchComplete = boolField(pm['dispatchRepairSourceComplete']);
  const dispatchInvalidRows = finiteCount(pm['dispatchRepairSourceInvalidRows']);
  const dispatchUnreadableFiles = finiteCount(pm['dispatchRepairSourceUnreadableFiles']);
  const handoffState = stringField(pm['repairHandoffSourceState']);
  const handoffInvalidRows = finiteCount(pm['repairHandoffInvalidRows']);
  const handoffConflictingIds = finiteCount(pm['repairHandoffConflictingIds']);
  const failed = finiteCount(pm['proposalRepairFailed']);
  const reservationState = stringField(pm['repairAttemptReservationState']);
  const reservationsBlocked = finiteCount(pm['repairAttemptReservationsBlocked']);

  const cells: ProducerMaintenanceCell[] = [];

  // The proposals inbox read failed or the repair call itself threw —
  // the daemon's catch fabricates this same record, so the cell's prompt
  // names both possibilities.
  if (inboxAvailable === false) cells.push('inbox-unavailable');

  // The combined dispatch-production + repair-handoff event read failed
  // its completeness bar while the inbox stayed readable — the fabricated
  // degraded fields an inbox abort writes never double-count here. The
  // 'missing' fresh-install state and unknown future states stay silent.
  const dispatchRecorded = dispatchState !== null || dispatchComplete !== null
    || dispatchInvalidRows !== null || dispatchUnreadableFiles !== null;
  if (
    dispatchRecorded && inboxAvailable !== false && (
      dispatchState === 'degraded' || dispatchComplete === false
      || (dispatchInvalidRows ?? 0) > 0 || (dispatchUnreadableFiles ?? 0) > 0
    )
  ) cells.push('dispatch-source');

  // The repair-handoff journals fail the same healthy-projection bar
  // fleet status applies — degraded source state (which also covers
  // per-file invalid rows, conflicting ids, limit-exceeded and parent
  // quarantine), or recorded invalid/conflicting tallies on an otherwise
  // readable read. 'missing' is the fresh-install state, never adverse.
  if (
    handoffState === 'degraded'
    || (handoffInvalidRows ?? 0) > 0
    || (handoffConflictingIds ?? 0) > 0
  ) cells.push('handoff-journal');

  // Compaction only runs on otherwise-clean passes, so a recorded 1 is
  // a persistent write/lock problem, not a cascade of the aborts above.
  if ((finiteCount(pm['repairHandoffCompactionUnavailable']) ?? 0) > 0) cells.push('handoff-compaction');

  // proposalRepairFailed counts the two abort paths (each records 1) and
  // per-proposal mutation-lock refusals on rejected-capture repairs.
  // Neither abort path explains a failure recorded beside a readable
  // inbox and a clean dispatch source — that remainder is the lock path.
  if (
    failed !== null && failed > 0
    && inboxAvailable !== false
    && dispatchState !== 'degraded'
    && dispatchComplete !== false
  ) cells.push('repair-queue-failures');

  if ((finiteCount(pm['dispatchRepairLifecycleUnavailable']) ?? 0) > 0) cells.push('repair-lifecycle-unavailable');
  if ((finiteCount(pm['dispatchRepairPruneFailed']) ?? 0) > 0) cells.push('repair-prune-failed');

  // Dispatch-selection reservation blocks are written per-tick whenever
  // ambiguousRepairReservationKeys is non-empty — independent of whether
  // the producer-maintenance pass itself ran this tick.
  if (reservationState === 'blocked-ambiguous' || (reservationsBlocked ?? 0) > 0) {
    cells.push('repair-reservations-blocked');
  }

  // Diagnostic-reslice parent resolution is likewise a per-tick
  // dispatch-selection counter written whenever producerMaintenance
  // exists; missing parents quarantine the reslice items.
  if ((finiteCount(pm['diagnosticResliceParentsMissing']) ?? 0) > 0) cells.push('reslice-parents-missing');

  // The self-improve-gated rejection-learning sweep records
  // sourceComplete:false for a degraded decisions read, a per-proposal
  // degraded read, the 200-candidate cap or an ancillary-budget
  // interruption — the tick cannot say which, so the prompt says so.
  if (boolField(pm['rejectionLearningSourceComplete']) === false) cells.push('rejection-learning-incomplete');

  const rawReasons = pm['dispatchRepairSourceStopReasons'];
  const stopReasons: string[] = [];
  if (Array.isArray(rawReasons)) {
    for (const entry of rawReasons.slice(0, MAX_STOP_REASONS)) {
      if (typeof entry !== 'string') continue;
      const text = fieldText(entry, MAX_REASON_CHARS);
      if (text !== '' && !stopReasons.includes(text)) stopReasons.push(text);
    }
  }

  const num = (key: string): number => finiteCount(pm[key]) ?? 0;
  return {
    tsMs,
    ts: row['ts'],
    maintenance: true,
    repairRan: pm['proposalRepair'] === true,
    repairSkipped: pm['proposalRepair'] === false,
    cadenceSkipped: pm['skippedByCadence'] === true,
    rejectionRan: finiteCount(pm['rejectionLearningScanned']) !== null,
    cells,
    stopReasons,
    add: {
      eligible: num('proposalRepairEligible'),
      queued: num('proposalRepairQueued'),
      failed: num('proposalRepairFailed'),
      captureQueued: num('dispatchCaptureRepairQueued'),
      noDiffQueued: num('dispatchNoDiffResliceQueued'),
      retired: num('dispatchRepairRetired'),
      exhausted: num('dispatchRepairExhausted'),
      quarantined: num('dispatchRepairQuarantined'),
      pruned: num('dispatchRepairPruned'),
      lifecycleUnavailable: num('dispatchRepairLifecycleUnavailable'),
      pruneFailed: num('dispatchRepairPruneFailed'),
      rootless: num('repairRootAdmissionRootless'),
      depthRejected: num('repairRootAdmissionDepthRejected'),
      alreadyActive: num('repairRootAdmissionAlreadyActive'),
      handoffObservations: num('repairHandoffObservations'),
      handoffCompacted: num('repairHandoffCompacted'),
      resliceResolved: num('diagnosticResliceParentsResolved'),
      resliceMissing: num('diagnosticResliceParentsMissing'),
      reservationBlocked: num('repairAttemptReservationsBlocked'),
      rejectionScanned: num('rejectionLearningScanned'),
      rejectionWritten: num('rejectionLearningWritten'),
      rejectionSkipped: num('rejectionLearningSkipped'),
    },
  };
}

export interface ProducerMaintenanceCellTally {
  /** The adverse cell as recorded. */
  cell: ProducerMaintenanceCell;
  /** Distinct in-window ticks that carried this cell's evidence. */
  ticks: number;
  /** ISO timestamps bounding the cell's in-window observations. */
  firstSeen: string;
  lastSeen: string;
  /** Dispatch-source stop reasons observed on this cell's ticks — populated only for 'dispatch-source'. */
  stopReasons: Map<string, number>;
}

export interface ProducerMaintenanceFold {
  /** In-window ticks the fold consumed. */
  ticks: number;
  /** Ticks dropped for a missing/unparseable/out-of-window timestamp. */
  skippedTicks: number;
  /** In-window ticks carrying any producerMaintenance record. */
  maintenanceTicks: number;
  /** Ticks where the proposal-repair pass ran (proposalRepair === true). */
  repairPasses: number;
  /** Ticks where the repair pass did not run (proposalRepair === false — config gate, cadence or phase skip). */
  repairSkippedTicks: number;
  /** Ticks skipped because the maintenance interval had not elapsed. */
  cadenceSkippedTicks: number;
  /** Ticks where the rejection-learning sweep ran (rejectionLearningScanned recorded). */
  rejectionSweeps: number;
  /** Summed funnel tallies across in-window ticks — context, never the recurrence count. */
  eligible: number;
  queued: number;
  failed: number;
  captureQueued: number;
  noDiffQueued: number;
  retired: number;
  exhausted: number;
  quarantined: number;
  pruned: number;
  lifecycleUnavailable: number;
  pruneFailed: number;
  rootless: number;
  depthRejected: number;
  alreadyActive: number;
  handoffObservations: number;
  handoffCompacted: number;
  resliceResolved: number;
  resliceMissing: number;
  reservationBlocked: number;
  rejectionScanned: number;
  rejectionWritten: number;
  rejectionSkipped: number;
  cells: ProducerMaintenanceCellTally[];
}

/**
 * Fold persisted daemon ticks into the producer-maintenance pass's
 * tallies. Pure: `rows` is the already-parsed `ticks` array (or any
 * equivalent row list); rows that cannot be placed inside
 * [now-window, now+skew] are counted under skippedTicks, never guessed
 * into the window. Ticks whose producerMaintenance carries none of a
 * cell's fields are passes where that machinery did not run — context,
 * never evidence.
 */
export function foldProducerMaintenance(rows: readonly unknown[], now: Date = new Date(), windowMs: number = PRODUCER_MAINTENANCE_WINDOW_MS): ProducerMaintenanceFold {
  const nowMs = now.getTime();
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + PRODUCER_MAINTENANCE_FUTURE_SKEW_MS;
  const fold: ProducerMaintenanceFold = {
    ticks: 0, skippedTicks: 0,
    maintenanceTicks: 0, repairPasses: 0, repairSkippedTicks: 0,
    cadenceSkippedTicks: 0, rejectionSweeps: 0,
    eligible: 0, queued: 0, failed: 0,
    captureQueued: 0, noDiffQueued: 0,
    retired: 0, exhausted: 0, quarantined: 0,
    pruned: 0, lifecycleUnavailable: 0, pruneFailed: 0,
    rootless: 0, depthRejected: 0, alreadyActive: 0,
    handoffObservations: 0, handoffCompacted: 0,
    resliceResolved: 0, resliceMissing: 0,
    reservationBlocked: 0,
    rejectionScanned: 0, rejectionWritten: 0, rejectionSkipped: 0,
    cells: [],
  };
  const byCell = new Map<ProducerMaintenanceCell, ProducerMaintenanceCellTally>();

  for (const raw of rows.slice(-PRODUCER_MAINTENANCE_MAX_TICKS)) {
    const tick = maintenanceTick(raw, windowStartMs, windowEndMs);
    if (tick === null) { fold.skippedTicks += 1; continue; }
    fold.ticks += 1;
    if (!tick.maintenance) continue;
    fold.maintenanceTicks += 1;
    if (tick.repairRan) fold.repairPasses += 1;
    if (tick.repairSkipped) fold.repairSkippedTicks += 1;
    if (tick.cadenceSkipped) fold.cadenceSkippedTicks += 1;
    if (tick.rejectionRan) fold.rejectionSweeps += 1;
    const add = tick.add;
    fold.eligible += add.eligible;
    fold.queued += add.queued;
    fold.failed += add.failed;
    fold.captureQueued += add.captureQueued;
    fold.noDiffQueued += add.noDiffQueued;
    fold.retired += add.retired;
    fold.exhausted += add.exhausted;
    fold.quarantined += add.quarantined;
    fold.pruned += add.pruned;
    fold.lifecycleUnavailable += add.lifecycleUnavailable;
    fold.pruneFailed += add.pruneFailed;
    fold.rootless += add.rootless;
    fold.depthRejected += add.depthRejected;
    fold.alreadyActive += add.alreadyActive;
    fold.handoffObservations += add.handoffObservations;
    fold.handoffCompacted += add.handoffCompacted;
    fold.resliceResolved += add.resliceResolved;
    fold.resliceMissing += add.resliceMissing;
    fold.reservationBlocked += add.reservationBlocked;
    fold.rejectionScanned += add.rejectionScanned;
    fold.rejectionWritten += add.rejectionWritten;
    fold.rejectionSkipped += add.rejectionSkipped;

    for (const cell of tick.cells) {
      let tally = byCell.get(cell);
      if (tally === undefined) {
        tally = { cell, ticks: 0, firstSeen: tick.ts, lastSeen: tick.ts, stopReasons: new Map() };
        byCell.set(cell, tally);
      }
      tally.ticks += 1;
      tally.lastSeen = tick.ts;
      for (const reason of tick.stopReasons) {
        tally.stopReasons.set(reason, (tally.stopReasons.get(reason) ?? 0) + 1);
      }
    }
  }

  fold.cells = [...byCell.values()]
    .sort((a, b) => b.ticks - a.ticks || a.cell.localeCompare(b.cell));
  return fold;
}

// ---------------------------------------------------------------------------
// Backlog items
// ---------------------------------------------------------------------------

interface BacklogCandidate {
  item: CloudBacklogItem;
  /** Recorded tick count — the sort key, never part of the item. */
  passes: number;
}

/** The machinery context every prompt quotes: what the window recorded across the pass families. */
function contextBlock(fold: ProducerMaintenanceFold): string {
  return [
    `Producer-maintenance context: ${fold.maintenanceTicks} in-window tick(s) carried a producerMaintenance record; ${fold.repairPasses} ran the proposal-repair pass recording ${fold.eligible} eligible / ${fold.queued} queued repair item(s) — capture repairs queued ${fold.captureQueued}, no-diff reslices queued ${fold.noDiffQueued}, ${fold.failed} recorded pass failure(s); ${fold.cadenceSkippedTicks} tick(s) were cadence-skipped and ${fold.repairSkippedTicks} recorded proposalRepair:false (config gate, cadence or phase skip). Lifecycle dispositions recorded ${fold.retired} retired / ${fold.exhausted} exhausted / ${fold.quarantined} quarantined / ${fold.pruned} pruned; root admission recorded ${fold.rootless} rootless / ${fold.depthRejected} depth-rejected / ${fold.alreadyActive} already-active guard rejection(s); the handoff journal recorded ${fold.handoffObservations} observation(s) and compacted ${fold.handoffCompacted}; diagnostic reslices resolved ${fold.resliceResolved} parent(s) with ${fold.resliceMissing} missing; ${fold.rejectionSweeps} rejection-learning sweep(s) ran recording ${fold.rejectionScanned} scanned / ${fold.rejectionWritten} written / ${fold.rejectionSkipped} skipped.`,
    'Designed holds that never become items: skippedByCadence ticks (the maintenance interval had not elapsed), proposalRepair:false (the repair pass did not run — config gate, cadence or phase skip), \'missing\' source states on fresh installs, lifecycle dispositions retired/exhausted/quarantined (repairs completing their lifecycle), root-admission rootless/depth-rejected/already-active tallies (guards rejecting malformed or duplicate repair items), and every postMergeCredit* field — the credit-release feed owns that sweep\'s per-reason evidence. If investigation shows the recurring signal is one of those designed states or a transient that no longer reproduces, report no-change and name the evidence.',
  ].join('\n');
}

function evidenceFooter(): string {
  return [
    `The ledger is ${DAEMON_STATE_RELATIVE} under ~/.ashlr (daemonStatePath()'s resolution; ASHLR_HOME does not relocate it): each ticks[].producerMaintenance.* field records one daemon producer-maintenance pass — the proposal-repair queue sweep (queueProposalRepairWorkForPendingProposals in src/core/fleet/proposal-repair-work.ts) plus the per-tick dispatch-selection reservation and reslice-parent tallies and the self-improve-gated rejection-learning sweep (sweepRejectionLearning in src/core/fleet/self-improve.ts). \`phm daemon status --json\` shows only the LAST tick's summary, so recurrence is invisible there. Ticks whose producerMaintenance carries none of a cell's fields are passes where that machinery did not run — context, never evidence.`,
    'Row-level recurrence of minted repair handoffs and adverse dispatch-production outcomes is folded by the repair-handoff and dispatch-production feeds beside this one; this feed reads only the pass-health counters the tick records.',
  ].join('\n');
}

/** The recorded denominator a cell's evidence line quotes, with its label. */
function cellScope(cell: ProducerMaintenanceCell, fold: ProducerMaintenanceFold): { count: number; label: string } {
  switch (CELL_SCOPE[cell]) {
    case 'repair-pass': return { count: fold.repairPasses, label: 'in-window producer-repair pass(es)' };
    case 'maintenance-tick': return { count: fold.maintenanceTicks, label: 'in-window producer-maintenance tick(s)' };
    case 'rejection-sweep': return { count: fold.rejectionSweeps, label: 'in-window rejection-learning sweep(s)' };
  }
}

const CELL_SCOPE: Record<ProducerMaintenanceCell, CellScope> = {
  'inbox-unavailable': 'repair-pass',
  'dispatch-source': 'repair-pass',
  'handoff-journal': 'repair-pass',
  'handoff-compaction': 'repair-pass',
  'repair-queue-failures': 'repair-pass',
  'repair-lifecycle-unavailable': 'repair-pass',
  'repair-prune-failed': 'repair-pass',
  'repair-reservations-blocked': 'maintenance-tick',
  'reslice-parents-missing': 'maintenance-tick',
  'rejection-learning-incomplete': 'rejection-sweep',
};

const CELL_TITLE: Record<ProducerMaintenanceCell, string> = {
  'inbox-unavailable': 'Proposal-repair passes keep aborting on the proposals inbox',
  'dispatch-source': 'Dispatch-event source keeps degrading proposal-repair passes',
  'handoff-journal': 'Repair-handoff journal keeps failing its healthy bar',
  'handoff-compaction': 'Repair-handoff compaction keeps reporting unavailable',
  'repair-queue-failures': 'Proposal-repair queueing keeps failing on mutation locks',
  'repair-lifecycle-unavailable': 'Generated-repair lifecycle keeps reporting unavailable',
  'repair-prune-failed': 'Repair-queue pruning keeps failing',
  'repair-reservations-blocked': 'Repair dispatch keeps blocking on ambiguous attempt reservations',
  'reslice-parents-missing': 'Diagnostic reslices keep losing their parent proposals',
  'rejection-learning-incomplete': 'Rejection-learning sweep keeps reporting incomplete sources',
};

const CELL_GUIDANCE: Record<ProducerMaintenanceCell, string> = {
  'inbox-unavailable': 'proposalRepairInboxAvailable:false means listProposalsDetailed({requireComplete:true}) returned degraded or incomplete, or the repair call itself threw — the daemon\'s catch fabricates this same record, so check recent daemon stderr for \'proposal repair queue failed\' to tell them apart. While it lasts every repair pass aborts before scanning: pending proposals, rejected-capture recoveries, capture repairs and no-diff reslices all starve. Find which inbox partition or read path is degraded (src/core/inbox/store.ts) or what keeps throwing.',
  'dispatch-source': 'dispatchRepairSourceState:\'degraded\', dispatchRepairSourceComplete:false, or recorded invalid/unreadable rows mean readRecentDispatchEvents\' combined dispatch-production + repair-handoff read failed its completeness bar, so the pass aborts before queueing capture repairs or no-diff reslices (dispatchCaptureRepairFailed/dispatchNoDiffResliceFailed record 1 on those passes). dispatchRepairSourceStopReasons names why the production side stopped (event-limit, file-limit, byte-limit, row-limit, io-error or attempt-identity-*); repairHandoffSourceState names the journal side. Find which ledger is truncated, unreadable or identity-conflicting (src/core/fleet/dispatch-production-ledger.ts, src/core/fleet/repair-handoff-journal.ts).',
  'handoff-journal': 'repairHandoffSourceState:\'degraded\' or recorded repairHandoffInvalidRows/repairHandoffConflictingIds mean the repair-handoff journals (repair-handoffs.jsonl, repair-handoffs-v2.jsonl under ~/.ashlr/fleet/) fail the same healthy-projection bar fleet status applies — degraded also covers per-file invalid rows, conflicting event ids, the record limit and parent-evidence quarantine. Row-level recurrence of minted handoffs is the repair-handoff feed\'s evidence; this cell is the journal\'s READ health. Find which journal file carries the bad rows (src/core/fleet/repair-handoff-journal.ts).',
  'handoff-compaction': 'repairHandoffCompactionUnavailable:1 means compactRepairHandoffs reported unavailable on an otherwise-clean pass — compaction only runs when the pass recorded no failures, so a recurring 1 is a persistent write or lock problem, not a cascade of the aborts above. The append-only journals cannot compact and grow unbounded while it lasts. Find why compaction cannot run (src/core/fleet/repair-handoff-journal.ts compactRepairHandoffs).',
  'repair-queue-failures': 'proposalRepairFailed>0 beside a readable inbox and a clean dispatch source is the unexplained remainder: the only remaining writer of that counter is acquireProposalMutationLock refusing a rejected-capture proposal\'s live fence, so those proposals never get repair work items. Recurring refusals mean a stuck mutation-lock file or a hotly contested proposal; the tick does not record which proposal ids — check the proposal mutation locks under ~/.ashlr and recent daemon stderr (src/core/fleet/proposal-repair-work.ts).',
  'repair-lifecycle-unavailable': 'dispatchRepairLifecycleUnavailable>0 means observeLifecycle could not prove lifecycle state for queued generated-repair items — an unreadable lifecycle store or a failed dispatch-production attempt-receipt reconciliation — so they stay dispatch-blocked as retained inventory every pass. Find which lifecycle read fails closed (readGeneratedRepairLifecycle, resolveDispatchProductionAttemptReceiptWitnesses in src/core/fleet/proposal-repair-work.ts and the dispatch-production ledger).',
  'repair-prune-failed': 'dispatchRepairPruneFailed>0 means pruneQueuedSelfHealItems could not remove terminal or quarantined repair items from the queued self-heal store, so dead repair work stays queued and the queue grows every pass. Find which store write or lock the prune path keeps failing on (src/core/fleet/proposal-repair-work.ts, the queued-items store).',
  'repair-reservations-blocked': 'repairAttemptReservationState:\'blocked-ambiguous\' (with repairAttemptReservationsBlocked counting the blocked roots) means filterGeneratedRepairDispatch\'s reconcileGeneratedRepairReservationForItem keeps returning \'blocked\' for repair items whose attempt-reservation markers cannot be reconciled to a proven attempt — those roots are fail-closed excluded from dispatch on every tick. Find which reservation markers are ambiguous or corrupt (generatedRepairReservationPath / reconcileGeneratedRepairReservationForItem in src/core/daemon/loop.ts and the generated-repair reservation store).',
  'reslice-parents-missing': 'diagnosticResliceParentsMissing>0 means resolveDiagnosticResliceParents cannot resolve the parent proposal or objective for queued diagnostic-reslice items, so they quarantine as parent-missing and the reslice lane starves while it lasts. Parents may be collected before the reslice dispatches, or the items may carry stale parent identity — find which (src/core/fleet/proposal-repair-work.ts resolveDiagnosticResliceParents and the parent-missing quarantine reasons).',
  'rejection-learning-incomplete': 'rejectionLearningSourceComplete:false means sweepRejectionLearning could not see everything: the decisions-ledger read degraded or went incomplete, a per-proposal decisions read degraded, the 200-candidate cap truncated the pass, or the ancillary budget interrupted it — the tick record cannot say which of the four fired. While it lasts the fleet stops learning lessons from judge rejections. Check readDecisionsDetailed health, whether scanned rows routinely sit at the candidate cap, and ancillary budget pressure (src/core/fleet/self-improve.ts sweepRejectionLearning).',
};

/** The per-cell evidence sentence — what the tick recorded, quoted as recorded. */
function cellLead(cell: ProducerMaintenanceCell, tally: ProducerMaintenanceCellTally, fold: ProducerMaintenanceFold): string {
  const scope = cellScope(cell, fold);
  const base = `Phantom's daemon state recorded ${CELL_EVIDENCE[cell]} on ${tally.ticks} of ${scope.count} ${scope.label}`;
  const reasons = cell === 'dispatch-source' && tally.stopReasons.size > 0
    ? ` Recorded dispatch-source stop reasons: ${[...tally.stopReasons.entries()].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${r}×${n}`).join(', ')}.`
    : '';
  return `${base}.${reasons} The self-improvement machinery's own ${CELL_AREA[cell]} recurring across the retained history.`;
}

const CELL_EVIDENCE: Record<ProducerMaintenanceCell, string> = {
  'inbox-unavailable': 'proposalRepairInboxAvailable:false — the proposals inbox read failed or the repair pass threw',
  'dispatch-source': 'a degraded or incomplete dispatch-event source (dispatchRepairSourceState:\'degraded\', dispatchRepairSourceComplete:false, or recorded invalid/unreadable rows)',
  'handoff-journal': 'the repair-handoff journal failing its healthy bar (repairHandoffSourceState:\'degraded\' or recorded invalid/conflicting rows)',
  'handoff-compaction': 'repairHandoffCompactionUnavailable:1 — handoff compaction reporting unavailable',
  'repair-queue-failures': 'proposalRepairFailed>0 with a readable inbox and a clean dispatch source — the unexplained mutation-lock failure path',
  'repair-lifecycle-unavailable': 'dispatchRepairLifecycleUnavailable>0 — generated-repair lifecycle proofs failing closed',
  'repair-prune-failed': 'dispatchRepairPruneFailed>0 — the repair-queue prune failing',
  'repair-reservations-blocked': 'repairAttemptReservationState:\'blocked-ambiguous\' — repair roots fail-closed blocked on ambiguous attempt reservations',
  'reslice-parents-missing': 'diagnosticResliceParentsMissing>0 — diagnostic-reslice parents failing resolution',
  'rejection-learning-incomplete': 'rejectionLearningSourceComplete:false — the rejection-learning sweep reporting an incomplete source',
};

const CELL_AREA: Record<ProducerMaintenanceCell, string> = {
  'inbox-unavailable': 'proposal-repair inbox path',
  'dispatch-source': 'dispatch-event source read',
  'handoff-journal': 'repair-handoff journal read',
  'handoff-compaction': 'repair-handoff compaction',
  'repair-queue-failures': 'repair-queue mutation-lock path',
  'repair-lifecycle-unavailable': 'generated-repair lifecycle read',
  'repair-prune-failed': 'repair-queue prune',
  'repair-reservations-blocked': 'repair-attempt reservation reconciliation',
  'reslice-parents-missing': 'diagnostic-reslice parent resolution',
  'rejection-learning-incomplete': 'rejection-learning sweep',
};

function cellItem(cell: ProducerMaintenanceCell, tally: ProducerMaintenanceCellTally, fold: ProducerMaintenanceFold, repo: string): BacklogCandidate {
  const id = `producer-maintenance-${createHash('sha256').update(`cell:${cell}`).digest('hex').slice(0, 16)}`;
  const title = CELL_TITLE[cell].slice(0, MAX_TITLE_CHARS);
  const prompt = [
    cellLead(cell, tally, fold),
    '',
    `Window: ${tally.firstSeen} → ${tally.lastSeen}.`,
    '',
    contextBlock(fold),
    '',
    CELL_GUIDANCE[cell],
    '',
    evidenceFooter(),
  ].join('\n');
  return {
    item: {
      id,
      title,
      prompt,
      area: 'producer-maintenance',
      priority: 3,
      ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
    },
    passes: tally.ticks,
  };
}

/**
 * Backlog items for the daemon producer-maintenance passes' recurring
 * machinery failures — the ten adverse cells above — worst-recorded
 * first. Total: any read or fold failure yields no items rather than
 * throwing into discovery.
 */
export async function producerMaintenanceBacklogItems(opts: ProducerMaintenanceItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const statePath = join(ashlrRoot(opts.rootDir), DAEMON_STATE_RELATIVE);
    const read = await readSource(statePath, PRODUCER_MAINTENANCE_MAX_STATE_BYTES, false);
    if (read.state !== 'healthy') return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return [];
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
    const ticks = (parsed as Record<string, unknown>)['ticks'];
    if (!Array.isArray(ticks)) return [];
    const fold = foldProducerMaintenance(ticks, opts.now ?? new Date());

    const candidates: BacklogCandidate[] = [];
    for (const tally of fold.cells) {
      if (tally.ticks < PRODUCER_MAINTENANCE_RECURRING) continue;
      candidates.push(cellItem(tally.cell, tally, fold, repo));
    }
    candidates.sort((a, b) => b.passes - a.passes || a.item.id.localeCompare(b.item.id));
    const limit = Math.max(1, Math.min(opts.limit ?? PRODUCER_MAINTENANCE_MAX_ITEMS, PRODUCER_MAINTENANCE_ITEM_HARD_MAX));
    return candidates.slice(0, limit).map((c) => c.item);
  } catch {
    return [];
  }
}
