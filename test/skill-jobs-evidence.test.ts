/** Inert fixtures only. No provider calls, real home or credentials. */
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldSkillCardJobs,
  readSkillJobsEvidence,
  type SkillJobsEvidenceRead,
} from '../src/core/fleet/skill-jobs-evidence.js';
import type { SkillNudgeJob } from '../src/core/fleet/skill-nudge.js';
import type { LedgerTailRead } from '../src/core/router/outcomes.js';

const line = (row: Record<string, unknown>): string => JSON.stringify(row);
const launch = (job: string, lane = 'codex', ts = '2026-10-28T10:00:00-0400') =>
  line({ event: 'launch', job, repo: 'ashlrai/phantom', lane, tier: 'work', ts });
const outcome = (job: string, state: string, extra: Record<string, unknown> = {}) =>
  line({ event: 'outcome', job, state, repo: 'ashlrai/phantom', lane: 'codex', ts: '2026-10-28T15:00:00.000Z', ...extra });

const job = (id: string, extra: Partial<SkillNudgeJob> = {}): SkillNudgeJob =>
  ({ id, lane: 'codex', ...extra });
const byId = (jobs: SkillNudgeJob[]): Map<string, SkillNudgeJob> => new Map(jobs.map(j => [j.id, j]));

let directory: string;
beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'skill-jobs-evidence-')));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('foldSkillCardJobs', () => {
  it('partitions cited ids into resolved outcomes, pending and unseen', () => {
    const jobs = byId([
      job('RQ-HELD', { outcome: 'merged' }),
      job('RQ-REVERTED', { outcome: 'merged', reverted: true }),
      job('RQ-FAILED', { outcome: 'failed' }),
      job('RQ-EMPTY', { outcome: 'empty' }),
      job('RQ-CANCELLED', { outcome: 'cancelled' }),
      job('RQ-PENDING'),
    ]);
    expect(foldSkillCardJobs(
      ['RQ-HELD', 'RQ-REVERTED', 'RQ-FAILED', 'RQ-EMPTY', 'RQ-CANCELLED', 'RQ-PENDING', 'RQ-UNSEEN'],
      jobs,
    )).toEqual({
      cited: 7, resolved: 5, held: 1, reverted: 1, brokeMaster: 0,
      failed: 1, empty: 1, cancelled: 1, pending: 1, unseen: 1,
    });
  });

  it('partitions a recorded master breakage out of held, with reverted taking precedence', () => {
    const jobs = byId([
      job('RQ-BROKE', { outcome: 'merged', brokeMaster: true }),
      job('RQ-BOTH', { outcome: 'merged', reverted: true, brokeMaster: true }),
      job('RQ-BROKE-FAILED', { outcome: 'failed', brokeMaster: true }),
      job('RQ-HELD', { outcome: 'merged' }),
    ]);
    expect(foldSkillCardJobs(
      ['RQ-BROKE', 'RQ-BOTH', 'RQ-BROKE-FAILED', 'RQ-HELD'],
      jobs,
    )).toEqual({
      cited: 4, resolved: 4, held: 1, reverted: 1, brokeMaster: 1,
      failed: 1, empty: 0, cancelled: 0, pending: 0, unseen: 0,
    });
  });

  it('counts each distinct cited id once and ignores unusable entries', () => {
    const jobs = byId([job('RQ-A', { outcome: 'merged' })]);
    expect(foldSkillCardJobs(['RQ-A', 'RQ-A', '', 'RQ-A'], jobs)).toMatchObject({
      cited: 1, resolved: 1, held: 1,
    });
  });

  it.each([[undefined], [[]], [['']]])('returns undefined for absent or empty citations %j', (ids) => {
    expect(foldSkillCardJobs(ids as string[] | undefined, byId([]))).toBeUndefined();
  });

  it('treats every cited id as unseen when the fold is empty', () => {
    expect(foldSkillCardJobs(['RQ-A', 'RQ-B'], new Map())).toEqual({
      cited: 2, resolved: 0, held: 0, reverted: 0, brokeMaster: 0,
      failed: 0, empty: 0, cancelled: 0, pending: 0, unseen: 2,
    });
  });
});

