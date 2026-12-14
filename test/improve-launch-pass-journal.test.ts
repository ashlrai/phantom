import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendImproveLaunchPass,
  appendImproveLaunchPassError,
  improveLaunchPassJournalPath,
  IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/improve-launch-pass-journal.js';
import type { CloudImproveResponse } from '../src/core/cloud/types.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-improve-launch-journal-'));
  journalPath = join(dir, 'metrics', 'improve-launch-passes.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function pick(over: Partial<CloudImproveResponse> = {}): CloudImproveResponse {
  return { launched: [], skipped: [], ...over };
}

function skip(itemId: string, over: Record<string, unknown> = {}): CloudImproveResponse['skipped'][number] {
  return { itemId, reason: `reason for ${itemId}`, failure: null, satisfied: false, ...over } as CloudImproveResponse['skipped'][number];
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendImproveLaunchPass', () => {
  it('journals a healthy pick as an ok heartbeat row with tallies', async () => {
    appendImproveLaunchPass(pick({ launched: [{ id: 'task-1' } as never], skipped: [] }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', state: 'ok',
      signals: [], launched: 1, skipped: 0,
    });
    expect(row!['detail']).toContain('launched=1');
    expect(row!['detail']).toContain('skipped=0');
  });

  it('journals a designed budget refusal as ok — tallied, never signalled', async () => {
    appendImproveLaunchPass(pick({
      skipped: [
        skip('item-a', { reason: 'Self-improvement is turned off.', failure: 'budget' }),
        skip('item-b', { reason: 'Already satisfied on the default branch.', failure: null, satisfied: true }),
      ],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'ok', signals: [], launched: 0, skipped: 2 });
    expect(row!['detail']).toContain('budget=1');
    expect(row!['detail']).toContain('satisfied=1');
  });

  it('classifies each adverse launch verdict as its own skip signal', async () => {
    appendImproveLaunchPass(pick({
      skipped: [
        skip('item-a', { failure: 'seat-unavailable', reason: "The Claude seat isn't set up on this computer." }),
        skip('item-b', { failure: 'seat-unavailable', reason: "The Claude seat isn't set up on this computer." }),
        skip('item-c', { failure: 'checkout-failed', reason: 'checkout boom' }),
      ],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded' });
    expect(row!['signals']).toEqual(['skip:seat-unavailable', 'skip:checkout-failed']);
    expect(row!['detail']).toContain('seat-unavailable=2');
    expect(row!['detail']).toContain('checkout-failed=1');
    expect(row!['detail']).toContain("e.g. 'The Claude seat isn't set up");
  });

  it('classifies an uncoded or absent failure as skip:refused', async () => {
    appendImproveLaunchPass(pick({
      skipped: [
        skip('item-a', { failure: null, reason: 'Unknown field playbook.' }),
        { itemId: 'item-b', reason: 'legacy shape from an older server' } as CloudImproveResponse['skipped'][number],
      ],
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ state: 'degraded', signals: ['skip:refused'], skipped: 2 });
    expect(row!['detail']).toContain('refused=2');
  });

  it('never parses reason text — a budget-looking reason with an adverse code still signals', async () => {
    appendImproveLaunchPass(pick({
      skipped: [skip('item-a', { failure: 'auth', reason: 'budget-ish wording but a real auth failure' })],
    }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['skip:auth']);
  });

  it('scrubs and caps the detail line', async () => {
    appendImproveLaunchPass(pick({
      skipped: [skip('item-a', { failure: 'timeout', reason: `boom ${'y'.repeat(600)}` })],
    }), { journalPath });
    const [row] = await rows();
    expect((row!['detail'] as string).length).toBeLessThanOrEqual(400);
  });
});

describe('appendImproveLaunchPassError', () => {
  it('journals an error row with null tallies and the pass-error signal', async () => {
    appendImproveLaunchPassError('pick exploded: store timeout', { journalPath, now: new Date('2026-12-03T00:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-03T00:00:00.000Z',
      state: 'error', signals: ['pass-error'], launched: null, skipped: null,
    });
    expect(row!['detail']).toContain('pick exploded');
  });

  it('scrubs and caps the error detail', async () => {
    appendImproveLaunchPassError(`boom ${'y'.repeat(600)}`, { journalPath });
    const [row] = await rows();
    expect((row!['detail'] as string).length).toBeLessThanOrEqual(400);
  });
});

describe('journal path and file handling', () => {
  it('resolves the default journal path under the runs dir metrics/', () => {
    expect(improveLaunchPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE));
    expect(IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-launch-passes.jsonl'));
  });

  it('creates the metrics directory on first pass', async () => {
    appendImproveLaunchPass(pick(), { journalPath });
    expect((await readFile(journalPath, 'utf8')).trim().length).toBeGreaterThan(0);
  });

  it('appends rows across picks in order', async () => {
    appendImproveLaunchPass(pick(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendImproveLaunchPassError('boom', { journalPath, now: new Date('2026-12-01T11:00:00.000Z') });
    const all = await rows();
    expect(all.map((r) => r['state'])).toEqual(['ok', 'error']);
  });
});
