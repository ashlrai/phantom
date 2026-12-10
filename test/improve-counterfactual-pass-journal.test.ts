import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendCounterfactualPass,
  appendCounterfactualPassError,
  counterfactualPassJournalPath,
  COUNTERFACTUAL_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/counterfactual-pass-journal.js';
import type { CounterfactualReport } from '../src/core/fleet/counterfactual.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-counterfactual-journal-'));
  journalPath = join(dir, 'metrics', 'improve-counterfactual.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function report(over: Partial<CounterfactualReport> = {}): CounterfactualReport {
  return {
    generatedAt: '2026-12-01T10:00:00.000Z',
    replayed: 5,
    agreements: 4,
    disagreements: 1,
    kappaByJudge: {
      'engine-a': { judgeEngine: 'engine-a', sampleSize: 5, agreements: 4, agreementRate: 0.8, kappa: 0.6 },
    },
    calibrationBySource: {
      inbox: { workSource: 'inbox', sampleSize: 5, agreements: 4, accuracy: 0.8 },
    },
    details: [],
    notes: [],
    ...over,
  };
}

/** An emptyReport-shaped return: zeroed tallies, one note, no cells. */
function emptyReport(note: string): CounterfactualReport {
  return report({
    replayed: 0,
    agreements: 0,
    disagreements: 0,
    kappaByJudge: {},
    calibrationBySource: {},
    details: [],
    notes: [note],
  });
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendCounterfactualPass', () => {
  it('journals a healthy replay as an ok heartbeat row with measured tallies', async () => {
    appendCounterfactualPass(report(), {
      journalPath,
      now: new Date('2026-12-01T10:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [],
    });
    expect(row!['detail']).toContain('replayed=5');
    expect(row!['detail']).toContain('agreements=4');
    expect(row!['detail']).toContain('disagreements=1');
    expect(row!['detail']).toContain('judges=1');
    expect(row!['detail']).toContain('sources=1');
    expect(row!['detail']).toContain('notes=0');
    // No per-proposal or per-source identity ever reaches the journal.
    expect(row!['detail']).not.toContain('engine-a');
    expect(row!['detail']).not.toContain('inbox');
  });

  it('journals a designed-quiet empty report as an ok row, never zeroed into a signal', async () => {
    appendCounterfactualPass(emptyReport('no judged proposals with a recorded outcome found'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('replayed=0');
    expect(row!['detail']).toContain('notes=1');
  });

  it('journals an informational skipped-trace note on a healthy report as ok — the tally rides detail only', async () => {
    appendCounterfactualPass(report({
      notes: ['2 outcome-linked trace(s) skipped (no recoverable diff)'],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    expect(row!['detail']).toContain('notes=1');
  });

  it('signals source-withheld on the calibration-withheld return that never persists', async () => {
    appendCounterfactualPass(emptyReport('calibration withheld: proposal source is degraded or incomplete'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['source-withheld'] });
  });

  it('signals judge-unavailable on the no-frontier-judge return', async () => {
    appendCounterfactualPass(emptyReport('no frontier judge client available — cannot re-judge'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['judge-unavailable'] });
  });

  it('signals authority-unrecoverable on the merged-authority return', async () => {
    appendCounterfactualPass(emptyReport('no replayable proposals (merged proposal authority missing or unrecoverable)'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['authority-unrecoverable'] });
  });

  it('signals diffs-unrecoverable on the no-recoverable-diff return', async () => {
    appendCounterfactualPass(emptyReport('no replayable proposals (outcomes present but diffs unrecoverable)'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['diffs-unrecoverable'] });
  });

  it('signals replay-error on the catch-all unexpected-error return', async () => {
    appendCounterfactualPass(emptyReport('unexpected error during counterfactual replay'), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['replay-error'] });
  });

  it('writes NO row for an interrupted pass — the budget skip record is its evidence', async () => {
    appendCounterfactualPass(emptyReport('replay skipped: phase-cancelled'), { journalPath });
    appendCounterfactualPass(emptyReport('replay skipped: ancillary-budget'), { journalPath });
    await expect(readFile(journalPath, 'utf8')).rejects.toThrow();
  });

  it('journals a non-report return as a pass-error row — never a false ok heartbeat', async () => {
    appendCounterfactualPass(null as unknown as CounterfactualReport, { journalPath });
    appendCounterfactualPass(undefined as unknown as CounterfactualReport, { journalPath });
    const all = await rows();
    expect(all).toHaveLength(2);
    for (const row of all) {
      expect(row).toMatchObject({ state: 'error', signals: ['pass-error'] });
      expect(row!['detail']).toContain('returned no report');
    }
  });

  it('journals a partial report printing only the tallies it actually measured', async () => {
    appendCounterfactualPass({ notes: [] } as unknown as CounterfactualReport, { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [] });
    // notes is a real empty array on the partial report — measured zero;
    // every counter and cell map it does not carry stays unprinted.
    expect(row!['detail']).toBe('notes=0');
  });
});

describe('appendCounterfactualPassError', () => {
  it('journals a thrown pass as an error row carrying the bounded error text', async () => {
    appendCounterfactualPassError('judge client resolve exploded', {
      journalPath,
      now: new Date('2026-12-01T11:00:00.000Z'),
    });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T11:00:00.000Z', state: 'error',
      signals: ['pass-error'],
    });
    expect(row!['detail']).toBe('judge client resolve exploded');
  });

  it('scrubs and caps the error detail', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    appendCounterfactualPassError(`failed with ${token} `.repeat(40), { journalPath });
    const [row] = await rows();
    expect(String(row!['detail'])).not.toContain(token);
    expect(String(row!['detail']).length).toBeLessThanOrEqual(400);
  });
});

describe('counterfactualPassJournalPath', () => {
  it('resolves under the runs dir metrics path', () => {
    expect(counterfactualPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', COUNTERFACTUAL_PASS_JOURNAL_RELATIVE));
  });
});
