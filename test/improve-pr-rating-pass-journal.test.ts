import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendPrRatingPass,
  appendPrRatingPassError,
  prRatingPassJournalPath,
  PR_RATING_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/pr-rating-pass-journal.js';
import type { PrRatingSyncResult } from '../src/core/metrics/pr-rating-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-pr-rating-journal-'));
  journalPath = join(dir, 'metrics', 'improve-pr-rating-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A healthy inner 'ok' rating record — the producer's full tally shape. */
function rating(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: 'ok',
    merged: 14,
    alreadyRated: 6,
    sampled: 5,
    fetched: 5,
    fetchFailed: 0,
    rated: 5,
    dropped: 0,
    rate: 1,
    limit: 5,
    ...over,
  };
}

function pass(over: Partial<PrRatingSyncResult> = {}): PrRatingSyncResult {
  return { state: 'ok', rating: rating(), ...over };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendPrRatingPass', () => {
  it('journals a healthy pass as an ok heartbeat row with tallies and inner state', async () => {
    appendPrRatingPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=ok');
    expect(row!['detail']).toContain('rating.state=ok');
    expect(row!['detail']).toContain('merged=14');
    expect(row!['detail']).toContain('alreadyRated=6');
    expect(row!['detail']).toContain('rated=5');
  });

  it('journals a quiet window with no adverse signal — dedup and empty folds are designed absences', async () => {
    appendPrRatingPass(pass({
      rating: rating({ merged: 9, alreadyRated: 9, sampled: 0, fetched: 0, fetchFailed: 0, rated: 0, dropped: 0 }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('alreadyRated=9');
  });

  it('signals producer-missing — the shipped module failing to resolve is not a designed absence', async () => {
    appendPrRatingPass({ state: 'producer-missing', detail: 'metrics/pr-rating.ts has not shipped' }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['producer-missing'] });
    expect(row!['detail']).toContain('state=producer-missing');
    expect(row!['detail']).toContain('has not shipped');
  });

  it('journals a reported error as an error row without tallies', async () => {
    appendPrRatingPass({ state: 'error', detail: 'producer exploded: nope' }, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('producer exploded');
    expect(row!['detail']).not.toContain('merged=');
  });

  it('signals the inner journal-unreadable state the sync wraps inside ok — tallies stay unprinted', async () => {
    appendPrRatingPass(pass({
      rating: rating({
        state: 'journal-unreadable',
        merged: 0, alreadyRated: 0, sampled: 0, fetched: 0, fetchFailed: 0, rated: 0, dropped: 0,
      }),
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['src-journal-unreadable'] });
    expect(row!['detail']).toContain('rating.state=journal-unreadable');
    // The producer's zero-fill is untrusted — it must not print as measured.
    expect(row!['detail']).not.toContain('merged=0');
    expect(row!['detail']).not.toContain('rated=0');
  });

  it('signals producer-shape when an ok pass carries no readable producer result', async () => {
    appendPrRatingPass({ state: 'ok' }, { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['producer-shape'] });
    expect(row!['detail']).toContain('state=ok');

    await rm(journalPath);
    appendPrRatingPass(pass({ rating: { merged: 3 } }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['producer-shape']);

    await rm(journalPath);
    appendPrRatingPass(pass({ rating: rating({ state: 'mystery' }) }), { journalPath });
    [row] = await rows();
    expect(row!['signals']).toEqual(['producer-shape']);
    expect(row!['detail']).toContain('rating.state=mystery');
    expect(row!['detail']).not.toContain('merged=');
  });

  it('signals gh-fetch-failed only when every sampled fetch failed', async () => {
    appendPrRatingPass(pass({
      rating: rating({ sampled: 5, fetched: 0, fetchFailed: 5, rated: 0, dropped: 0 }),
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['gh-fetch-failed'] });
    expect(row!['detail']).toContain('fetchFailed=5');

    // Partial gh misses are normal — deleted or private PRs fail alone.
    await rm(journalPath);
    appendPrRatingPass(pass({
      rating: rating({ sampled: 5, fetched: 4, fetchFailed: 1, rated: 4, dropped: 0 }),
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
  });

  it('signals ratings-dropped only when every fetched grade was refused', async () => {
    appendPrRatingPass(pass({
      rating: rating({ fetched: 5, fetchFailed: 0, rated: 0, dropped: 5 }),
    }), { journalPath });
    let [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['ratings-dropped'] });

    // A partial drop beside real ratings is rater noise, not a dead channel.
    await rm(journalPath);
    appendPrRatingPass(pass({
      rating: rating({ fetched: 5, rated: 4, dropped: 1 }),
    }), { journalPath });
    [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('dropped=1');
  });

  it('keeps unknown tallies absent rather than zeroed', async () => {
    appendPrRatingPass(pass({
      rating: { state: 'ok', merged: 7, sampled: 'many' },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('merged=7');
    expect(row!['detail']).not.toContain('sampled=');
    expect(row!['detail']).not.toContain('rated=');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendPrRatingPass({ state: 'error', detail: `saw ${token}` }, { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendPrRatingPassError', () => {
  it('journals a thrown pass as an error row with pass-error only', async () => {
    appendPrRatingPassError('module load failed: boom', { journalPath, now: new Date('2026-12-02T09:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-02T09:00:00.000Z', state: 'error', signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module load failed');
  });
});

describe('prRatingPassJournalPath', () => {
  it('resolves metrics/improve-pr-rating-sync.jsonl under the runs dir', () => {
    expect(prRatingPassJournalPath('/x/runs')).toBe(join('/x/runs', PR_RATING_PASS_JOURNAL_RELATIVE));
    expect(PR_RATING_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-pr-rating-sync.jsonl'));
  });
});
