import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendRetroSweepPass,
  appendRetroSweepPassError,
  retroSweepPassJournalPath,
  RETRO_SWEEP_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/retro-sweep-pass-journal.js';
import type { RetroSweepSyncResult } from '../src/core/learn/retro/sweep-sync.js';
import type { NightlyRetroResult } from '../src/core/learn/retro/nightly.js';
import type { RetroSweepResult } from '../src/core/learn/retro/sweep.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-retro-sweep-journal-'));
  journalPath = join(dir, 'metrics', 'improve-retro-sweep-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NIGHTLY_NOT_DUE: NightlyRetroResult = { status: 'not-due', jobs: 0, reviews: 0, proposals: 0 };
const SWEEP_OK: RetroSweepResult = {
  created: 2, candidates: 3, modelRefined: 1, unavailable: [],
  sweptAt: '2026-11-24T12:00:00.000Z',
};

function pass(over: Partial<RetroSweepSyncResult> = {}): RetroSweepSyncResult {
  return {
    state: 'swept',
    lastSweptAt: '2026-11-24T11:00:00.000Z',
    nightly: NIGHTLY_NOT_DUE,
    sweep: SWEEP_OK,
    ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRetroSweepPass', () => {
  it('journals a swept pass as an ok heartbeat row with measured tallies', async () => {
    appendRetroSweepPass(pass(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('state=swept');
    expect(row!['detail']).toContain('lastSwept=2026-11-24T11:00:00.000Z');
    expect(row!['detail']).toContain('nightly=not-due');
    expect(row!['detail']).toContain('created=2');
    expect(row!['detail']).toContain('candidates=3');
    expect(row!['detail']).toContain('refined=1');
    expect(row!['detail']).toContain('unavailable=none');
  });

  it('prints nightly counts only on a completed night — other statuses zero-fill them', async () => {
    appendRetroSweepPass(pass({
      nightly: { status: 'completed', jobs: 5, reviews: 7, proposals: 2 },
    }), { journalPath });
    let [row] = await rows();
    expect(row!['detail']).toContain('nightly=completed');
    expect(row!['detail']).toContain('nJobs=5');
    expect(row!['detail']).toContain('nReviews=7');
    expect(row!['detail']).toContain('nProposals=2');

    await rm(journalPath);
    appendRetroSweepPass(pass({
      nightly: { status: 'unavailable', jobs: 0, reviews: 0, proposals: 0 },
    }), { journalPath });
    [row] = await rows();
    expect(row!['detail']).toContain('nightly=unavailable');
    expect(row!['detail']).not.toContain('nJobs=');
    expect(row!['detail']).not.toContain('nReviews=');
    expect(row!['detail']).not.toContain('nProposals=');
  });

  it('journals designed absences as ok rows with no signals', async () => {
    for (const state of ['fresh', 'disabled', 'stopped'] as const) {
      await rm(journalPath, { force: true });
      appendRetroSweepPass(pass({
        state,
        lastSweptAt: state === 'disabled' ? null : '2026-11-24T11:00:00.000Z',
        nightly: state === 'disabled' ? null : NIGHTLY_NOT_DUE,
        sweep: null,
      }), { journalPath });
      const [row] = await rows();
      expect(row).toMatchObject({ state: 'ok', signals: [] });
      expect(row!['detail']).toContain(`state=${state}`);
      expect(row!['detail']).not.toContain('created=');
    }
  });

  it('signals sweep-busy on a deferred pass — the wedged in-flight sweep', async () => {
    appendRetroSweepPass(pass({
      state: 'busy',
      sweep: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['sweep-busy'] });
    expect(row!['detail']).toContain('state=busy');
    expect(row!['detail']).toContain('nightly=not-due');
    expect(row!['detail']).not.toContain('created=');
  });

  it('keeps sweep unavailable labels as detail evidence without signalling them', async () => {
    appendRetroSweepPass(pass({
      sweep: { ...SWEEP_OK, unavailable: ['ledger', 'cloud', 'knowledge-store'] },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('unavailable=ledger,cloud,knowledge-store');
  });

  it('caps the unavailable label list inside the detail line', async () => {
    const labels = Array.from({ length: 12 }, (_, i) => `src-${i}`);
    appendRetroSweepPass(pass({
      sweep: { ...SWEEP_OK, unavailable: labels },
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('+more');
    expect(row!['detail']).not.toContain('src-11');
  });

  it('journals a reported error as an error row carrying the bounded failure text', async () => {
    appendRetroSweepPass(pass({
      state: 'error',
      error: 'retro-sweep state read exploded: nope',
      nightly: NIGHTLY_NOT_DUE,
      sweep: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
    expect(row!['detail']).toContain('retro-sweep state read exploded');
    expect(row!['detail']).toContain('error=retro-sweep state read exploded');
  });

  it('keeps measured partial state on an error row — real values are never zeroed', async () => {
    appendRetroSweepPass(pass({
      state: 'error',
      error: 'deps load exploded',
      nightly: { status: 'completed', jobs: 4, reviews: 6, proposals: 1 },
      sweep: null,
    }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).toContain('nightly=completed');
    expect(row!['detail']).toContain('nJobs=4');
    expect(row!['detail']).toContain('error=deps load exploded');
  });

  it('scrubs and caps the detail line', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendRetroSweepPass(pass({ state: 'error', error: `saw ${token}` }), { journalPath });
    const [row] = await rows();
    expect(row!['detail']).not.toContain(token);
    expect(row!['detail']).toContain('[REDACTED]');
  });
});

describe('appendRetroSweepPassError', () => {
  it('journals a thrown pass as an error row with pass-error', async () => {
    appendRetroSweepPassError('module blew up: nope', { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toContain('module blew up');
  });
});

describe('retroSweepPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(retroSweepPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', RETRO_SWEEP_PASS_JOURNAL_RELATIVE));
  });
});
