import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendMeasurementSyncPass,
  appendObservationSyncPass,
  appendOutcomeSyncPassError,
  appendRegistrationSyncPass,
  outcomeSyncPassJournalPath,
  OUTCOME_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/improve/outcome-sync-pass-journal.js';
import type { BacklogOutcomeSync } from '../src/core/improve/backlog-sync.js';
import type { OutcomeObservationSync } from '../src/core/improve/observe-sync.js';
import type { ImproveMeasureSync } from '../src/core/improve/measure-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-outcome-sync-journal-'));
  journalPath = join(dir, 'metrics', 'improve-outcome-syncs.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function registration(over: Partial<BacklogOutcomeSync> = {}): BacklogOutcomeSync {
  return { intact: true, reasons: [], registered: 0, appended: 0, ...over };
}

function observation(over: Partial<OutcomeObservationSync> = {}): OutcomeObservationSync {
  return {
    intact: true, reasons: [], proposals: 0, matched: 0, appended: 0,
    merged: 0, reverted: 0, brokeMaster: 0, revertLedger: 'missing',
    redMasterLedger: 'missing', rekeyed: 0, ...over,
  };
}

function measurement(over: Partial<ImproveMeasureSync> = {}): ImproveMeasureSync {
  return {
    intact: true, reasons: [], measured: 0, appended: 0, looked: 0,
    skipped: { noCheckout: 0, closed: 0, current: 0, failed: 0 }, ...over,
  };
}

