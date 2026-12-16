import { describe, expect, it } from 'vitest';
import { outcomeTellPrefill } from './outcome-tell.js';
import type { OutcomeView } from './outcomes-types.js';

type Task = OutcomeView['tasks'][number];
const task = (n: number, state: Task['state'], runId: string | null = null): Task =>
  ({ id: `t${n}`, key: `k${n}`, title: `Fake task ${n}`, repo: '/fake/secret-repo', state, runId, controllerRunId: null, proposalId: null, mergeIdentity: null });
const outcome = (tasks: Task[], desired = 'Ship the fake banner'): OutcomeView => ({
  id: 'o1', revision: 1, scopeRevision: 1, status: 'failed', tasks,
  scope: { desiredOutcome: desired, targetRepos: ['/fake/secret-repo'], acceptance: ['ACCEPT-FAKE-TEXT'] },
});

describe('outcomeTellPrefill', () => {
  it('lists the headline, failed titles and run ids', () => {
    const text = outcomeTellPrefill(outcome([task(1, 'failed', 'RQ-FAKE-1'), task(2, 'aborted'), task(3, 'complete')]));
    expect(text).toBe('Re outcome "Ship the fake banner": 2 of 3 tasks failed (Fake task 1, run RQ-FAKE-1; Fake task 2). ');
  });
  it('lists only three failed tasks', () => {
    const text = outcomeTellPrefill(outcome([1, 2, 3, 4, 5].map(n => task(n, 'failed'))));
    expect(text).toContain('Fake task 3');
    expect(text).not.toContain('Fake task 4');
  });
  it('handles a manager failure with no failed tasks', () => {
    const row = outcome([task(1, 'pending')]);
    row.manager = { sourceState: 'healthy', latest: { state: 'failed' } } as never;
    expect(outcomeTellPrefill(row)).toBe('Re outcome "Ship the fake banner": Manager stage failed. ');
  });
  it('collapses and cuts the desired outcome', () => {
    const text = outcomeTellPrefill(outcome([], `line one\n\n  line   two ${'x'.repeat(200)}`));
    expect(text.startsWith('Re outcome "line one line two xxx')).toBe(true);
    expect(text.indexOf('": ')).toBe('Re outcome "'.length + 100);
  });
  it('leaks no repo path or acceptance text', () => {
    const text = outcomeTellPrefill(outcome([task(1, 'failed', 'RQ-FAKE-1')]));
    expect(text).not.toMatch(/secret-repo|\/fake|ACCEPT-FAKE/);
    expect(text.endsWith('. ')).toBe(true);
  });
});
