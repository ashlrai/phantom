import { describe, expect, it } from 'vitest';
import { projectHarnessOutcomes, readHarnessOutcomes } from '../src/core/learn/harness-outcomes.js';
import type { FleetJournalRecord } from '../src/core/fleet/fleet-runtime-journal.js';

const NOW = new Date('2026-11-27T12:00:00Z');
const at = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

function dispatch(over: Record<string, unknown>): FleetJournalRecord {
  return {
    v: 1, type: 'dispatch', at: at(10), itemId: 'i', taskId: null, runId: null, repo: 'a/b', title: 't', source: 's',
    backend: 'claude', model: null, lane: null, seatId: null, dispatched: true, skipReason: null,
    proposalId: null, spentUsd: 0, seatDecision: null, hold: null, ...over,
  } as FleetJournalRecord;
}
// Real journal shape: a merge landing carries its proposalId; a revert carries
// none and names the merge landing it undoes through revertsLandingId (the
// merge's own landingId, `l-<proposal>-merge` here).
const landing = (proposalId: string, h: number, kind: 'merge' | 'revert' = 'merge'): FleetJournalRecord => {
  const landingId = `l-${proposalId}-${kind}`;
  return kind === 'revert'
    ? { v: 1, type: 'landing', at: at(h), landingId, kind, repo: 'a/b', prNumber: 2, proposalId: null, revertsLandingId: `l-${proposalId}-merge` }
    : { v: 1, type: 'landing', at: at(h), landingId, kind, repo: 'a/b', prNumber: 1, proposalId };
};