describe('readSkillJobsEvidence', () => {
  it('folds injected ledger text into jobs keyed by id', async () => {
    const read = await readSkillJobsEvidence({
      jobsText: [launch('RQ-A'), outcome('RQ-A', 'MERGED'), launch('RQ-B')].join('\n'),
      revertedPrKeys: new Set(),
    });
    expect(read.state).toBe('read');
    expect(read.truncated).toBe(false);
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged' });
    expect(read.jobsById.get('RQ-B')).toMatchObject({ id: 'RQ-B' });
    expect(read.jobsById.get('RQ-B')).not.toHaveProperty('outcome');
  });

  it('reports missing when the runs dir holds no jobs ledger', async () => {
    const read = await readSkillJobsEvidence({ runsDir: directory });
    expect(read).toMatchObject({ state: 'missing', truncated: false });
    expect(read.jobsById.size).toBe(0);
  });

  it('reads a real jobs.jsonl tail under the runs dir', async () => {
    const metrics = join(directory, 'metrics');
    mkdirSync(metrics, { recursive: true });
    writeFileSync(join(metrics, 'jobs.jsonl'), `${launch('RQ-A')}\n${outcome('RQ-A', 'CLOSED')}\n`);
    const read = await readSkillJobsEvidence({ runsDir: directory, revertedPrKeys: new Set() });
    expect(read.state).toBe('read');
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'failed' });
  });

  it('marks the standing revert join through the supplied keys', async () => {
    const text = outcome('RQ-A', 'MERGED', {
      pr_url: 'https://github.com/ashlrai/phantom/pull/790',
    });
    const read = await readSkillJobsEvidence({
      jobsText: text,
      revertedPrKeys: new Set(['ashlrai/phantom#790']),
    });
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged', reverted: true });
    const without = await readSkillJobsEvidence({ jobsText: text, revertedPrKeys: new Set() });
    expect(without.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged' });
    expect(without.jobsById.get('RQ-A')).not.toHaveProperty('reverted');
  });

  it('marks the standing breakage join through the supplied keys', async () => {
    const text = outcome('RQ-A', 'MERGED', {
      pr_url: 'https://github.com/ashlrai/phantom/pull/790',
    });
    const read = await readSkillJobsEvidence({
      jobsText: text,
      revertedPrKeys: new Set(),
      breakagePrKeys: new Set(['ashlrai/phantom#790']),
    });
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged', brokeMaster: true });
    expect(read.jobsById.get('RQ-A')).not.toHaveProperty('reverted');
    const without = await readSkillJobsEvidence({
      jobsText: text, revertedPrKeys: new Set(), breakagePrKeys: new Set(),
    });
    expect(without.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged' });
    expect(without.jobsById.get('RQ-A')).not.toHaveProperty('brokeMaster');
  });

  it('reads the red-master journal under the runs dir for the breakage join', async () => {
    const metrics = join(directory, 'metrics');
    mkdirSync(metrics, { recursive: true });
    writeFileSync(join(metrics, 'jobs.jsonl'),
      `${launch('RQ-A')}\n${outcome('RQ-A', 'MERGED', { pr_url: 'https://github.com/ashlrai/phantom/pull/790' })}\n`);
    writeFileSync(join(metrics, 'red-master.jsonl'),
      `${line({ detected_et: '2026-10-28 11:00:00 EDT', culprit_sha: 'a'.repeat(40), culprit_pr: 790, fix_pr: null, fixed_et: null, minutes_to_fix: null })}\n`);
    const read = await readSkillJobsEvidence({ runsDir: directory, revertedPrKeys: new Set() });
    expect(read.state).toBe('read');
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged', brokeMaster: true });
    // An explicit null disables only the join — the journal is never guessed.
    const off = await readSkillJobsEvidence({
      runsDir: directory, revertedPrKeys: new Set(), breakagePrKeys: null,
    });
    expect(off.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged' });
    expect(off.jobsById.get('RQ-A')).not.toHaveProperty('brokeMaster');
  });

  it('resolves standing keys through the injected dep when none are supplied', async () => {
    const resolveRevertedKeys = vi.fn(() => new Set(['ashlrai/phantom#791']));
    const text = outcome('RQ-A', 'MERGED', {
      pr_url: 'https://github.com/ashlrai/phantom/pull/791',
    });
    const read = await readSkillJobsEvidence({ jobsText: text }, { resolveRevertedKeys });
    expect(resolveRevertedKeys).toHaveBeenCalledTimes(1);
    expect(read.jobsById.get('RQ-A')).toMatchObject({ reverted: true });
  });

  it('counts termination-journal kills as failed cited jobs', async () => {
    const readTail = async (path: string): Promise<LedgerTailRead> => {
      if (path.endsWith('dispatch-events.log')) return { state: 'missing' };
      if (path.endsWith('job-stops.jsonl')) {
        return {
          state: 'read',
          text: line({ at: '2026-10-28T14:30:00Z', id: 'RQ-K1', pids: [11], outcome: 'stopped', by: 'stuck-jobs' }),
          truncated: false,
        };
      }
      if (path.endsWith('stuck-jobs.jsonl')) return { state: 'missing' };
      return { state: 'read', text: launch('RQ-K1', 'codex'), truncated: false };
    };
    const read = await readSkillJobsEvidence({ runsDir: directory }, { readTail });
    expect(read.state).toBe('read');
    expect(read.jobsById.get('RQ-K1')).toMatchObject({
      outcome: 'failed', lane: 'codex', failureClass: 'stuck-kill',
    });
  });

  it('keeps the fold when standing-key resolution throws', async () => {
    const read = await readSkillJobsEvidence(
      { jobsText: outcome('RQ-A', 'MERGED') },
      { resolveRevertedKeys: () => { throw new Error('ledger gone'); } },
    );
    expect(read.state).toBe('read');
    expect(read.jobsById.get('RQ-A')).toMatchObject({ outcome: 'merged' });
  });

  it('reports unreadable when the tail read fails', async () => {
    const readTail = vi.fn(async (): Promise<LedgerTailRead> => ({ state: 'unreadable' }));
    const read = await readSkillJobsEvidence({ runsDir: directory }, { readTail });
    expect(read).toMatchObject({ state: 'unreadable' });
    expect(read.jobsById.size).toBe(0);
  });

  it('never throws on a relative runs dir', async () => {
    const read = await readSkillJobsEvidence({ runsDir: 'relative/dir' });
    expect(read.state).toBe('unreadable');
  });
});

describe('jobs evidence read shape', () => {
  it('exposes only state, truncated and the folded map', async () => {
    const read: SkillJobsEvidenceRead = await readSkillJobsEvidence({
      jobsText: outcome('RQ-A', 'MERGED'),
      revertedPrKeys: new Set(),
    });
    expect(Object.keys(read).sort()).toEqual(['jobsById', 'state', 'truncated']);
  });
});
