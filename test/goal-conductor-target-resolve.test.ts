/** Contract of resolveGoalConductorTarget: the exact live goal/milestone tuple a permit may name. */
import { describe, expect, it } from 'vitest';
import {
  resolveGoalConductorTarget, type GoalConductorTargetDependencies,
} from '../src/core/goals/conductor-target.js';

type Deps = GoalConductorTargetDependencies;
const goal = { id: 'g1', project: '/work/proj', milestones: [{ id: 'm1' }] } as unknown as ReturnType<Deps['listGoalsDetailed']>['goals'][number];
const source = (o: Partial<ReturnType<Deps['listGoalsDetailed']>> = {}): ReturnType<Deps['listGoalsDetailed']> => ({
  goals: [goal], sourceState: 'healthy', sourcePresent: true, complete: true, scannedFiles: 1, unreadableFiles: 0, limitExceeded: false, ...o,
});
function deps(o: Partial<Deps> = {}): Deps {
  return {
    listGoalsDetailed: () => source(),
    listEnrolled: () => ['/work/proj'],
    nextActionableMilestone: g => g.milestones[0] ?? null,
    goalSnapshotDigest: g => `digest:${g.id}`,
    ...o,
  };
}

describe('resolveGoalConductorTarget', () => {
  it('resolves the live tuple with the snapshot digest', () => {
    const r = resolveGoalConductorTarget('g1', deps());
    expect(r).toMatchObject({ ok: true, reason: 'goal-conductor-target-resolved' });
    expect(r.target).toEqual({ goalId: 'g1', milestoneId: 'm1', goalDigest: 'digest:g1', projectPath: '/work/proj' });
  });

  it('requires an explicit goal id of sane length without reading the goal directory', () => {
    let reads = 0;
    const d = deps({ listGoalsDetailed: () => { reads++; return source(); } });
    for (const id of ['', 'x'.repeat(257)]) {
      expect(resolveGoalConductorTarget(id, d)).toEqual({ ok: false, reason: 'goal-conductor-explicit-goal-required' });
    }
    expect(reads).toBe(0);
    expect(resolveGoalConductorTarget('x'.repeat(256), d).reason).toBe('goal-conductor-target-not-active');
  });

  it('refuses a degraded or partial goal scan, even if it happens to contain the goal', () => {
    for (const o of [{ sourceState: 'degraded' as const }, { complete: false }]) {
      const r = resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: () => source(o) }));
      expect(r).toEqual({ ok: false, reason: 'goal-conductor-goal-source-degraded' });
    }
  });

  it('walks the refusal ladder in order: not active, no project, not enrolled, no milestone', () => {
    expect(resolveGoalConductorTarget('nope', deps()).reason).toBe('goal-conductor-target-not-active');
    const noProject = { ...goal, project: '' } as typeof goal;
    expect(resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: () => source({ goals: [noProject] }) })).reason)
      .toBe('goal-conductor-target-project-missing');
    expect(resolveGoalConductorTarget('g1', deps({ listEnrolled: () => ['/elsewhere'] })).reason)
      .toBe('goal-conductor-target-project-not-enrolled');
    const r = resolveGoalConductorTarget('g1', deps({ nextActionableMilestone: () => null }));
    expect(r).toEqual({ ok: false, reason: 'goal-conductor-target-has-no-actionable-milestone' });
    expect(r.target).toBeUndefined();
  });

  it('asks only for active goals', () => {
    let filter: unknown;
    resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: f => { filter = f; return source(); } }));
    expect(filter).toEqual({ status: 'active' });
  });
});
