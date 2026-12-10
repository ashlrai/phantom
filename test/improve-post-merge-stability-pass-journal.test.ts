import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendPostMergeStabilityPass,
  postMergeStabilityPassJournalPath,
  POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/post-merge-stability-pass-journal.js';
import type { PostMergeStabilityObservationResult } from '../src/core/fleet/post-merge-stability-observer.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-stability-journal-'));
  journalPath = join(dir, 'metrics', 'improve-post-merge-stability.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function observation(over: Partial<PostMergeStabilityObservationResult> = {}): PostMergeStabilityObservationResult {
  return {
    attempted: 4,
    stable: 1,
    alreadyStable: 2,
    adverse: 1,
    inconclusive: 0,
    witnessesRecorded: 1,
    cohortsRecorded: 1,
    cohortsReplayed: 0,
    writeFailed: false,
    sourceComplete: true,
    candidateLimitReached: false,
    candidateAfter: null,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendPostMergeStabilityPass', () => {
  it('journals a healthy pass as an ok heartbeat row with measured tallies', async () => {
    appendPostMergeStabilityPass(observation(), {
      journalPath,
      repo: '/Users/someone/src/phantom',
      now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('repo=phantom');
    expect(row!['detail']).toContain('attempted=4');
    expect(row!['detail']).toContain('stable=1');
    expect(row!['detail']).toContain('already=2');
    expect(row!['detail']).toContain('adverse=1');
    expect(row!['detail']).toContain('inconclusive=0');
    expect(row!['detail']).toContain('witnesses=1');
    expect(row!['detail']).toContain('cohorts=1');
    expect(row!['detail']).toContain('replayed=0');
    // The absolute path never reaches the journal — only the basename.
    expect(row!['detail']).not.toContain('/Users/someone');
  });

  it('journals a quiet pass — nothing eligible — as an ok row, never zeroed into a signal', async () => {
    appendPostMergeStabilityPass(observation({
      attempted: 0, stable: 0, alreadyStable: 0, adverse: 0, inconclusive: 0,
      witnessesRecorded: 0, cohortsRecorded: 0, cohortsReplayed: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('attempted=0');
    expect(row!['detail']).toContain('witnesses=0');
  });

  it('signals write-failed and source-incomplete when witness writes fail', async () => {
    appendPostMergeStabilityPass(observation({
      stable: 2, witnessesRecorded: 0, cohortsRecorded: 0, cohortsReplayed: 0,
      writeFailed: true, sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['write-failed', 'source-incomplete']);
  });

  it('signals candidate-limit alongside source-incomplete when the inspection bound truncates', async () => {
    appendPostMergeStabilityPass(observation({
      candidateLimitReached: true, sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['candidate-limit', 'source-incomplete']);
  });

  it('signals source-incomplete alone on the early validation return — attempted stays the measured zero', async () => {
    appendPostMergeStabilityPass(observation({
      attempted: 0, stable: 0, alreadyStable: 0, adverse: 0, inconclusive: 0,
      witnessesRecorded: 0, cohortsRecorded: 0, cohortsReplayed: 0,
      sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['source-incomplete'] });
    expect(row!['detail']).toContain('attempted=0');
  });

  it('carries all three signals when write and limit failures coincide with an incomplete source', async () => {
    appendPostMergeStabilityPass(observation({
      writeFailed: true, candidateLimitReached: true, sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['write-failed', 'candidate-limit', 'source-incomplete']);
  });

  it('omits the repo part of detail when no repo is supplied', async () => {
    appendPostMergeStabilityPass(observation(), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain('repo=');
    expect(row!['detail']).toContain('attempted=4');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendPostMergeStabilityPass(observation(), {
      journalPath,
      repo: `/tmp/checkout-${token}`,
    });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });
});

describe('postMergeStabilityPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(postMergeStabilityPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE));
  });
});
