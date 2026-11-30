import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS,
  DISCOVERY_CADENCE_SILENCE_HOURS,
  discoveryCadenceBacklogItems,
} from '../src/core/improve/discovery-cadence-backlog.js';
import { discoveryPassJournalPath } from '../src/core/improve/discovery-pass-journal.js';
import { autoDiscover, resetAutoDiscoverForTests } from '../src/core/improve/discover.js';
import { updateCloudBudget } from '../src/core/cloud/store.js';
import { readUserBacklogItems } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'phm-disc-cad-'));
  journalPath = discoveryPassJournalPath(runsDir);
});

afterEach(async () => {
  await rm(runsDir, { recursive: true, force: true });
});

async function writeJournal(rows: readonly unknown[]): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true });
  await writeFile(journalPath, rows.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
}

/** One pass row in the writer's {v:1, at, added, errors[]} shape. */
function passRow(atMs: number, added: number | null = 0): Record<string, unknown> {
  return { v: 1, at: iso(atMs), added, errors: [] };
}

/** The gates every call needs to reach the staleness verdict: enabled and unheld. */
function openGates() {
  return { enabled: () => true, held: () => false };
}

describe('discoveryCadenceBacklogItems', () => {
  it('emits nothing for a missing journal — no unattended pass may ever have completed', async () => {
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });

  it('emits nothing while the newest pass row is inside the silence bound', async () => {
    await writeJournal([
      passRow(NOW_MS - 30 * 24 * HOUR, 2),
      passRow(NOW_MS - 2 * HOUR, 1),
      passRow(NOW_MS - 3 * HOUR, 0),
    ]);
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });

  it('emits one stable item once the newest pass row ages past the bound', async () => {
    const staleAt = NOW_MS - (DISCOVERY_CADENCE_SILENCE_HOURS + 1) * HOUR;
    await writeJournal([passRow(staleAt, 3), passRow(NOW_MS - 20 * 24 * HOUR, 0)]);
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.area).toBe('improve-discovery');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(item.title.length).toBeLessThanOrEqual(200);
    expect(item.prompt).toContain('gone stale');
    expect(item.prompt).toContain('appendDiscoveryPass');
    // The id is a constant hash: a refresh while the stall holds re-derives it.
    const again = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS + HOUR), ...openGates() });
    expect(again.map((i) => i.id)).toEqual([item.id]);
    expect(DISCOVERY_CADENCE_BACKLOG_MAX_ITEMS).toBe(1);
  });

  it('suppresses the item when self-improvement is disabled — deliberate silence is not a stall', async () => {
    await writeJournal([passRow(NOW_MS - 30 * HOUR)]);
    const items = await discoveryCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS),
      enabled: () => false, held: () => false,
    });
    expect(items).toEqual([]);
  });

  it('suppresses the item while an unattended hold is active, sync or async', async () => {
    await writeJournal([passRow(NOW_MS - 30 * HOUR)]);
    for (const held of [() => true, async () => true]) {
      const items = await discoveryCadenceBacklogItems({
        repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS),
        enabled: () => true, held,
      });
      expect(items).toEqual([]);
    }
  });

  it('reads the real cloud budget for the enabled gate when none is injected', async () => {
    await writeJournal([passRow(NOW_MS - 30 * HOUR)]);
    // Default budget has selfImprove.enabled true; disabling it must silence the feed.
    updateCloudBudget({ selfImprove: { enabled: false } });
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), held: () => false });
    expect(items).toEqual([]);
    updateCloudBudget({ selfImprove: { enabled: true, repo: 'ashlrai/phantom' } });
    const enabled = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), held: () => false });
    expect(enabled).toHaveLength(1);
  });

  it('emits nothing for an unreadable or non-file journal — the sibling feed owns that signal', async () => {
    await mkdir(journalPath, { recursive: true });
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });

  it('emits nothing when no row carries a valid pass stamp', async () => {
    await writeJournal(['not json', '{"v":2,"at":"x"}', '{"v":1}', '{"v":1,"at":"not-a-date"}']);
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });

  it('treats future-dated rows as fresh, never as stall evidence', async () => {
    await writeJournal([passRow(NOW_MS + 48 * HOUR)]);
    const items = await discoveryCadenceBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });

  it('honours a custom silence bound', async () => {
    await writeJournal([passRow(NOW_MS - 2 * HOUR)]);
    const tight = await discoveryCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), silenceHours: 1, ...openGates(),
    });
    expect(tight).toHaveLength(1);
    const loose = await discoveryCadenceBacklogItems({
      repo: 'ashlrai/phantom', runsDir, now: new Date(NOW_MS), silenceHours: 3, ...openGates(),
    });
    expect(loose).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal([passRow(NOW_MS - 30 * HOUR)]);
    const items = await discoveryCadenceBacklogItems({ repo: 'someone/else', runsDir, now: new Date(NOW_MS), ...openGates() });
    expect(items).toEqual([]);
  });
});

describe('autoDiscover end-to-end cadence evidence', () => {
  let savedRunsDir: string | undefined;
  beforeEach(() => {
    savedRunsDir = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = runsDir;
    resetAutoDiscoverForTests();
    updateCloudBudget({ selfImprove: { enabled: true, repo: 'ashlrai/phantom' } });
  });
  afterEach(() => {
    if (savedRunsDir === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = savedRunsDir;
    resetAutoDiscoverForTests();
  });

  it('files the stale-journal item on the pass that finds it, then the fresh row it appends quiets the next pass', async () => {
    // A pass stalled for >12h before this one: the journal predates the bound.
    await writeJournal([passRow(NOW_MS - 30 * HOUR, 1)]);
    const ghFail = async () => ({ ok: false, stdout: '', stderr: 'HTTP 403' });
    const res = await autoDiscover({ gh: ghFail, proposals: [], now: () => new Date(NOW_MS), hasNext: () => false });
    expect(res.ran).toBe(true);
    const cadenceItems = readUserBacklogItems().filter((i) => i.id.startsWith('improve-discovery-') && i.area === 'improve-discovery');
    expect(cadenceItems.some((i) => i.title === 'Discovery pass journal has gone stale')).toBe(true);
    // The pass just journaled a fresh row; inside the empty cadence the next
    // due pass is 30min out and sees a fresh journal — no second item.
    const next = await autoDiscover({ gh: ghFail, proposals: [], now: () => new Date(NOW_MS + 31 * 60 * 1000), hasNext: () => false });
    expect(next.ran).toBe(true);
    const titles = readUserBacklogItems().filter((i) => i.title === 'Discovery pass journal has gone stale');
    expect(titles).toHaveLength(1);
  });
});
