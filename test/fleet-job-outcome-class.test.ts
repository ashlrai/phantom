import { describe, expect, it } from 'vitest';
import { foldJobsLedger } from '../src/core/fleet/eval-report.js';
import { classifyJobOutcomes, summarizeJobOutcomes } from '../src/core/fleet/job-outcome-class.js';

const run = (rows: object[]) => {
  const fold = foldJobsLedger(rows.map(r => JSON.stringify(r)).join('\n'), 0, Date.parse('2030-01-01T00:00:00Z'));
  return classifyJobOutcomes(fold);
};
const T = (m: number) => `2026-12-01T00:${String(m).padStart(2, '0')}:00Z`;
const PR = 'https://github.com/o/r/pull/1';

describe('classifyJobOutcomes', () => {
  it('separates failed, empty, merged, closed and pending', () => {
    const c = run([
      { event: 'claim', job: 'F', ts: T(0) }, { event: 'finish', job: 'F', exit_code: 2, ts: T(1) },
      { event: 'claim', job: 'E', ts: T(0) }, { event: 'finish', job: 'E', exit_code: 0, empty: true, ts: T(1) },
      { event: 'claim', job: 'M', ts: T(0) }, { event: 'finish', job: 'M', exit_code: 0, ts: T(1) },
      { event: 'publish', job: 'M', url: PR, ts: T(2) }, { event: 'outcome', job: 'M', url: PR, state: 'MERGED', ts: T(3) },
      { event: 'claim', job: 'C', ts: T(0) }, { event: 'outcome', job: 'C', state: 'CLOSED', ts: T(3) },
      { event: 'claim', job: 'P', ts: T(0) },
    ]);
    expect(Object.fromEntries(c)).toEqual({ F: 'failed', E: 'empty', M: 'merged', C: 'closed', P: 'pending' });
  });

  it('does not read a finish with no exit code or empty flag as success', () => {
    const c = run([{ event: 'claim', job: 'X', ts: T(0) }, { event: 'finish', job: 'X', ts: T(1) }]);
    expect(c.get('X')).toBe('unknown');
  });

  it('uses an undated finish rather than dropping it to pending', () => {
    const c = run([{ event: 'claim', job: 'U', ts: T(0) }, { event: 'finish', job: 'U', exit_code: 1 }]);
    expect(c.get('U')).toBe('failed');
  });

  it('lets a delayed merge outrank an earlier failed finish, in any row order', () => {
    const rows = [
      { event: 'finish', job: 'D', exit_code: 1, ts: T(1) },
      { event: 'outcome', job: 'D', url: PR, state: 'MERGED', ts: T(9) },
    ];
    expect(run(rows).get('D')).toBe('merged');
    expect(run([...rows].reverse()).get('D')).toBe('merged');
  });

  it('keeps a published job pending until its outcome arrives, and lets the newest finish win', () => {
    expect(run([{ event: 'finish', job: 'Q', exit_code: 0, ts: T(1) }, { event: 'publish', job: 'Q', url: PR, ts: T(2) }]).get('Q')).toBe('pending');
    expect(run([{ event: 'finish', job: 'R', exit_code: 1, ts: T(1) }, { event: 'finish', job: 'R', exit_code: 0, empty: true, ts: T(5) }]).get('R')).toBe('empty');
  });
});

describe('summarizeJobOutcomes', () => {
  it('reports null rates, not zero, when nothing has settled', () => {
    const s = summarizeJobOutcomes(run([{ event: 'claim', job: 'P', ts: T(0) }, { event: 'finish', job: 'X', ts: T(1) }]));
    expect(s.settled).toBe(0);
    expect(s.mergeRate).toBeNull();
    expect(s.wasteRate).toBeNull();
    expect(s.counts).toMatchObject({ pending: 1, unknown: 1 });
  });
  it('computes rates over settled jobs only', () => {
    const s = summarizeJobOutcomes(new Map([['a', 'merged'], ['b', 'failed'], ['c', 'pending'], ['d', 'unknown']]));
    expect(s.mergeRate).toBe(0.5);
    expect(s.wasteRate).toBe(0.5);
  });
});
