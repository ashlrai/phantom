import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCiRerunPass,
  appendCiRerunPassError,
  ciRerunPassJournalPath,
  CI_RERUN_PASS_JOURNAL_RELATIVE,
  type CiRerunPassRepoStatus,
  type CiRerunPassStatus,
} from '../src/core/improve/ci-rerun-pass-journal.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-ci-rerun-journal-'));
  journalPath = join(dir, 'metrics', 'improve-ci-rerun.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function repoStatus(over: Partial<CiRerunPassRepoStatus> = {}): CiRerunPassRepoStatus {
  return {
    groups: 4,
    attempted: 3,
    ok: 2,
    failed: 1,
    skippedDuplicate: 1,
    skippedCap: 0,
    queued: 1,
    flakeFixesQueued: 0,
    recurringFlakes: 2,
    verdictsPending: 3,
    verdictsResolved: 1,
    queueBlocked: null,
    errors: [],
    ...over,
  };
}

function pass(over: Partial<CiRerunPassStatus> = {}): CiRerunPassStatus {
  return {
    lastRunAt: '2026-12-01T09:59:00.000Z',
    status: 'ok',
    repos: {
      'org/repo': repoStatus(),
      'org/other': repoStatus({ attempted: 0, ok: 0, failed: 0, groups: 0, recurringFlakes: 0, verdictsPending: 0, verdictsResolved: 0, queued: 0 }),
    },
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendCiRerunPass', () => {
  it('journals a healthy pass as an ok heartbeat row with aggregate tallies', async () => {
    appendCiRerunPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('repos=2');
    expect(row!['detail']).toContain('attempted=3');
    expect(row!['detail']).toContain('rerunOk=2');
    expect(row!['detail']).toContain('rerunFailed=1');
    expect(row!['detail']).toContain('recurringFlakes=2');
    expect(row!['detail']).toContain('verdictPending=3');
    expect(row!['detail']).not.toContain('failRepos=');
    expect(row!['detail']).not.toContain('passErrRepos=');
  });

  it('keeps transient call failures, duplicate skips and verdict counts detail-only', async () => {
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ failed: 4, skippedDuplicate: 7, verdictsPending: 9, verdictsResolved: 4 }) },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('rerunFailed=4');
    expect(row!['detail']).toContain('skipDup=7');
    expect(row!['detail']).toContain('verdictPending=9');
    expect(row!['detail']).toContain('verdictResolved=4');
  });

  it('signals repo-pass-error with the failing repo names, error excerpt and tallies', async () => {
    appendCiRerunPass(pass({
      repos: {
        'org/repo': repoStatus({ passError: 'analysis unavailable', attempted: 0, ok: 0, failed: 0, groups: 0 }),
        'org/other': repoStatus(),
      },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['repo-pass-error'] });
    expect(row!['detail']).toContain('passErrRepos=1');
    expect(row!['detail']).toContain('err=analysis unavailable');
    expect(row!['detail']).toContain('failRepos=org/repo');
    expect(row!['detail']).toContain('attempted=3');
  });

  it('bounds the failing-repo list inside the detail line', async () => {
    const repos: Record<string, CiRerunPassRepoStatus> = {};
    for (let i = 0; i < 6; i++) repos[`org/repo-${i}`] = repoStatus({ passError: 'boom' });
    appendCiRerunPass(pass({ repos }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ signals: ['repo-pass-error'] });
    const detail = row!['detail'] as string;
    expect(detail).toContain('passErrRepos=6');
    expect(detail).toContain('failRepos=org/repo-0,org/repo-1,org/repo-2');
    expect(detail).not.toContain('org/repo-3');
    expect(detail.length).toBeLessThanOrEqual(400);
  });

  it('signals repo-errors when any repo reports analyzer partial-input markers', async () => {
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ errors: ['check runs truncated', 'conflicting heads for workflow run 42'] }) },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['repo-errors'] });
    expect(row!['detail']).toContain('repoErrs=2');
  });

  it('signals queue-blocked only on the kill-on-or-unknown token', async () => {
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ queueBlocked: 'kill-on-or-unknown' }) },
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['queue-blocked'] });
    expect(row!['detail']).toContain('blocked=kill-on-or-unknown');

    // A deliberate autonomy disarm alone is a designed absence — detail only.
    await rm(journalPath, { force: true });
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ queueBlocked: 'autonomy-off' }) },
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('blocked=autonomy-off');

    // A comma-joined pair still signals on the kill token.
    await rm(journalPath, { force: true });
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ queueBlocked: 'autonomy-off,kill-on-or-unknown' }) },
    }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['queue-blocked']);
  });

  it('signals cap-saturated when a repo skipped eligible runs against the hourly budget', async () => {
    appendCiRerunPass(pass({
      repos: { 'org/repo': repoStatus({ skippedCap: 4 }) },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['cap-saturated'] });
    expect(row!['detail']).toContain('skipCap=4');
  });

  it('signals no-repos when the status carries an empty repo map', async () => {
    appendCiRerunPass({ lastRunAt: '2026-12-01T09:59:00.000Z', status: 'ok', repos: {} }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['no-repos'] });
  });

  it('signals pass-aborted on an aborted status as a defensive row', async () => {
    appendCiRerunPass({ status: 'aborted', repos: { 'org/repo': repoStatus() } }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['pass-aborted'] });
  });

  it('combines signals in a fixed order on a multiply-adverse pass', async () => {
    appendCiRerunPass({
      status: 'ok',
      repos: {
        'org/repo': repoStatus({
          passError: 'analysis unavailable',
          errors: ['partial read'],
          queueBlocked: 'kill-on-or-unknown',
          skippedCap: 2,
        }),
      },
    }, { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['repo-pass-error', 'repo-errors', 'queue-blocked', 'cap-saturated']);
  });

  it('scrubs secret-shaped text out of the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendCiRerunPass(pass({
      repos: { [`org/${token}`]: repoStatus({ passError: 'analysis unavailable' }) },
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(String(row!['detail'])).toContain('[REDACTED]');
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });

  it('tolerates a foreign status shape without throwing', async () => {
    appendCiRerunPass({ status: 'ok' }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['no-repos'] });
  });
});

describe('appendCiRerunPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendCiRerunPassError('status write blew up: ENOSPC', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('status write blew up');
    expect(row!['detail']).not.toContain('repos=');
  });
});

describe('ciRerunPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(ciRerunPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', CI_RERUN_PASS_JOURNAL_RELATIVE));
  });
});
