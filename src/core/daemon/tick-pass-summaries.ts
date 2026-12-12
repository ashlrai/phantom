/**
 * DaemonTick pass-summary projection: fold a pass's full result into the
 * bounded metadata record tick() persists on ticks[]. Kept in its own
 * module so the projection rules — which evidence survives into
 * daemon.json and which all-zero results stay absent — are unit-testable
 * without the daemon harness.
 */
import type { DaemonTick } from '../types.js';
import type { RemoteHandoffReconcileResult } from '../inbox/remote-handoff.js';
import type { AutoMergePassResult } from '../fleet/automerge-pass.js';

/**
 * Bound on the per-check skip tally autoMergeTickSummary records: the check
 * vocabulary is closed (~20 names) but the field is a free string, so the
 * record caps distinct keys and folds the tail into 'other' — the count
 * stays honest while daemon.json stays bounded across 100 retained ticks.
 */
const AUTO_MERGE_SKIPPED_CHECKS_MAX = 24;
const AUTO_MERGE_SKIP_CHECK_MAX_CHARS = 64;
const AUTO_MERGE_SKIP_REASON_MAX_CHARS = 200;

export function autoMergeTickSummary(result: AutoMergePassResult | null): DaemonTick['autoMerge'] | undefined {
  if (!result) return undefined;
  const attempted = typeof result.attempted === 'number' ? result.attempted : 0;
  const judgePerPass = typeof result.judgePerPass === 'number' ? result.judgePerPass : 0;
  const judged = typeof result.judged === 'number' ? result.judged : 0;
  const judgeCapped = typeof result.judgeCapped === 'number' ? result.judgeCapped : 0;
  const verifyBeforeJudgePerPass = typeof result.verifyBeforeJudgePerPass === 'number'
    ? result.verifyBeforeJudgePerPass
    : 0;
  const verifyBeforeJudgeRan = typeof result.verifyBeforeJudgeRan === 'number' ? result.verifyBeforeJudgeRan : 0;
  const verifyBeforeJudgeCapped = typeof result.verifyBeforeJudgeCapped === 'number' ? result.verifyBeforeJudgeCapped : 0;
  const judgeEstimatedSpendUsd = typeof result.judgeEstimatedSpendUsd === 'number'
    ? Math.max(0, result.judgeEstimatedSpendUsd)
    : 0;
  const merged = typeof result.merged === 'number' ? result.merged : 0;
  const handoffs = typeof result.handoffs === 'number' ? result.handoffs : 0;
  const autoArchived = typeof result.autoArchived === 'number' ? result.autoArchived : 0;
  const ttlRejected = typeof result.ttlRejected === 'number' ? result.ttlRejected : 0;
  const invalidRejected = typeof result.invalidRejected === 'number' ? result.invalidRejected : 0;
  // Per-check skip tally: AutoMergePassResult.skipped is the pass's only
  // record of WHICH gate/readiness/verification check held each proposal —
  // the additive M193 checks (red-team, blast-radius, claim-integrity,
  // spec-contract, merge-gate-contract), the outcome-standing/current
  // holds, readiness-preflight and the verify-before-judge/-merge
  // variants. Every one of those skips `continue`s before attempted++ or
  // any judge counter, so a pass whose whole pending queue was held
  // produced attempted=0/judged=0/merged=0 and used to vanish from the
  // tick record entirely — a fail-closed check firing every pass looked
  // identical to an empty queue. Tally by check name with the first
  // recorded reason; check names are code-controlled but bounded
  // defensively anyway.
  const skippedByCheck = new Map<string, { count: number; reason?: string }>();
  if (Array.isArray(result.skipped)) {
    for (const entry of result.skipped) {
      if (typeof entry !== 'object' || entry === null) continue;
      const check = (entry as { check?: unknown }).check;
      if (typeof check !== 'string' || check.trim() === '') continue;
      const name = check.trim().slice(0, AUTO_MERGE_SKIP_CHECK_MAX_CHARS);
      const reasonRaw = (entry as { reason?: unknown }).reason;
      const reason = typeof reasonRaw === 'string' && reasonRaw !== ''
        ? reasonRaw.slice(0, AUTO_MERGE_SKIP_REASON_MAX_CHARS)
        : undefined;
      const cell = skippedByCheck.get(name) ?? { count: 0 };
      cell.count += 1;
      if (cell.reason === undefined && reason !== undefined) cell.reason = reason;
      skippedByCheck.set(name, cell);
    }
  }
  const skippedEntries = [...skippedByCheck.entries()]
    .sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
  const skippedChecks = skippedEntries
    .slice(0, AUTO_MERGE_SKIPPED_CHECKS_MAX)
    .map(([check, cell]) => ({
      check,
      count: cell.count,
      ...(cell.reason !== undefined ? { reason: cell.reason } : {}),
    }));
  if (skippedEntries.length > AUTO_MERGE_SKIPPED_CHECKS_MAX) {
    const overflow = skippedEntries
      .slice(AUTO_MERGE_SKIPPED_CHECKS_MAX)
      .reduce((sum, [, cell]) => sum + cell.count, 0);
    if (overflow > 0) skippedChecks.push({ check: 'other', count: overflow });
  }
  const skippedTotal = skippedChecks.reduce((sum, cell) => sum + cell.count, 0);
  if (
    attempted <= 0 &&
    judged <= 0 &&
    judgeCapped <= 0 &&
    verifyBeforeJudgeRan <= 0 &&
    verifyBeforeJudgeCapped <= 0 &&
    merged <= 0 &&
    handoffs <= 0 &&
    autoArchived <= 0 &&
    ttlRejected <= 0 &&
    invalidRejected <= 0 &&
    skippedTotal <= 0
  ) return undefined;
  return {
    attempted,
    ...(judgePerPass > 0 ? { judgePerPass } : {}),
    judged,
    ...(judgeCapped > 0 ? { judgeCapped } : {}),
    ...(verifyBeforeJudgePerPass > 0 ? { verifyBeforeJudgePerPass } : {}),
    ...(verifyBeforeJudgeRan > 0 ? { verifyBeforeJudgeRan } : {}),
    ...(verifyBeforeJudgeCapped > 0 ? { verifyBeforeJudgeCapped } : {}),
    ...(judgeEstimatedSpendUsd > 0 ? { judgeEstimatedSpendUsd } : {}),
    merged,
    ...(handoffs > 0 ? { handoffs } : {}),
    ...(autoArchived > 0 ? { autoArchived } : {}),
    ...(ttlRejected > 0 ? { ttlRejected } : {}),
    ...(invalidRejected > 0 ? { invalidRejected } : {}),
    ...(skippedChecks.length > 0 ? { skippedChecks } : {}),
  };
}

