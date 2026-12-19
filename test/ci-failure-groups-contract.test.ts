import { describe, expect, it } from 'vitest';
import { collectCiFailureGroups } from '../src/core/fleet/ci-failure-groups.js';
import type { CloudGh } from '../src/core/cloud/pr-actions.js';

const NOW = new Date('2026-12-18T12:00:00Z');

function run(id: number, extra: Record<string, unknown> = {}) {
  return {
    id, run_attempt: 1, path: '.github/workflows/ci.yml', event: 'pull_request', head_sha: `sha${id}`,
    status: 'completed', conclusion: 'failure', created_at: `2026-12-18T0${id % 9}:00:00Z`,
    updated_at: '2026-12-18T10:00:00Z', html_url: `https://example.test/run/${id}`, pull_requests: [{ number: 100 + id }],
    ...extra,
  };
}
function job(id: number, name: string, conclusion: string | null, status = 'completed') {
  return { id, name, status, conclusion, started_at: '2026-12-18T09:00:00Z', completed_at: '2026-12-18T09:30:00Z', html_url: `https://example.test/job/${id}` };
}
const page = (key: string, rows: unknown[], total = rows.length) => JSON.stringify({ total_count: total, [key]: rows });

/** Serves canned gh api responses by endpoint substring; anything else fails like a dead network. */
function fakeGh(routes: Array<[string, string | { ok: false }]>, seen: string[] = []): CloudGh {
  return async (args) => {
    const endpoint = args[1] ?? '';
    seen.push(endpoint);
    const hit = routes.find(([needle]) => endpoint.includes(needle));
    if (!hit) return { ok: false, stdout: '', stderr: 'no route' };
    return typeof hit[1] === 'string' ? { ok: true, stdout: hit[1], stderr: '' } : { ok: false, stdout: '', stderr: 'boom' };
  };
}

describe('collectCiFailureGroups contract', () => {
  it('groups failures by workflow/event/job/conclusion, skips green jobs, ranks failing groups by run count', async () => {
    const gh = fakeGh([
      ['actions/runs?', page('workflow_runs', [run(1), run(2)])],
      ['runs/1/attempts/1/jobs', page('jobs', [job(11, 'unit', 'failure'), job(12, 'lint', 'success'), job(13, 'e2e', 'cancelled')])],
      ['runs/2/attempts/1/jobs', page('jobs', [job(21, 'unit', 'failure'), job(22, 'lint', 'success')])],
    ]);
    const out = await collectCiFailureGroups('o/r', 24, NOW, gh);
    expect(out.coverage.complete).toBe(true);
    expect(out.groups.map((g) => [g.jobName, g.conclusion, g.latestRunCount])).toEqual([['unit', 'failure', 2], ['e2e', 'cancelled', 1]]);
    expect(out.groups[0]?.knownPullRequests).toEqual([101, 102]);
    expect(out.groups[0]?.distinctPullRequests).toBe(2);
    expect(out.coverage.from).toBe('2026-12-17T12:00:00.000Z');
  });

  it('reports an unfinished job as "incomplete" and PR counts as unknown when a run has no PR', async () => {
    const gh = fakeGh([
      ['actions/runs?', page('workflow_runs', [run(3, { pull_requests: [], conclusion: null, status: 'in_progress' })])],
      ['runs/3/attempts/1/jobs', page('jobs', [job(31, 'unit', null, 'in_progress')])],
    ]);
    const out = await collectCiFailureGroups('o/r', 1, NOW, gh);
    expect(out.groups).toHaveLength(1);
    expect(out.groups[0]).toMatchObject({ conclusion: 'incomplete', distinctPullRequests: null, knownPullRequests: [] });
  });

  it('separates the latest attempt from retried history and only reads the last three attempts', async () => {
    const seen: string[] = [];
    const gh = fakeGh([
      ['actions/runs?', page('workflow_runs', [run(4, { run_attempt: 5 })])],
      ['attempts/', page('jobs', [job(41, 'unit', 'failure')])],
    ], seen);
    const out = await collectCiFailureGroups('o/r', 24, NOW, gh);
    expect(seen.filter((e) => e.includes('/attempts/'))).toHaveLength(3);
    expect(seen.some((e) => e.includes('/attempts/1/'))).toBe(false);
    expect(out.groups[0]).toMatchObject({ latestRunCount: 1, historicalAttemptCount: 2 });
    expect(out.coverage.complete).toBe(false);
    expect(out.coverage.truncations).toContain('run 4: attempts 1-2 omitted');
  });

  it('never claims completeness after a failed or malformed response', async () => {
    const failed = await collectCiFailureGroups('o/r', 24, NOW, fakeGh([['actions/runs?', { ok: false }]]));
    expect(failed.coverage.complete).toBe(false);
    expect(failed.coverage.errors[0]).toContain('request failed');
    expect(failed.groups).toEqual([]);

    const badJson = await collectCiFailureGroups('o/r', 24, NOW, fakeGh([['actions/runs?', '{nope']]));
    expect(badJson.coverage.errors[0]).toContain('invalid JSON');

    const badShape = await collectCiFailureGroups('o/r', 24, NOW, fakeGh([['actions/runs?', JSON.stringify({ total_count: 1, workflow_runs: 'x' })]]));
    expect(badShape.coverage.errors[0]).toContain('invalid response');
  });

  it('drops malformed run rows with an error instead of crashing or inventing groups', async () => {
    const gh = fakeGh([['actions/runs?', page('workflow_runs', [run(5, { id: 'x' }), null, run(6, { run_attempt: 0 })])]]);
    const out = await collectCiFailureGroups('o/r', 24, NOW, gh);
    expect(out.runs).toEqual([]);
    expect(out.coverage.errors.filter((e) => e.includes('invalid run metadata'))).toHaveLength(3);
    expect(out.coverage.complete).toBe(false);
  });

  it('flags an incomplete page when the server reports more rows than it returned', async () => {
    const gh = fakeGh([['actions/runs?', page('workflow_runs', [], 5)]]);
    const out = await collectCiFailureGroups('o/r', 24, NOW, gh);
    expect(out.coverage.errors.some((e) => e.includes('incomplete page'))).toBe(true);
  });
});
