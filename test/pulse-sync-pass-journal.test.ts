import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendPulseSyncPass,
  pulseSyncPassJournalPath,
  pulseSyncPassSignals,
  PULSE_SYNC_PASS_JOURNAL_RELATIVE,
} from '../src/core/integrations/pulse-sync-pass-journal.js';
import type { PulseSyncResult } from '../src/core/integrations/pulse-sync.js';

let dir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-pulse-journal-'));
  journalPath = join(dir, 'metrics', 'pulse-sync.jsonl');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function result(over: Partial<PulseSyncResult> = {}): PulseSyncResult {
  return {
    enabled: true,
    tickEmitted: true,
    commands: [],
    depEdgesShipped: 0,
    detail: 'pulse-sync: tick sent, 0/0 command(s) applied, 0 dep edge(s) shipped',
    ...over,
  };
}

function failedCommand(kind: 'assign_goal' | 'approve_proposal' | 'reject_proposal' | 'enroll_repo') {
  return { id: 'cmd-1', kind, outcome: 'failed' as const, detail: 'apply failed' };
}

describe('pulseSyncPassSignals', () => {
  it('returns no signals for a disabled or clean pass', () => {
    expect(pulseSyncPassSignals(result({ enabled: false }))).toEqual([]);
    expect(pulseSyncPassSignals(result())).toEqual([]);
    expect(pulseSyncPassSignals(result({
      commands: [{ id: 'c1', kind: 'assign_goal', outcome: 'done', detail: 'goal planned' }],
    }))).toEqual([]);
  });

  it('returns no signals for deliberate holds: KILL and abort details', () => {
    for (const detail of [
      'pulse-sync blocked by global KILL',
      'pulse-sync blocked by global KILL during command sync',
      'pulse-sync aborted before remote effect',
      'pulse-sync aborted after tick export',
      'pulse-sync aborted during command sync',
      'pulse-sync aborted during dependency shipping',
      'pulse-sync blocked by global KILL during dependency shipping',
    ]) {
      expect(pulseSyncPassSignals(result({ tickEmitted: false, detail }))).toEqual([]);
    }
  });

  it('classifies an outward-mutation authority refusal as authority-block', () => {
    for (const detail of [
      'pulse-sync blocked: outward mutation authority fence was lost',
      'pulse-sync blocked: outward mutation authority unavailable',
    ]) {
      expect(pulseSyncPassSignals(result({ tickEmitted: false, detail }))).toEqual(['authority-block']);
    }
  });

  it('classifies the catch-all as sync-error', () => {
    expect(pulseSyncPassSignals(result({
      tickEmitted: false,
      detail: 'pulse-sync: unexpected error (no-op)',
    }))).toEqual(['sync-error']);
  });

  it('classifies a skipped tick export on an unheld pass as tick-export', () => {
    expect(pulseSyncPassSignals(result({
      tickEmitted: false,
      detail: 'pulse-sync: tick skipped, 0/0 command(s) applied, 0 dep edge(s) shipped',
    }))).toEqual(['tick-export']);
  });

  it('emits one command signal per distinct failed kind, sorted', () => {
    const signals = pulseSyncPassSignals(result({
      commands: [
        failedCommand('enroll_repo'),
        { id: 'c2', kind: 'approve_proposal', outcome: 'done', detail: 'ok' },
        failedCommand('assign_goal'),
        failedCommand('enroll_repo'),
        { id: 'c5', kind: 'reject_proposal', outcome: 'skipped', detail: 'claimed elsewhere' },
      ],
    }));
    expect(signals).toEqual(['command:assign_goal', 'command:enroll_repo']);
  });

  it('combines a pass-level signal with command failures', () => {
    const signals = pulseSyncPassSignals(result({
      tickEmitted: false,
      detail: 'pulse-sync: tick skipped, 1/2 command(s) applied, 0 dep edge(s) shipped',
      commands: [failedCommand('approve_proposal')],
    }));
    expect(signals).toEqual(['tick-export', 'command:approve_proposal']);
  });
});

describe('appendPulseSyncPass', () => {
  it('writes nothing for a clean or held pass', async () => {
    appendPulseSyncPass(result(), { journalPath });
    appendPulseSyncPass(result({ enabled: false }), { journalPath });
    appendPulseSyncPass(result({ tickEmitted: false, detail: 'pulse-sync blocked by global KILL' }), { journalPath });
    await expect(readFile(journalPath, 'utf8')).rejects.toThrow();
  });

  it('appends one bounded row per adverse pass', async () => {
    const at = new Date('2026-12-01T10:00:00.000Z');
    appendPulseSyncPass(result({
      tickEmitted: false,
      detail: 'pulse-sync: tick skipped, 0/0 command(s) applied, 0 dep edge(s) shipped',
    }), { journalPath, now: at });
    appendPulseSyncPass(result({
      commands: [failedCommand('assign_goal')],
    }), { journalPath, now: new Date('2026-12-02T10:00:00.000Z') });
    const lines = (await readFile(journalPath, 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(first).toMatchObject({ v: 1, at: '2026-12-01T10:00:00.000Z', signals: ['tick-export'] });
    const second = JSON.parse(lines[1]!) as Record<string, unknown>;
    expect(second['signals']).toEqual(['command:assign_goal']);
  });

  it('scrubs and caps the recorded detail', async () => {
    appendPulseSyncPass(result({
      tickEmitted: false,
      detail: `pulse-sync: tick skipped ${'x'.repeat(500)}`,
    }), { journalPath });
    const row = JSON.parse((await readFile(journalPath, 'utf8')).trim()) as { detail: string };
    expect(row.detail.length).toBeLessThanOrEqual(300);
  });

  it('resolves the default journal path under the runs dir metrics/', () => {
    expect(pulseSyncPassJournalPath('/tmp/runs')).toBe(join('/tmp/runs', PULSE_SYNC_PASS_JOURNAL_RELATIVE));
    expect(PULSE_SYNC_PASS_JOURNAL_RELATIVE).toBe(join('metrics', 'pulse-sync.jsonl'));
  });

  it('creates the metrics directory on first adverse pass', async () => {
    appendPulseSyncPass(result({ tickEmitted: false, detail: 'pulse-sync: tick skipped, 0/0 command(s) applied, 0 dep edge(s) shipped' }), { journalPath });
    expect((await readFile(journalPath, 'utf8')).trim().length).toBeGreaterThan(0);
  });
});