const REMOTE_HANDOFF_STOP_REASONS_MAX = 5;
const REMOTE_HANDOFF_STOP_REASON_MAX_CHARS = 32;
const REMOTE_HANDOFF_SOURCE_STATES = new Set(['missing', 'healthy', 'degraded']);

export function remoteHandoffTickSummary(
  result: RemoteHandoffReconcileResult | null,
): DaemonTick['remoteHandoff'] | undefined {
  if (!result) return undefined;
  const checked = typeof result.checked === 'number' ? result.checked : 0;
  const merged = typeof result.merged === 'number' ? result.merged : 0;
  const closed = typeof result.closed === 'number' ? result.closed : 0;
  const open = typeof result.open === 'number' ? result.open : 0;
  const unknown = typeof result.unknown === 'number' ? result.unknown : 0;
  // Proven no-PR recoveries and the inbox read's own quality verdict were
  // measured by the reconcile but dropped from the tick record: `recovered`
  // is positive evidence worth keeping, and `sourceQuality` is the ONLY
  // evidence a pass ran when the reconcile refused on a degraded read —
  // every counter stays 0 there, so without it a degraded inbox read was
  // indistinguishable from an empty queue on every retained tick.
  const recovered = typeof result.recovered === 'number' && Number.isFinite(result.recovered) && result.recovered > 0
    ? result.recovered
    : undefined;
  let sourceQuality: NonNullable<DaemonTick['remoteHandoff']>['sourceQuality'];
  const rawQuality = result.sourceQuality;
  if (typeof rawQuality === 'object' && rawQuality !== null) {
    const sourceState = (rawQuality as { sourceState?: unknown }).sourceState;
    const complete = (rawQuality as { complete?: unknown }).complete;
    const stopReasons = (rawQuality as { stopReasons?: unknown }).stopReasons;
    // Only a degraded or incomplete verdict is evidence worth a tick
    // record — the reconcile sets sourceQuality for exactly those reads,
    // and a healthy/missing read with all-zero counters is a clean pass.
    if (
      typeof sourceState === 'string' && REMOTE_HANDOFF_SOURCE_STATES.has(sourceState) &&
      typeof complete === 'boolean' && Array.isArray(stopReasons) &&
      (sourceState === 'degraded' || complete === false)
    ) {
      const reasons = [...new Set(
        stopReasons
          .filter((reason): reason is string => typeof reason === 'string' && reason !== '')
          .map((reason) => reason.slice(0, REMOTE_HANDOFF_STOP_REASON_MAX_CHARS)),
      )].slice(0, REMOTE_HANDOFF_STOP_REASONS_MAX);
      sourceQuality = {
        sourceState: sourceState as 'missing' | 'healthy' | 'degraded',
        complete,
        stopReasons: reasons,
      };
    }
  }
  if (
    checked <= 0 && merged <= 0 && closed <= 0 && open <= 0 && unknown <= 0 &&
    recovered === undefined && sourceQuality === undefined
  ) return undefined;
  return {
    checked,
    merged,
    closed,
    open,
    unknown,
    ...(recovered !== undefined ? { recovered } : {}),
    ...(sourceQuality !== undefined ? { sourceQuality } : {}),
  };
}
