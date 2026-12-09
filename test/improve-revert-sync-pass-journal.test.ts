import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendRevertSyncPass,
  appendRevertSyncPassError,
  revertSyncPassJournalPath,
  REVERT_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/revert-sync-pass-journal.js';
import type { RevertOutcomeSyncResult, RevertSyncRepoResult } from '../src/core/improve/revert-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-revert-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-revert-syncs.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function repo(over: Partial<RevertSyncRepoResult> = {}): RevertSyncRepoResult {
  return { repo: 'ashlrai/phantom', state: 'scanned', candidates: 4, records: 0, ...over };
}

function pass(over: Partial<RevertOutcomeSyncResult> = {}): RevertOutcomeSyncResult {
  return {
    state: 'ok',
    reasons: [],
    gh: 'available',
    repos: 1,
    scanned: 1,
    skipped: 0,
    failed: 0,
    overflow: 0,
    candidates: 4,
    records: 0,
    appended: 0,
    duplicates: 0,
    repoResults: [repo()],
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRevertSyncPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies', async () => {
    appendRevertSyncPass(pass({ records: 2, appended: 2, appendedAt: '2026-12-01T09:59:00.000Z' }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('pass=ok');
    expect(row!['detail']).toContain('gh=available');
    expect(row!['detail']).toContain('repos=1');
    expect(row!['detail']).toContain('scanned=1');
    expect(row!['detail']).toContain('appended=2');
    expect(row!['detail']).toContain('appendedAt=2026-12-01T09:59:00.000Z');
  });

  it('journals a zero-mirror pass as a clean heartbeat — a designed absence', async () => {
    appendRevertSyncPass(pass({ repos: 0, scanned: 0, candidates: 0, repoResults: [] }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('repos=0');
  });

  it('classifies pass-level failures as their own signals', async () => {
    appendRevertSyncPass(pass({
      state: 'ledger-unreadable',
      reasons: ['chain-mismatch at row 41'],
      repoResults: [],
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['ledger-unreadable'] });
    expect(row!['detail']).toContain('reasons=chain-mismatch at row 41');

    await rm(journalPath);
    appendRevertSyncPass(pass({ state: 'source-unavailable', repoResults: [] }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['source-unavailable']);
  });

  it('classifies append-failed, gh-missing and overflow', async () => {
    appendRevertSyncPass(pass({ reason: 'append-failed', records: 3, repoResults: [] }), { journalPath });
    let [row] = await rows();
    expect(row!['signals']).toEqual(['append-failed']);

    await rm(journalPath);
    appendRevertSyncPass(pass({ gh: 'missing', repoResults: [repo({ gh: 'unavailable' })] }), { journalPath });
    [row] = await rows();
    // The per-repo 'unavailable' rows never double-signal — the pass-level probe owns it.
    expect(row!['signals']).toEqual(['gh-missing']);

    await rm(journalPath);
    appendRevertSyncPass(pass({ overflow: 2, repos: 14, repoResults: [repo()] }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['repo-overflow']);
  });

  it('classifies per-repo failures, skips, gh failures and hit limits', async () => {
    appendRevertSyncPass(pass({
      scanned: 1,
      skipped: 1,
      failed: 1,
      repoResults: [
        repo({ repo: 'ashlrai/phantom', state: 'scanned' }),
        repo({ repo: 'ashlrai/lexicon', state: 'failed', reason: 'no-ref' }),
        repo({ repo: 'ashlrai/stack', state: 'skipped', reason: 'stale-head' }),
        repo({ repo: 'ashlrai/plugin', state: 'scanned', gh: 'failed' }),
        repo({ repo: 'ashlrai/secrets', state: 'scanned', hitLimit: true }),
      ],
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual([
      'repo-failed:ashlrai/lexicon',
      'repo-gh-failed:ashlrai/plugin',
      'repo-hit-limit:ashlrai/secrets',
      'repo-skipped:ashlrai/stack',
    ]);
    expect(row!['detail']).toContain('repo=ashlrai/lexicon:failed:no-ref');
    expect(row!['detail']).toContain('repo=ashlrai/stack:skipped:stale-head');
    expect(row!['detail']).toContain('repo=ashlrai/plugin:scanned:gh-failed');
    expect(row!['detail']).toContain('repo=ashlrai/secrets:scanned:hit-limit');
  });

  it('sorts per-repo signals by repo name for a deterministic row', async () => {
    appendRevertSyncPass(pass({
      repoResults: [
        repo({ repo: 'zeta/one', state: 'failed', reason: 'log-failed' }),
        repo({ repo: 'alpha/two', state: 'failed', reason: 'no-ref' }),
      ],
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['repo-failed:alpha/two', 'repo-failed:zeta/one']);
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendRevertSyncPass(pass({
      state: 'ledger-unreadable',
      reasons: [`saw ${token}`],
      repoResults: [],
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendRevertSyncPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendRevertSyncPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('revertSyncPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(revertSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', REVERT_SYNC_PASS_JOURNAL_RELATIVE));
  });
});
