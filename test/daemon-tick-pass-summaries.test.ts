import { describe, expect, it } from 'vitest';
import { autoMergeTickSummary, remoteHandoffTickSummary } from '../src/core/daemon/tick-pass-summaries.js';
import type { AutoMergePassResult } from '../src/core/fleet/automerge-pass.js';
import type { RemoteHandoffReconcileResult } from '../src/core/inbox/remote-handoff.js';

/** Minimal AutoMergePassResult: the projection reads only counters + skipped. */
const mergeResult = (over: Record<string, unknown> = {}): AutoMergePassResult => ({
  attempted: 0,
  merged: 0,
  branched: 0,
  handoffs: 0,
  results: [],
  judged: 0,
  judgePerPass: 0,
  judgeCapped: 0,
  verifyBeforeJudgePerPass: 0,
  verifyBeforeJudgeRan: 0,
  verifyBeforeJudgeCapped: 0,
  judgeEstimatedSpendUsd: 0,
  skipped: [],
  autoArchived: 0,
  ttlRejected: 0,
  invalidRejected: 0,
  ...over,
}) as AutoMergePassResult;

const skip = (check: string, reason = 'held'): { proposalId: string; check: string; reason: string } =>
  ({ proposalId: 'p1', check, reason });

const handoffResult = (over: Record<string, unknown> = {}): RemoteHandoffReconcileResult => ({
  checked: 0,
  merged: 0,
  closed: 0,
  open: 0,
  unknown: 0,
  ...over,
}) as RemoteHandoffReconcileResult;

describe('autoMergeTickSummary', () => {
  it('returns undefined for null and for an all-zero pass', () => {
    expect(autoMergeTickSummary(null)).toBeUndefined();
    expect(autoMergeTickSummary(mergeResult())).toBeUndefined();
    expect(autoMergeTickSummary(mergeResult({ skipped: [] }))).toBeUndefined();
  });

  it('keeps a skips-only pass visible — the counters alone cannot see gate holds', () => {
    // Every skip `continue`s before attempted++/judged++/merged++, so a
    // pass whose whole queue was held used to project to undefined and
    // vanish from daemon.json entirely.
    const summary = autoMergeTickSummary(mergeResult({
      skipped: [
        skip('red-team', 'red-team check failed closed: boom'),
        skip('red-team', 'red-team check failed closed: boom'),
        skip('decision-source', 'decisions ledger source is degraded'),
      ],
    }));
    expect(summary).toMatchObject({ attempted: 0, judged: 0, merged: 0 });
    expect(summary?.skippedChecks).toEqual([
      { check: 'red-team', count: 2, reason: 'red-team check failed closed: boom' },
      { check: 'decision-source', count: 1, reason: 'decisions ledger source is degraded' },
    ]);
  });

  it('tallies per check, keeps the first reason, and sorts by count', () => {
    const summary = autoMergeTickSummary(mergeResult({
      attempted: 3,
      merged: 1,
      skipped: [
        skip('spec-contract', 'first reason'),
        skip('readiness-preflight', 'not ready'),
        skip('spec-contract', 'second reason — ignored'),
      ],
    }));
    expect(summary?.skippedChecks).toEqual([
      { check: 'spec-contract', count: 2, reason: 'first reason' },
      { check: 'readiness-preflight', count: 1, reason: 'not ready' },
    ]);
  });

  it('bounds the record: distinct checks past the cap fold into other', () => {
    const skipped = Array.from({ length: 30 }, (_, i) => skip(`check-${String(i).padStart(2, '0')}`));
    const summary = autoMergeTickSummary(mergeResult({ skipped }));
    const checks = summary?.skippedChecks ?? [];
    expect(checks).toHaveLength(25); // 24 named + the 'other' bucket
    expect(checks[24]).toEqual({ check: 'other', count: 6 });
    // Every recorded skip is still counted — the total stays honest.
    expect(checks.reduce((sum, c) => sum + c.count, 0)).toBe(30);
  });

  it('tolerates malformed skipped entries and non-array shapes', () => {
    const summary = autoMergeTickSummary(mergeResult({
      skipped: [
        null,
        'garbage',
        { check: '', reason: 'x' },
        { check: '   ', reason: 'x' },
        { reason: 'no check name' },
        { check: 'blast-radius' }, // no reason: count still tallies
        { check: 'blast-radius', reason: 42 }, // non-string reason dropped
      ],
    }));
    expect(summary?.skippedChecks).toEqual([{ check: 'blast-radius', count: 2 }]);
    expect(autoMergeTickSummary(mergeResult({ skipped: 'corrupt' }))).toBeUndefined();
  });

  it('caps check names and reasons defensively', () => {
    const longCheck = `check-${'x'.repeat(200)}`;
    const summary = autoMergeTickSummary(mergeResult({
      skipped: [skip(longCheck, `reason-${'y'.repeat(500)}`)],
    }));
    expect(summary?.skippedChecks?.[0]?.check).toHaveLength(64);
    expect(summary?.skippedChecks?.[0]?.reason).toHaveLength(200);
  });
});

