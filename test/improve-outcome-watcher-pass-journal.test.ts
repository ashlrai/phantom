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
    scanned: 12,
    reverts: 1,
    followUps: 2,
    skipped: 3,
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
  it('journals a healthy scan as an ok heartbeat row with tallies', async () => {
    appendOutcomeWatcherPass(scan(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('scanned=12');
    expect(row!['detail']).toContain('reverts=1');
    expect(row!['detail']).toContain('followUps=2');
    expect(row!['detail']).toContain('skipped=3');
    expect(row!['detail']).toContain('complete=true');
  });

  it('journals nothing for a throttled pass — the designed 6h cadence', async () => {
    const written = appendOutcomeWatcherPass(scan({ throttled: true, scanned: 0 }), { journalPath });
    expect(written).toBe(false);
    await expect(readFile(journalPath, 'utf8')).rejects.toThrow();
  });

  it('journals nothing for a budget-interrupted pass — the tick phase records the skip', async () => {
    const written = appendOutcomeWatcherPass(scan({ skippedReason: 'ancillary-budget', sourceComplete: false }), { journalPath });
    expect(written).toBe(false);
    await expect(readFile(journalPath, 'utf8')).rejects.toThrow();
  });

  it('signals each named incomplete source and keeps them in the detail', async () => {
    appendOutcomeWatcherPass(scan({
      scanned: 0,
      sourceComplete: false,
      incompleteSources: ['judge-traces', 'monitoring-cursor'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['src-judge-traces', 'src-monitoring-cursor']);
    expect(row!['detail']).toContain('sources=judge-traces,monitoring-cursor');
    expect(row!['detail']).toContain('complete=false');
  });

  it('ignores incomplete-source identifiers outside the writer vocabulary', async () => {
    appendOutcomeWatcherPass(scan({
      sourceComplete: false,
      incompleteSources: ['future-source'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('sources=future-source');
  });

  it('signals refused observation-ledger writes and the candidate bound', async () => {
    appendOutcomeWatcherPass(scan({
      recordFailures: 2,
      candidateLimitReached: true,
      sourceComplete: false,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['candidate-limit', 'src-observations-ledger']);
    expect(row!['detail']).toContain('recordFailures=2');
    expect(row!['detail']).toContain('candidateLimit=reached');
  });

  it('keeps per-candidate skips as tallies, never signals', async () => {
    appendOutcomeWatcherPass(scan({ skipped: 9, sourceComplete: false }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('skipped=9');
    expect(row!['detail']).toContain('complete=false');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendOutcomeWatcherPass(scan({ incompleteSources: [token] }), { journalPath });
    const [row] = await rows();
    expect(String(row!['detail'])).not.toContain(token);
    expect(String(row!['detail'])).toContain('[REDACTED]');
  });
});

describe('appendOutcomeWatcherPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendOutcomeWatcherPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
    expect(row!['detail']).not.toContain('scanned=');
  });
});

describe('outcomeWatcherPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(outcomeWatcherPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE));
  });
});