async function rows(): Promise<Array<Record<string, unknown>>> {
  return (await readFile(journalPath, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('appendRegistrationSyncPass', () => {
  it('journals a healthy pass as an ok row with tallies and empty signals', async () => {
    appendRegistrationSyncPass(registration({ registered: 2, appended: 4 }), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-01T10:00:00.000Z', sync: 'registration', state: 'ok',
      signals: [], intact: true, appended: 4,
    });
    expect(row!['detail']).toContain('registered=2');
    expect(row!['detail']).toContain('appended=4');
  });

  it('classifies a broken ledger read as ledger-unreadable', async () => {
    appendRegistrationSyncPass(registration({ intact: false, reasons: ['digest mismatch at row 7'] }), { journalPath });
    const [row] = await rows();
    expect(row!['state']).toBe('degraded');
    expect(row!['signals']).toEqual(['ledger-unreadable']);
    expect(row!['intact']).toBe(false);
    expect(row!['detail']).toContain('intact=false');
    expect(row!['detail']).toContain('digest mismatch');
  });

  it('classifies the two recorded stop reasons', async () => {
    appendRegistrationSyncPass(registration({ reason: 'source-unavailable' }), { journalPath });
    appendRegistrationSyncPass(registration({ reason: 'append-failed', appended: 3 }), { journalPath });
    const [first, second] = await rows();
    expect(first!['signals']).toEqual(['source-unavailable']);
    expect(second!['signals']).toEqual(['append-failed']);
    expect(second!['state']).toBe('degraded');
    expect(second!['appended']).toBe(3);
  });
});

describe('appendObservationSyncPass', () => {
  it('journals tallies including revertLedger and rekeyed', async () => {
    appendObservationSyncPass(observation({
      proposals: 5, matched: 3, appended: 4, merged: 2, reverted: 1, rekeyed: 1, revertLedger: 'read',
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ sync: 'observation', state: 'ok', signals: [] });
    expect(row!['detail']).toContain('proposals=5');
    expect(row!['detail']).toContain('revertLedger=read');
    expect(row!['detail']).toContain('rekeyed=1');
  });

  it('signals revert-ledger-unreadable only for unreadable, never missing', async () => {
    appendObservationSyncPass(observation({ revertLedger: 'unreadable' }), { journalPath });
    appendObservationSyncPass(observation({ revertLedger: 'missing' }), { journalPath });
    const [first, second] = await rows();
    expect(first!['signals']).toEqual(['revert-ledger-unreadable']);
    expect(first!['state']).toBe('degraded');
    expect(second!['signals']).toEqual([]);
    expect(second!['state']).toBe('ok');
  });

  it('signals red-master-ledger-unreadable only for unreadable and journals the new tallies', async () => {
    appendObservationSyncPass(observation({
      appended: 3, merged: 1, reverted: 0, brokeMaster: 2,
      redMasterLedger: 'unreadable',
    }), { journalPath });
    appendObservationSyncPass(observation({ redMasterLedger: 'missing' }), { journalPath });
    appendObservationSyncPass(observation({ redMasterLedger: 'read' }), { journalPath });
    const [first, second, third] = await rows();
    expect(first!['signals']).toEqual(['red-master-ledger-unreadable']);
    expect(first!['state']).toBe('degraded');
    expect(first!['detail']).toContain('brokeMaster=2');
    expect(first!['detail']).toContain('redMasterLedger=unreadable');
    expect(second!['signals']).toEqual([]);
    expect(third!['signals']).toEqual([]);
  });

  it('combines shared and observation-specific signals', async () => {
    appendObservationSyncPass(observation({ intact: false, reasons: ['chain break'], revertLedger: 'unreadable' }), { journalPath });
    const [row] = await rows();
    expect(row!['signals']).toEqual(['ledger-unreadable', 'revert-ledger-unreadable']);
  });
});

describe('appendMeasurementSyncPass', () => {
  it('journals measured/looked/appended and the skip tallies in detail', async () => {
    appendMeasurementSyncPass(measurement({
      measured: 1, appended: 2, looked: 4,
      skipped: { noCheckout: 1, closed: 2, current: 0, failed: 1 },
    }), { journalPath });
    const [row] = await rows();
    expect(row).toMatchObject({ sync: 'measurement', state: 'ok', signals: [], intact: true, appended: 2 });
    expect(row!['detail']).toContain('measured=1');
    expect(row!['detail']).toContain('skipped.failed=1');
    expect(row!['detail']).toContain('skipped.noCheckout=1');
  });
});

describe('appendOutcomeSyncPassError', () => {
  it('journals an error row with null tallies and pass-error signal', async () => {
    appendOutcomeSyncPassError('measurement', 'measure exploded: gh timeout', { journalPath, now: new Date('2026-12-03T00:00:00.000Z') });
    const [row] = await rows();
    expect(row).toMatchObject({
      v: 1, at: '2026-12-03T00:00:00.000Z', sync: 'measurement',
      state: 'error', signals: ['pass-error'], intact: null, appended: null,
    });
    expect(row!['detail']).toContain('measure exploded');
  });

  it('scrubs and caps the error detail', async () => {
    appendOutcomeSyncPassError('registration', `boom ${'y'.repeat(600)}`, { journalPath });
    const [row] = await rows();
    expect((row!['detail'] as string).length).toBeLessThanOrEqual(400);
  });
});

describe('journal path and file handling [improve-outcome-sync-pass-journal]', () => {
  it('resolves the default journal path under the runs dir metrics/', () => {
    expect(outcomeSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', OUTCOME_SYNC_PASS_JOURNAL_RELATIVE));
    expect(OUTCOME_SYNC_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'improve-outcome-syncs.jsonl'));
  });

  it('creates the metrics directory on first pass', async () => {
    appendRegistrationSyncPass(registration(), { journalPath });
    expect((await readFile(journalPath, 'utf8')).trim().length).toBeGreaterThan(0);
  });

  it('appends rows across passes in order', async () => {
    appendRegistrationSyncPass(registration(), { journalPath, now: new Date('2026-12-01T10:00:00.000Z') });
    appendObservationSyncPass(observation(), { journalPath, now: new Date('2026-12-01T11:00:00.000Z') });
    appendMeasurementSyncPass(measurement(), { journalPath, now: new Date('2026-12-01T12:00:00.000Z') });
    const all = await rows();
    expect(all.map((r) => r['sync'])).toEqual(['registration', 'observation', 'measurement']);
  });
});
