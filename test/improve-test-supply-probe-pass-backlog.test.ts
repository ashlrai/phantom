import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TEST_SUPPLY_PROBE_MIN_DAYS,
  TEST_SUPPLY_PROBE_MIN_PASSES,
  testSupplyProbePassBacklogItems,
} from '../src/core/improve/test-supply-probe-pass-backlog.js';
import {
  appendTestSupplyProbePass,
  appendTestSupplyProbePassError,
  testSupplyProbePassJournalPath,
} from '../src/core/improve/test-supply-probe-pass-journal.js';
import type { TestSupplyProbeResult } from '../src/core/driver/test-supply-probe.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

let dir = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'phm-test-supply-backlog-'));
  runsDir = join(dir, 'runs');
  journalPath = testSupplyProbePassJournalPath(runsDir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NOW = new Date('2026-12-10T12:00:00.000Z');

function probed(): TestSupplyProbeResult {
  return {
    state: 'probed', root: '/checkout',
    supply: {
      filesScanned: 100, filesSkipped: 0, cases: 900, todos: 0, todoFiles: 0,
      truncatedFiles: false, truncatedBytes: false, queueState: 'read',
      batches: 0, withheldBelowMinimum: 0, withheldAlreadyQueued: 0,
      droppedAlreadyKnown: 0, droppedFileBusy: 0, droppedInvalidInput: 0, queueIds: 0,
    },
  };
}

const base = () => ({ repo: 'ashlrai/phantom', runsDir, journalPath, now: NOW });

async function writeRaw(lines: string[]): Promise<void> {
  await mkdir(join(runsDir, 'metrics'), { recursive: true });
  await writeFile(journalPath, lines.join('\n') + '\n');
}

describe('testSupplyProbePassBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    // A directory at the journal path reads as non-file/degraded.
    await mkdir(journalPath, { recursive: true });
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('test-supply-probe-journal-');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits nothing for other repositories — the journal describes this install only', async () => {
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-09T10:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-08T10:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-07T10:00:00.000Z') });
    expect(await testSupplyProbePassBacklogItems({ ...base(), repo: 'ashlrai/lexicon' })).toEqual([]);
  });

  it('emits a pass-error item once the signal recurs across days and stays current', async () => {
    // Three adverse rows across three UTC days, all inside the recency bound.
    appendTestSupplyProbePassError('spawn died', { journalPath, now: new Date('2026-12-10T08:00:00.000Z') });
    appendTestSupplyProbePassError('spawn died', { journalPath, now: new Date('2026-12-09T08:00:00.000Z') });
    appendTestSupplyProbePassError('spawn died', { journalPath, now: new Date('2026-12-08T08:00:00.000Z') });
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toContain('test-supply-probe-pass-error-');
    expect(item.title).toContain('failing');
    expect(item.prompt).toContain('pass-error');
    expect(item.prompt).toContain('spawn died');
    expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays silent below the recurring bar — too few rows or a single day', async () => {
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-09T08:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-09T09:00:00.000Z') });
    // Two rows, one day — under both bars.
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);

    await rm(journalPath, { force: true });
    // Enough rows but all on one UTC day.
    for (const h of [8, 9, 10]) {
      appendTestSupplyProbePassError('boom', { journalPath, now: new Date(`2026-12-09T${String(h).padStart(2, '0')}:00:00.000Z`) });
    }
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
    expect(TEST_SUPPLY_PROBE_MIN_PASSES).toBeGreaterThanOrEqual(3);
    expect(TEST_SUPPLY_PROBE_MIN_DAYS).toBeGreaterThanOrEqual(2);
  });

  it('suppresses a signal a clean pass has superseded — recovery is not a backlog item', async () => {
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-09T08:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-08T08:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-07T08:00:00.000Z') });
    // A healthy scan lands after the last failure — the condition recovered.
    appendTestSupplyProbePass(probed(), { journalPath, now: new Date('2026-12-10T08:00:00.000Z') });
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
  });

  it('suppresses a signal gone stale — last sighting outside the recency bound', async () => {
    // Adverse rows recur across days but all ended 3 days ago (>24h bound).
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-07T08:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-06T08:00:00.000Z') });
    appendTestSupplyProbePassError('boom', { journalPath, now: new Date('2026-12-05T08:00:00.000Z') });
    appendTestSupplyProbePass(probed(), { journalPath, now: new Date('2026-12-04T08:00:00.000Z') });
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
  });

  it('emits a src-queue item naming the queue read verdict', async () => {
    // Write rows directly — the append path validates supply shape.
    const row = (at: string) => JSON.stringify({
      v: 1, at, state: 'degraded', scanned: true,
      signals: ['src-queue-too-large'], detail: 'files=10 queue=too-large',
      supply: {
        filesScanned: 10, filesSkipped: 0, cases: 50, todos: 0, todoFiles: 0,
        truncatedFiles: false, truncatedBytes: false, queueState: 'too-large',
      },
    });
    await writeRaw([
      row('2026-12-10T08:00:00.000Z'),
      row('2026-12-09T08:00:00.000Z'),
      row('2026-12-08T08:00:00.000Z'),
    ]);
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('test-supply-probe-src-queue-too-large-');
    expect(items[0]!.prompt).toContain('too-large');
    expect(items[0]!.prompt).toContain('1 MiB');
  });

  it('emits a src-candidates item naming the journal read verdict', async () => {
    const row = (at: string) => JSON.stringify({
      v: 1, at, state: 'degraded', scanned: true,
      signals: ['src-candidates-too-large'], detail: 'jState=too-large jCand=0',
      supply: {
        filesScanned: 10, filesSkipped: 0, cases: 50, todos: 0, todoFiles: 0,
        truncatedFiles: false, truncatedBytes: false, queueState: 'read',
        journalState: 'too-large', journalCandidates: 0, journalIgnored: 0,
      },
    });
    await writeRaw([
      row('2026-12-10T08:00:00.000Z'),
      row('2026-12-09T08:00:00.000Z'),
      row('2026-12-08T08:00:00.000Z'),
    ]);
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('test-supply-probe-src-candidates-too-large-');
    expect(items[0]!.prompt).toContain('too-large');
    expect(items[0]!.prompt).toContain('test-supply-candidates.jsonl');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits a scan-truncated item when the inventory keeps hitting its bounds', async () => {
    const row = (at: string) => JSON.stringify({
      v: 1, at, state: 'degraded', scanned: true,
      signals: ['scan-truncated'], detail: 'files=32768 tFiles=1',
      supply: {
        filesScanned: 32768, filesSkipped: 0, cases: 1, todos: 0, todoFiles: 0,
        truncatedFiles: true, truncatedBytes: false, queueState: 'read', batches: 0,
      },
    });
    await writeRaw([row('2026-12-10T08:00:00.000Z'), row('2026-12-09T08:00:00.000Z'), row('2026-12-08T08:00:00.000Z')]);
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('test-supply-probe-scan-truncated-');
    expect(items[0]!.prompt).toContain('truncated');
  });

  it('emits an apply item naming the armed apply verdict', async () => {
    const row = (at: string, applyState: string) => JSON.stringify({
      v: 1, at, state: 'degraded', scanned: true,
      signals: [`apply-${applyState}`], detail: `aState=${applyState}`,
      supply: {
        filesScanned: 10, filesSkipped: 0, cases: 50, todos: 4, todoFiles: 1,
        truncatedFiles: false, truncatedBytes: false, queueState: 'read',
        batches: 1, applyState,
      },
    });
    await writeRaw([
      row('2026-12-10T08:00:00.000Z', 'failed'),
      row('2026-12-09T08:00:00.000Z', 'failed'),
      row('2026-12-08T08:00:00.000Z', 'failed'),
    ]);
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('test-supply-probe-apply-failed-');
    expect(items[0]!.prompt).toContain('testSupplyApply');
    expect(items[0]!.prompt).toContain('restockTestQueue');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('counts malformed rows as skipped, never guessed', async () => {
    await writeRaw([
      '{"v":1,"at":"2026-12-10T08:00:00.000Z","state":"ok","scanned":false,"signals":[],"detail":"fresh"}',
      'not json at all',
      '{"v":2,"at":"2026-12-10T08:00:00.000Z"}',
      '{"v":1,"at":"not-a-date","state":"ok","scanned":false,"signals":[]}',
    ]);
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
  });

  it('rotating failure modes each stay reportable while they keep occurring', async () => {
    // pass-error on day 1-2, src-queue-unreadable on day 3 — both recur
    // across the window and neither is silenced by the other.
    const err = (at: string) => JSON.stringify({ v: 1, at, state: 'error', scanned: false, signals: ['pass-error'], detail: 'x' });
    const q = (at: string) => JSON.stringify({
      v: 1, at, state: 'degraded', scanned: true, signals: ['src-queue-unreadable'], detail: 'queue=unreadable',
      supply: { filesScanned: 1, filesSkipped: 0, cases: 1, todos: 0, todoFiles: 0, truncatedFiles: false, truncatedBytes: false, queueState: 'unreadable' },
    });
    await writeRaw([err('2026-12-10T08:00:00.000Z'), q('2026-12-10T09:00:00.000Z'), err('2026-12-09T08:00:00.000Z'), q('2026-12-08T08:00:00.000Z')]);
    // err: 2 rows / 2 days — under MIN_PASSES; q: 2 rows / 2 days — under MIN_PASSES too.
    expect(await testSupplyProbePassBacklogItems(base())).toEqual([]);
    // Bump each to the bar.
    await writeRaw([err('2026-12-10T08:00:00.000Z'), q('2026-12-10T09:00:00.000Z'), err('2026-12-09T08:00:00.000Z'), q('2026-12-09T09:00:00.000Z'), err('2026-12-08T08:00:00.000Z'), q('2026-12-08T09:00:00.000Z')]);
    const items = await testSupplyProbePassBacklogItems(base());
    expect(items).toHaveLength(2);
    const ids = items.map((i) => i.id).join('\n');
    expect(ids).toContain('test-supply-probe-pass-error-');
    expect(ids).toContain('test-supply-probe-src-queue-unreadable-');
  });
});
