import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fleetLaneEmptyNotes } from '../src/core/fleet/lane-empty-notes.js';

const NOW = Date.parse('2026-12-19T12:00:00Z');
let dir: string;

const finish = (job: string, lane: string, ts = '2026-12-19T11:00:00Z'): string =>
  JSON.stringify({ event: 'finish', job, lane, empty: true, ts });

function seed(rows: string[], logs: Record<string, string> = {}): void {
  mkdirSync(join(dir, 'metrics'), { recursive: true });
  writeFileSync(join(dir, 'metrics/jobs.jsonl'), `${rows.join('\n')}\n`);
  for (const [job, text] of Object.entries(logs)) writeFileSync(join(dir, `${job}.log`), text);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lane-empty-notes-'));
  // Keep the worktree notes lookup inside the scratch dir.
  vi.stubEnv('ASHLR_WT_DIR', join(dir, 'wt'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('fleetLaneEmptyNotes', () => {
  it('names each lane\'s top empty reason with its count', async () => {
    seed(
      [finish('A1', 'zai'), finish('A2', 'zai', '2026-12-19T11:01:00Z'), finish('B1', 'grok', '2026-12-19T11:02:00Z')],
      { 'A1': 'Nothing to change.', 'A2': 'No change needed.', 'B1': 'Out of usage.' },
    );
    const notes = await fleetLaneEmptyNotes(dir, NOW);
    expect(notes.get('zai')).toBe('top empty reason: no-change-needed (2 of 2 empty jobs)');
    expect(notes.get('grok')).toBe('top empty reason: usage-out (1 of 1 empty job)');
  });

  it('leaves a lane with an unrecognised reason without a note', async () => {
    seed([finish('C1', 'agy')], { 'C1': 'zzz\n' });
    expect((await fleetLaneEmptyNotes(dir, NOW)).has('agy')).toBe(false);
  });

  it('ignores empty finishes older than 24 hours', async () => {
    seed([finish('D1', 'zai', '2026-12-17T11:00:00Z')], { 'D1': 'No change needed.' });
    expect((await fleetLaneEmptyNotes(dir, NOW)).size).toBe(0);
  });

  it('returns no notes when the ledger is missing', async () => {
    expect((await fleetLaneEmptyNotes(join(dir, 'absent'), NOW)).size).toBe(0);
  });
});
