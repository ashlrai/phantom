/**
 * The goal conductor picks exactly one live goal/milestone tuple before it
 * asks for, or spends, an activation permit. Every refusal carries a stable
 * reason code; a partial or degraded goal scan can never select a target.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Goal } from '../src/core/types.js';
import type { ListGoalsDetailedResult } from '../src/core/goals/store.js';
import {
  resolveGoalConductorTarget,
  type GoalConductorTargetDependencies,
} from '../src/core/goals/conductor-target.js';

const goal = (id: string, project: string | undefined): Goal =>
  ({ id, project, milestones: [{ id: `${id}-m1` }] }) as unknown as Goal;

function scan(goals: Goal[], over: Partial<ListGoalsDetailedResult> = {}): ListGoalsDetailedResult {
  return {
    goals, sourceState: 'healthy', sourcePresent: true, complete: true,
    scannedFiles: goals.length, unreadableFiles: 0, limitExceeded: false, ...over,
  };
}

function deps(over: Partial<GoalConductorTargetDependencies> = {}): GoalConductorTargetDependencies {
  return {
    listGoalsDetailed: () => scan([goal('g1', '/repos/app')]),
    listEnrolled: () => ['/repos/app'],
    nextActionableMilestone: (g) => g.milestones[0] ?? null,
    goalSnapshotDigest: (g) => `digest-of-${g.id}`,
    ...over,
  };
}

describe('resolveGoalConductorTarget', () => {
  it('resolves the exact goal, milestone, digest and project for an enrolled active goal', () => {
    const out = resolveGoalConductorTarget('g1', deps());
    expect(out.ok).toBe(true);
    expect(out.reason).toBe('goal-conductor-target-resolved');
    expect(out.target).toEqual({ goalId: 'g1', milestoneId: 'g1-m1', goalDigest: 'digest-of-g1', projectPath: '/repos/app' });
    expect(out.goal?.id).toBe('g1');
    expect(out.milestone?.id).toBe('g1-m1');
  });

  it('only ever asks for active goals, and picks the requested one among several', () => {
    const listGoalsDetailed = vi.fn(() => scan([goal('g1', '/repos/app'), goal('g2', '/repos/other')]));
    const out = resolveGoalConductorTarget('g2', deps({ listGoalsDetailed, listEnrolled: () => ['/repos/app', '/repos/other'] }));
    expect(listGoalsDetailed).toHaveBeenCalledWith({ status: 'active' });
    expect(out.target?.goalId).toBe('g2');
    expect(out.target?.projectPath).toBe('/repos/other');
  });

  it('requires an explicit goal id of sane length before reading anything', () => {
    const listGoalsDetailed = vi.fn(() => scan([]));
    for (const id of ['', 'g'.repeat(257)]) {
      expect(resolveGoalConductorTarget(id, deps({ listGoalsDetailed })))
        .toEqual({ ok: false, reason: 'goal-conductor-explicit-goal-required' });
    }
    expect(listGoalsDetailed).not.toHaveBeenCalled();
    expect(resolveGoalConductorTarget('g'.repeat(256), deps()).reason).toBe('goal-conductor-target-not-active');
  });

  it('refuses a degraded or incomplete goal directory even when the goal is in the partial scan', () => {
    const goals = [goal('g1', '/repos/app')];
    for (const over of [{ sourceState: 'degraded' as const }, { complete: false }]) {
      const out = resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: () => scan(goals, over) }));
      expect(out).toEqual({ ok: false, reason: 'goal-conductor-goal-source-degraded' });
    }
  });

  it('refuses a goal that is not active', () => {
    expect(resolveGoalConductorTarget('nope', deps()))
      .toEqual({ ok: false, reason: 'goal-conductor-target-not-active' });
  });

  it('refuses a goal with no project, and a project that is not enrolled', () => {
    expect(resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: () => scan([goal('g1', undefined)]) })).reason)
      .toBe('goal-conductor-target-project-missing');
    expect(resolveGoalConductorTarget('g1', deps({ listEnrolled: () => ['/repos/elsewhere'] })).reason)
      .toBe('goal-conductor-target-project-not-enrolled');
    expect(resolveGoalConductorTarget('g1', deps({ listEnrolled: () => [] })).reason)
      .toBe('goal-conductor-target-project-not-enrolled');
  });

  it('refuses when no milestone is actionable, and never computes a digest for a refused target', () => {
    const goalSnapshotDigest = vi.fn(() => 'unused');
    const out = resolveGoalConductorTarget('g1', deps({ nextActionableMilestone: () => null, goalSnapshotDigest }));
    expect(out).toEqual({ ok: false, reason: 'goal-conductor-target-has-no-actionable-milestone' });
    expect(goalSnapshotDigest).not.toHaveBeenCalled();
  });

  it('does not read enrollment or milestones until the earlier checks pass', () => {
    const listEnrolled = vi.fn(() => ['/repos/app']);
    const nextActionableMilestone = vi.fn(() => null);
    resolveGoalConductorTarget('missing', deps({ listEnrolled, nextActionableMilestone }));
    resolveGoalConductorTarget('g1', deps({ listGoalsDetailed: () => scan([goal('g1', undefined)]), listEnrolled, nextActionableMilestone }));
    expect(listEnrolled).not.toHaveBeenCalled();
    expect(nextActionableMilestone).not.toHaveBeenCalled();
  });
});
