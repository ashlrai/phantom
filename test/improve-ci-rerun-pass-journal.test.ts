import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCiRerunPass,
  appendCiRerunPassError,
  ciRerunPassJournalPath,
  CI_RERUN_PASS_JOURNAL_RELATIVE,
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

type RepoRecord = CiRerunPassStatus['repos'][string];

function repo(over: Partial<RepoRecord> = {}): RepoRecord {
  return {
    groups: 4,
    attempted: 2,
    ok: 1,
    failed: 1,
    skippedDuplicate: 3,
    skippedCap: 0,
    queued: 1,
    flakeFixesQueued: 2,
    recurringFlakes: 1,
    verdictsPending: 5,
    verdictsResolved: 7,
    queueBlocked: null,
    errors: [],
    ...over,
  };
}

function status(over: Partial<CiRerunPassStatus> = {}, repos: CiRerunPassStatus['repos'] = {
  'ashlrai/phantom': repo(),
  'ashlrai/lexicon': repo({
    groups: 1, attempted: 0, ok: 0, failed: 0,
    skippedDuplicate: 0, skippedCap: 0, queued: 0, flakeFixesQueued: 0,
    recurringFlakes: 0, verdictsPending: 0, verdictsResolved: 0,
  }),
}): CiRerunPassStatus {
  return {
    lastRunAt: '2026-12-01T10:00:00.000Z',
    status: 'ok',
    repos,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendCiRerunPass', () => {
  it('journals a healthy pass as an ok heartbeat row with summed tallies', async () => {
    appendCiRerunPass(status(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('status=ok');
    expect(row!['detail']).toContain('repos=2');
    expect(row!['detail']).toContain('groups=5');
    expect(row!['detail']).toContain('attempted=2');
    expect(row!['detail']).toContain('ok=1');
    expect(row!['detail']).toContain('failed=1');
    expect(row!['detail']).toContain('dup=3');
    expect(row!['detail']).toContain('queued=1');
    expect(row!['detail']).toContain('flakeFixes=2');
    expect(row!['detail']).toContain('recurringFlakes=1');
    expect(row!['detail']).toContain('pending=5');
    expect(row!['detail']).toContain('resolved=7');
  });

  it('keeps designed absences signal-free: queueBlocked and dedup/cap tallies ride detail only', async () => {
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({ queueBlocked: 'autonomy-off,kill-on-or-unknown', skippedDuplicate: 9, skippedCap: 4 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('dup=9');
    expect(row!['detail']).toContain('cap=4');
    expect(row!['detail']).toContain('blocked=1');
  });

  it('journals an aborted status verbatim in detail with no signal', async () => {
    appendCiRerunPass(status({ status: 'aborted' }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('status=aborted');
  });

  it('signals repo-pass-error and names the throwing repos', async () => {
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({ passError: 'analyzer exploded', errors: ['analyzer exploded'] }),
      'ashlrai/lexicon': repo(),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['repo-pass-error'] });
    expect(row!['detail']).toContain('passErr=1');
    expect(row!['detail']).toContain('passErrRepos=ashlrai/phantom');
    expect(row!['detail']).toContain('passErrMsg=analyzer exploded');
    // The throwing repo's errors[] also carries its passError message —
    // it is the repo-pass-error cell, not degraded-read evidence.
    expect(row!['signals']).not.toContain('repo-errors');
    expect(row!['detail']).not.toContain('errRepos=');
  });

  it('signals repo-errors only for repos whose pass completed with analyzer markers', async () => {
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({ errors: ['open PRs unreadable', 'PR list capped at 100'] }),
      'ashlrai/lexicon': repo({ passError: 'maintenance died', errors: ['maintenance died'] }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['repo-pass-error', 'repo-errors']);
    expect(row!['detail']).toContain('passErr=1');
    expect(row!['detail']).toContain('errRepos=1');
    expect(row!['detail']).toContain('errRepos=ashlrai/phantom');
    expect(row!['detail']).toContain('passErrRepos=ashlrai/lexicon');
    expect(row!['detail']).toContain('passErrMsg=maintenance died');
  });

  it('signals the verdict-evidence cells: degraded reads, unproven master, all-unknown PRs', async () => {
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({
        degradedReads: { runsLists: 2, jobLogs: 5, masterRef: 0, failureLogs: 1 },
        masterKnown: 0,
        prsFreshness: 3, prsUnknown: 3,
      }),
      'ashlrai/lexicon': repo({ prsFreshness: 2, prsUnknown: 1, masterKnown: 1, degradedReads: { runsLists: 0, jobLogs: 0, masterRef: 0, failureLogs: 0 } }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['repo-degraded-reads', 'repo-master-unproven', 'repo-prs-unverified']);
    expect(row!['detail']).toContain('degReads=8');
    expect(row!['detail']).toContain('degRepos=1');
    expect(row!['detail']).toContain('masterUnproven=1');
    expect(row!['detail']).toContain('prsUnverified=1');
  });

  it('keeps designed and partial verdicts signal-free', async () => {
    appendCiRerunPass(status({}, {
      // Partial unknown freshness, a proven master and zero degraded
      // reads are ordinary churn — no evidence cell fires.
      'ashlrai/phantom': repo({ prsFreshness: 4, prsUnknown: 1, masterKnown: 1, degradedReads: { runsLists: 0, jobLogs: 0, masterRef: 0, failureLogs: 0 } }),
      // No open PRs and no degradedReads block at all: unreported stays silent.
      'ashlrai/lexicon': repo({ prsFreshness: 0, prsUnknown: 0, masterKnown: 1 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    // The reporting repo's measured-zero tallies sum to an honest 0;
    // the repo that never reported contributes nothing.
    expect(row!['detail']).toContain('degReads=0');
    expect(row!['detail']).not.toContain('degRepos=');
    expect(row!['detail']).not.toContain('masterUnproven=');
    expect(row!['detail']).not.toContain('prsUnverified=');
  });

  it('excludes a throwing repo from the verdict-evidence cells', async () => {
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({ passError: 'analyzer exploded', degradedReads: { runsLists: 9, jobLogs: 9, masterRef: 1, failureLogs: 9 }, masterKnown: 0, prsFreshness: 5, prsUnknown: 5 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['repo-pass-error']);
    expect(row!['detail']).not.toContain('degReads=');
    expect(row!['detail']).not.toContain('masterUnproven=');
    expect(row!['detail']).not.toContain('prsUnverified=');
  });

  it('caps the adverse repo names quoted in detail', async () => {
    const repos: CiRerunPassStatus['repos'] = {};
    for (let i = 0; i < 7; i++) repos[`ashlrai/repo-${i}`] = repo({ passError: `boom ${i}` });
    appendCiRerunPass(status({}, repos), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('passErr=7');
    expect(row!['detail']).toContain('passErrRepos=ashlrai/repo-0,ashlrai/repo-1,ashlrai/repo-2,ashlrai/repo-3,+3');
  });

  it('leaves repo tallies unreported on a status outside its contract', async () => {
    const partial = { lastRunAt: 'x', status: 'ok' } as unknown as CiRerunPassStatus;
    appendCiRerunPass(partial, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('status=ok');
    expect(row!['detail']).not.toContain('repos=');
    expect(row!['detail']).not.toContain('groups=');
  });

  it('omits tally parts no repo recorded rather than printing fabricated zeros', async () => {
    const sparse = repo();
    delete (sparse as Record<string, unknown>)['groups'];
    delete (sparse as Record<string, unknown>)['verdictsPending'];
    appendCiRerunPass(status({}, { 'ashlrai/phantom': sparse }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain('groups=');
    expect(row!['detail']).not.toContain('pending=');
    expect(row!['detail']).toContain('attempted=2');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendCiRerunPass(status({}, {
      'ashlrai/phantom': repo({ passError: `saw ${token}`, errors: [`saw ${token}`] }),
    }), { journalPath });
    const [row] = await rows();
    expect(String(row!['detail'])).not.toContain(token);
    expect(String(row!['detail'])).toContain('[REDACTED]');
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });
});

describe('appendCiRerunPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendCiRerunPassError('deadline exceeded: ci-rerun', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('deadline exceeded');
  });
});

describe('ciRerunPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(ciRerunPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', CI_RERUN_PASS_JOURNAL_RELATIVE));
  });
});
