import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendOutcomeWatcherPass,
  appendOutcomeWatcherPassError,
  outcomeWatcherPassJournalPath,
  OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/outcome-watcher-pass-journal.js';
import type { OutcomeScan } from '../src/core/fleet/outcome-watcher.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-outcome-watcher-journal-'));
  journalPath = join(dir, 'metrics', 'improve-outcome-watcher.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function scan(over: Partial<OutcomeScan> = {}): OutcomeScan {
  return {
    scanned: 4,
    reverts: 1,
    followUps: 2,
    skipped: 0,
    throttled: false,
    sourceComplete: true,
    candidateLimitReached: false,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendOutcomeWatcherPass', () => {
  it('journals a healthy scan as an ok heartbeat row with measured tallies', async () => {
    appendOutcomeWatcherPass(scan(), {
      journalPath,
      repos: 3,
      now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('repos=3');
    expect(row!['detail']).toContain('scanned=4');
    expect(row!['detail']).toContain('reverts=1');
    expect(row!['detail']).toContain('followUps=2');
    expect(row!['detail']).toContain('skipped=0');
    expect(row!['detail']).toContain('throttled=0');
    expect(row!['detail']).toContain('complete=1');
    expect(row!['detail']).toContain('limit=0');
  });

  it('journals a quiet scan — nothing eligible — as an ok row, never zeroed into a signal', async () => {
    appendOutcomeWatcherPass(scan({
      scanned: 0, reverts: 0, followUps: 0, skipped: 0,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('scanned=0');
    expect(row!['detail']).toContain('reverts=0');
  });

  it('journals a throttled deferral as an ok row marked throttled=1 — a designed absence, not a scan', async () => {
    appendOutcomeWatcherPass(scan({
      scanned: 0, reverts: 0, followUps: 0, skipped: 0,
      throttled: true,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('throttled=1');
    expect(row!['detail']).toContain('scanned=0');
  });

  it('signals source-incomplete alone when the evidence base degrades', async () => {
    appendOutcomeWatcherPass(scan({ sourceComplete: false, skipped: 2 }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['source-incomplete']);
    expect(row!['detail']).toContain('complete=0');
    expect(row!['detail']).toContain('skipped=2');
  });

  it('signals candidate-limit alongside source-incomplete when the inspection bound truncates', async () => {
    appendOutcomeWatcherPass(scan({
      candidateLimitReached: true, sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['candidate-limit', 'source-incomplete']);
    expect(row!['detail']).toContain('limit=1');
  });

  it('signals pass-interrupted alongside source-incomplete when the pass is cut short', async () => {
    appendOutcomeWatcherPass(scan({
      skippedReason: 'ancillary-budget', sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['pass-interrupted', 'source-incomplete']);
    expect(row!['detail']).toContain('skip=ancillary-budget');
  });

  it('carries all three signals when interrupt, limit and incomplete coincide', async () => {
    appendOutcomeWatcherPass(scan({
      skippedReason: 'phase-cancelled',
      candidateLimitReached: true,
      sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['pass-interrupted', 'candidate-limit', 'source-incomplete']);
    expect(row!['detail']).toContain('skip=phase-cancelled');
  });

  it('classifies only measured fields — a partial result claims nothing it did not measure', async () => {
    const partial = { scanned: 0, reverts: 0, followUps: 0, skipped: 0, throttled: false } as OutcomeScan;
    appendOutcomeWatcherPass(partial, { journalPath });
    const [row] = await rows();
    // sourceComplete/candidateLimitReached absent — unknown stays unprinted, never a degraded verdict.
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).not.toContain('complete=');
    expect(row!['detail']).not.toContain('limit=');
  });

  it('omits the repos part of detail when no count is supplied', async () => {
    appendOutcomeWatcherPass(scan(), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain('repos=');
    expect(row!['detail']).toContain('scanned=4');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendOutcomeWatcherPass(scan({ skippedReason: `ancillary-budget ${token}` as OutcomeScan['skippedReason'] }), {
      journalPath,
      repos: 2,
    });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });
});

describe('appendOutcomeWatcherPassError', () => {
  it('journals a pass that threw before reporting as an error row', async () => {
    appendOutcomeWatcherPassError('Cannot find module outcome-watcher.js', {
      journalPath,
      now: new Date('2026-12-01T11:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T11:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('Cannot find module');
    expect(row!['detail']).not.toContain('scanned=');
  });
});

describe('outcomeWatcherPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(outcomeWatcherPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE));
  });
});
