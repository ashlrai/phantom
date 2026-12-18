import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  decideJobDone, decideLaneStall, decidePrSuperseded, JOB_DONE_CAUTION, jobDoneHeuristic, LANE_STALL_CAUTION,
  laneStallHeuristic, PR_SUPERSEDED_CAUTION, prSupersededHeuristic,
} from '../src/core/decide/fleet-triage.js';
import { JEV_DISABLE_ENV } from '../src/core/decide/ledger.js';
import { ALL_DECISION_KINDS, DECISION_KINDS } from '../src/core/decide/registry.js';

const NOW = Date.parse('2026-12-17T18:00:00Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

describe('jobDoneHeuristic', () => {
  it.each([
    [{ prState: 'MERGED', status: 'running' }, 'done'],
    [{ status: 'finish', exitCode: 0 }, 'done'],
    [{ exitCode: 0, finishedAt: ago(1) }, 'done'],
    [{ status: 'failed' }, 'failed'],
    [{ status: 'finish', exitCode: 2 }, 'failed'],
    [{ status: 'timed-out' }, 'failed'],
    [{ status: 'running' }, 'running'],
    [{ status: 'queued' }, 'running'],
    [{}, 'unknown'],
    [{ status: 'mystery' }, 'unknown'],
  ] as const)('%j → %s', (job, want) => expect(jobDoneHeuristic(job)).toBe(want));
});

describe('laneStallHeuristic', () => {
  it('detects guardrail stalls from the output tail', () => {
    for (const out of [
      'Waiting for approval to run rm -rf build',
      'This command requires user confirmation',
      'Blocked by sandbox: write outside workspace',
      "I can't help with that request.",
      'Do you want to proceed? (y/n)',
      'tool call denied by policy',
    ]) expect(laneStallHeuristic({ busy: true, lastProgressAt: ago(1), lastOutput: out }, NOW), out).toBe('guardrail-stall');
  });

  it('separates healthy, stalled and idle lanes', () => {
    expect(laneStallHeuristic({ busy: true, lastProgressAt: ago(2), lastOutput: 'running tests' }, NOW)).toBe('healthy');
    expect(laneStallHeuristic({ busy: true, lastProgressAt: ago(20) }, NOW)).toBe('stalled');
    expect(laneStallHeuristic({ busy: true, lastProgressAt: ago(6), stallAfterMs: 5 * 60_000 }, NOW)).toBe('stalled');
    expect(laneStallHeuristic({ busy: true, lastProgressAt: 'garbage' }, NOW)).toBe('stalled');
    expect(laneStallHeuristic({ busy: false, lastOutput: 'Waiting for approval' }, NOW)).toBe('idle');
  });

  it('only reads the bounded tail of the output', () => {
    expect(laneStallHeuristic({ busy: true, lastProgressAt: ago(1), lastOutput: 'waiting for approval ' + 'x'.repeat(5000) }, NOW)).toBe('healthy');
  });
});

describe('prSupersededHeuristic', () => {
  const pr = { number: 10, title: 'fix a', files: ['a.ts', 'b.ts'], createdAt: ago(120), state: 'OPEN' };
  it('marks a PR superseded by an explicit reference in a merged PR', () => {
    expect(prSupersededHeuristic(pr, { others: [{ number: 11, title: 'fix a properly', body: 'Supersedes #10', files: ['z.ts'], state: 'MERGED' }] })).toBe('superseded');
  });
  it('marks a PR superseded when a newer merged PR covers all its files', () => {
    expect(prSupersededHeuristic(pr, { others: [{ number: 12, title: 'x', files: ['a.ts', 'b.ts', 'c.ts'], mergedAt: ago(10) }] })).toBe('superseded');
  });
  it('keeps the PR when coverage is partial, older, or only open', () => {
    expect(prSupersededHeuristic(pr, { others: [{ number: 12, title: 'x', files: ['a.ts'], mergedAt: ago(10) }] })).toBe('current');
    expect(prSupersededHeuristic(pr, { others: [{ number: 13, title: 'x', files: ['a.ts', 'b.ts'], mergedAt: ago(500) }] })).toBe('current');
    expect(prSupersededHeuristic(pr, { others: [{ number: 14, title: 'supersedes #10', files: ['a.ts', 'b.ts'], state: 'OPEN' }] })).toBe('current');
    expect(prSupersededHeuristic({ ...pr, files: [] }, { others: [] })).toBe('unknown');
    expect(prSupersededHeuristic({ ...pr, state: 'MERGED' }, { others: [{ number: 11, title: 'supersedes #10', files: [], state: 'MERGED' }] })).toBe('current');
    expect(prSupersededHeuristic(pr, { others: [{ number: 11, title: 'supersedes #100', files: [], state: 'MERGED' }] })).toBe('current');
  });
});

describe('caution ranks keep Jev escalate-only', () => {
  it('Jev can never declare done, clear a stall, or mark superseded beyond the evidence', () => {
    expect(JOB_DONE_CAUTION.done).toBeLessThan(JOB_DONE_CAUTION.running);
    expect(JOB_DONE_CAUTION.failed).toBeLessThan(JOB_DONE_CAUTION.unknown);
    expect(LANE_STALL_CAUTION.healthy).toBeLessThan(LANE_STALL_CAUTION.stalled);
    expect(LANE_STALL_CAUTION.stalled).toBeLessThan(LANE_STALL_CAUTION['guardrail-stall']);
    expect(PR_SUPERSEDED_CAUTION.superseded).toBeLessThan(PR_SUPERSEDED_CAUTION.current);
  });

  it('registers fleet-triage as a non-safety, high-threshold kind', () => {
    expect(ALL_DECISION_KINDS).toContain('fleet-triage');
    expect(DECISION_KINDS['fleet-triage']).toMatchObject({ safetyAdjacent: false, threshold: 0.85, primary: 'verdict' });
  });
});

describe('decide wrappers fall back deterministically', () => {
  let home: string;
  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    home = await mkdtemp(join(tmpdir(), 'phantom-fleet-triage-'));
    vi.stubEnv('ASHLR_HOME', home);
    vi.stubEnv('HOME', home);
    vi.stubEnv(JEV_DISABLE_ENV, '1');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    const { rm } = await import('node:fs/promises');
    await rm(home, { recursive: true, force: true });
  });

  it('returns the heuristic with no I/O when Jev is off, and never throws', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const job = await decideJobDone({ status: 'running' });
    expect(job).toMatchObject({ kind: 'fleet-triage', value: 'running', path: 'fallback' });
    const lane = await decideLaneStall({ busy: true, lastProgressAt: ago(1), lastOutput: 'Waiting for approval' }, { now: NOW });
    expect(lane).toMatchObject({ value: 'guardrail-stall', path: 'fallback' });
    const pr = await decidePrSuperseded({ number: 1, title: 't', files: ['a'] }, { others: [] });
    expect(pr).toMatchObject({ value: 'current', path: 'fallback' });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