describe('remoteHandoffTickSummary', () => {
  it('returns undefined for null and for an all-zero clean pass', () => {
    expect(remoteHandoffTickSummary(null)).toBeUndefined();
    expect(remoteHandoffTickSummary(handoffResult())).toBeUndefined();
  });

  it('projects the five counters as before', () => {
    const summary = remoteHandoffTickSummary(handoffResult({ checked: 5, merged: 1, closed: 2, open: 1, unknown: 1 }));
    expect(summary).toEqual({ checked: 5, merged: 1, closed: 2, open: 1, unknown: 1 });
  });

  it('keeps proven recoveries even when every counter is zero', () => {
    const summary = remoteHandoffTickSummary(handoffResult({ recovered: 2 }));
    expect(summary).toEqual({ checked: 0, merged: 0, closed: 0, open: 0, unknown: 0, recovered: 2 });
    expect(remoteHandoffTickSummary(handoffResult({ recovered: 0 }))).toBeUndefined();
    expect(remoteHandoffTickSummary(handoffResult({ recovered: -3 }))).toBeUndefined();
  });

  it('records a degraded inbox read — the only evidence a refused reconcile leaves', () => {
    // reconcileRemoteHandoffs returns early on a degraded read with every
    // counter at 0; before this field the tick was indistinguishable from
    // an empty queue.
    const summary = remoteHandoffTickSummary(handoffResult({
      sourceQuality: {
        sourceState: 'degraded',
        sourcePresent: true,
        complete: false,
        stopReasons: ['io-error', 'invalid-file'],
        filesDiscovered: 9,
        filesRead: 4,
        bytesRead: 100,
        invalidFiles: 1,
        unreadableFiles: 0,
      },
    }));
    expect(summary).toEqual({
      checked: 0,
      merged: 0,
      closed: 0,
      open: 0,
      unknown: 0,
      sourceQuality: { sourceState: 'degraded', complete: false, stopReasons: ['io-error', 'invalid-file'] },
    });
  });

  it('drops healthy or missing quality verdicts — a clean read is not evidence', () => {
    for (const sourceState of ['healthy', 'missing'] as const) {
      expect(remoteHandoffTickSummary(handoffResult({
        sourceQuality: { sourceState, sourcePresent: true, complete: true, stopReasons: [], filesDiscovered: 0, filesRead: 0, bytesRead: 0, invalidFiles: 0, unreadableFiles: 0 },
      }))).toBeUndefined();
    }
    // An incomplete read is degraded evidence even under a non-degraded label.
    expect(remoteHandoffTickSummary(handoffResult({
      sourceQuality: { sourceState: 'healthy', sourcePresent: true, complete: false, stopReasons: ['file-limit'], filesDiscovered: 0, filesRead: 0, bytesRead: 0, invalidFiles: 0, unreadableFiles: 0 },
    }))).toMatchObject({ sourceQuality: { sourceState: 'healthy', complete: false, stopReasons: ['file-limit'] } });
  });

  it('bounds and dedupes stop reasons, and tolerates malformed quality shapes', () => {
    const summary = remoteHandoffTickSummary(handoffResult({
      sourceQuality: {
        sourceState: 'degraded',
        complete: false,
        stopReasons: ['io-error', 'io-error', '', 42, `x${'y'.repeat(100)}`],
      },
    }));
    const reasons = summary?.sourceQuality?.stopReasons ?? [];
    expect(reasons[0]).toBe('io-error');
    expect(reasons).toHaveLength(2);
    expect(reasons[1]).toHaveLength(32);
    // Off-contract shapes project nothing rather than guessing.
    expect(remoteHandoffTickSummary(handoffResult({
      sourceQuality: { sourceState: 'bogus', complete: false, stopReasons: [] },
    }))).toBeUndefined();
    expect(remoteHandoffTickSummary(handoffResult({
      sourceQuality: { sourceState: 'degraded', complete: 'yes', stopReasons: [] },
    }))).toBeUndefined();
    expect(remoteHandoffTickSummary(handoffResult({ sourceQuality: 'corrupt' }))).toBeUndefined();
  });
});