describe('projectHarnessOutcomes', () => {
  const rows: FleetJournalRecord[] = [
    dispatch({ proposalId: 'p1', harnessVersionId: 'h-1', spentUsd: 2, at: at(10) }),
    dispatch({ proposalId: 'p2', harnessVersionId: 'h-1', spentUsd: 4, at: at(8) }),
    dispatch({ proposalId: 'p3', harnessVersionId: 'h-1', spentUsd: 0, at: at(6) }),
    dispatch({ proposalId: 'p4', harnessVersionId: null, spentUsd: 0 }),
    dispatch({ proposalId: 'p5' }), // pre-harness row: excluded
    dispatch({ proposalId: 'p6', harnessVersionId: 'h-1', dispatched: false }), // skipped: excluded
    dispatch({ proposalId: 'p7', harnessVersionId: 'h-1', at: at(24 * 31) }), // outside the window
    landing('p1', 9), // 1 h after dispatch
    landing('p2', 5), // 3 h
    landing('p2', 4, 'revert'), // un-merged
    landing('p4', 1),
  ];

  it('groups per version with medians', () => {
    const out = projectHarnessOutcomes(rows, NOW);
    expect(out.windowDays).toBe(30);
    expect(out.rows).toEqual([
      { versionId: null, dispatches: 1, merges: 1, mergeRate: 1, medianCostUsd: null, medianWallMs: 9 * 3_600_000 },
      { versionId: 'h-1', dispatches: 3, merges: 1, mergeRate: 1 / 3, medianCostUsd: 3, medianWallMs: 3_600_000 },
    ]);
  });

  it('keeps unknowns null, never 0', () => {
    const out = projectHarnessOutcomes([dispatch({ proposalId: 'x', harnessVersionId: 'h-9' })], NOW);
    expect(out.rows).toEqual([{ versionId: 'h-9', dispatches: 1, merges: 0, mergeRate: 0, medianCostUsd: null, medianWallMs: null }]);
    expect(projectHarnessOutcomes([], NOW).rows).toEqual([]);
  });

  it('uses the as-of end of the report window', () => {
    const out = projectHarnessOutcomes([
      dispatch({ proposalId: 'future-merge', harnessVersionId: 'h-now', at: at(10) }),
      landing('future-merge', -1),
      dispatch({ proposalId: 'future-revert', harnessVersionId: 'h-now', at: at(10) }),
      landing('future-revert', 9),
      landing('future-revert', -1, 'revert'),
      dispatch({ proposalId: 'future-dispatch', harnessVersionId: 'h-future', at: at(-1) }),
      landing('future-dispatch', -0.5),
    ], NOW);
    expect(out.rows).toEqual([
      { versionId: 'h-now', dispatches: 2, merges: 1, mergeRate: 1 / 2, medianCostUsd: null, medianWallMs: 3_600_000 },
    ]);
  });

  it('credits a merge to the latest dispatch before it, not a later redispatch', () => {
    const out = projectHarnessOutcomes([
      dispatch({ proposalId: 'merged-before-redispatch', harnessVersionId: 'h-old', at: at(10) }),
      landing('merged-before-redispatch', 9),
      dispatch({ proposalId: 'merged-before-redispatch', harnessVersionId: 'h-new', at: at(8) }),
      dispatch({ proposalId: 'merged-after-redispatch', harnessVersionId: 'h-old', at: at(10) }),
      dispatch({ proposalId: 'merged-after-redispatch', harnessVersionId: 'h-new', at: at(8) }),
      landing('merged-after-redispatch', 7),
    ], NOW);
    expect(out.rows).toEqual([
      { versionId: 'h-old', dispatches: 2, merges: 1, mergeRate: 1 / 2, medianCostUsd: null, medianWallMs: 3_600_000 },
      { versionId: 'h-new', dispatches: 2, merges: 1, mergeRate: 1 / 2, medianCostUsd: null, medianWallMs: 3_600_000 },
    ]);
  });

  it('clears a merge credit through the revert row’s revertsLandingId link', () => {
    // The real journal shape: the revert carries proposalId null and names the
    // merge landing it undoes; the merge's own landingId resolves back to p1.
    const merge: FleetJournalRecord = { v: 1, type: 'landing', at: at(9), landingId: 'land-merge-1', kind: 'merge', repo: 'a/b', prNumber: 10, proposalId: 'p1' };
    const revert: FleetJournalRecord = { v: 1, type: 'landing', at: at(4), landingId: 'land-revert-1', kind: 'revert', repo: 'a/b', prNumber: 11, proposalId: null, revertsLandingId: 'land-merge-1' };
    const out = projectHarnessOutcomes([
      dispatch({ proposalId: 'p1', harnessVersionId: 'h-1', at: at(10) }),
      merge, revert,
    ], NOW);
    expect(out.rows).toEqual([
      { versionId: 'h-1', dispatches: 1, merges: 0, mergeRate: 0, medianCostUsd: null, medianWallMs: null },
    ]);
  });

  it('leaves the merge credited when the revert names a landing it cannot resolve', () => {
    // A revert whose revertsLandingId matches no merge landing in the journal
    // proves nothing about which proposal it undid — the merge stands.
    const revert: FleetJournalRecord = { v: 1, type: 'landing', at: at(4), landingId: 'land-revert-x', kind: 'revert', repo: 'a/b', prNumber: 11, proposalId: null, revertsLandingId: 'land-merge-missing' };
    const out = projectHarnessOutcomes([
      dispatch({ proposalId: 'p1', harnessVersionId: 'h-1', at: at(10) }),
      landing('p1', 9), revert,
    ], NOW);
    expect(out.rows).toEqual([
      { versionId: 'h-1', dispatches: 1, merges: 1, mergeRate: 1, medianCostUsd: null, medianWallMs: 3_600_000 },
    ]);
  });

  it('excludes recent dispatches and their credits from the advisory cohort only', async () => {
    const h = 3_600_000;
    const history = [
      dispatch({ proposalId: 'mature', harnessVersionId: 'h-1', at: at(72), spentUsd: 2 }),
      landing('mature', 70),
      dispatch({ proposalId: 'pending', harnessVersionId: 'h-1', at: at(1), spentUsd: 10 }),
      dispatch({ proposalId: 'recent', harnessVersionId: null, at: at(71), spentUsd: 20 }),
      landing('recent', 70),
    ];
    const out = await readHarnessOutcomes(NOW, async () => history, 72 * h);
    expect(out.rows).toEqual([
      { versionId: 'h-1', dispatches: 1, merges: 1, mergeRate: 1, medianCostUsd: 2, medianWallMs: 2 * h },
    ]);
    expect(projectHarnessOutcomes(history, NOW).rows.map(row => row.dispatches)).toEqual([1, 2]);
  });

  it('reads through the journal reader and survives it failing', async () => {
    const seen: number[] = [];
    const ok = await readHarnessOutcomes(NOW, async (since) => { seen.push(since); return rows; });
    expect(seen[0]).toBe(NOW.getTime() - 30 * 86_400_000);
    expect(ok.rows).toHaveLength(2);
    expect((await readHarnessOutcomes(NOW, async () => { throw new Error('x'); })).rows).toEqual([]);
  });
});
