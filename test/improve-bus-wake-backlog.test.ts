import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enqueueBusWake } from '../src/core/fleet/bus-wake-queue.js';
import {
  BUS_WAKE_BACKLOG_MAX_ITEMS,
  BUS_WAKE_MIN_DAMAGED_ROWS,
  busWakeBacklogItems,
  foldBusWakeCells,
} from '../src/core/improve/bus-wake-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

let root: string;
let queueFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'bus-wake-backlog-'));
  queueFile = join(root, 'bus', 'wake-queue.jsonl');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Enqueue `count` real wake hints through the production writer. */
function writeWakes(count: number): void {
  for (let i = 0; i < count; i += 1) {
    expect(enqueueBusWake(
      { kind: 'bus.send', id: `wake-${i}`, from: 'agent:atlas', to: 'agent:nova' },
      { root },
    )).toBe('queued');
  }
}

/** Append `count` complete malformed lines — damaged evidence the tail read must skip. */
function writeDamaged(count: number): void {
  const lines = [
    'this is not json',
    '{"kind":"bogus","id":"x"}',
    '{"kind":"bus.send","id":"x","from":"a","to":"b","at":-1}',
  ];
  appendFileSync(queueFile, `${lines.slice(0, count).join('\n')}\n`, 'utf8');
}

const REPO = 'ashlrai/phantom';

describe('foldBusWakeCells', () => {
  it('emits the unreadable cell on a custody failure and nothing else', () => {
    expect(foldBusWakeCells({
      state: 'unreadable', wakes: [], matched: null, truncated: null, skipped: null,
    })).toEqual([{ kind: 'unreadable' }]);
  });

  it('emits the damaged cell only at the corrupt-row bar on an ok read', () => {
    const base = { state: 'ok' as const, wakes: [], truncated: false };
    expect(foldBusWakeCells({ ...base, matched: 10, skipped: BUS_WAKE_MIN_DAMAGED_ROWS - 1 }))
      .toEqual([]);
    expect(foldBusWakeCells({ ...base, matched: 10, skipped: BUS_WAKE_MIN_DAMAGED_ROWS }))
      .toEqual([{ kind: 'damaged', skipped: BUS_WAKE_MIN_DAMAGED_ROWS, matched: 10, truncated: false }]);
    expect(foldBusWakeCells({ ...base, matched: 10, skipped: BUS_WAKE_MIN_DAMAGED_ROWS, truncated: true })[0])
      .toMatchObject({ kind: 'damaged', truncated: true });
  });

  it('emits nothing for a verified-missing queue or an ok read below the bar', () => {
    expect(foldBusWakeCells({
      state: 'missing', wakes: [], matched: 0, truncated: false, skipped: 0,
    })).toEqual([]);
    expect(foldBusWakeCells({
      state: 'ok', wakes: [], matched: 4, truncated: false, skipped: 0,
    })).toEqual([]);
  });
});

describe('busWakeBacklogItems', () => {
  it('emits a grounded damaged item when the retained tail holds corrupt rows', async () => {
    writeWakes(4);
    writeDamaged(BUS_WAKE_MIN_DAMAGED_ROWS);
    const items = await busWakeBacklogItems({ repo: REPO, runsRoot: root });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toMatch(/^buswake-damaged-[0-9a-f]{16}$/);
    expect(item).toMatchObject({ area: 'agent-bus', priority: 3, repo: REPO });
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.title).toContain(String(BUS_WAKE_MIN_DAMAGED_ROWS));
    expect(item.prompt).toContain('wake-queue.jsonl');
    expect(item.prompt).toContain('enqueueBusWake');
    expect(item.prompt).toContain('readBusWakes');
    expect(item.prompt).toContain('no-change');
    // Ids are stable across refreshes: same evidence derives the same id.
    const again = await busWakeBacklogItems({ repo: REPO, runsRoot: root });
    expect(again.map((i) => i.id)).toEqual(items.map((i) => i.id));
  });

  it('emits nothing below the damage bar, for a missing queue, or a foreign repository', async () => {
    // Verified-missing queue: no bus/ directory at all.
    expect(await busWakeBacklogItems({ repo: REPO, runsRoot: root })).toEqual([]);

    // Two damaged rows stay under the bar.
    writeWakes(2);
    writeDamaged(BUS_WAKE_MIN_DAMAGED_ROWS - 1);
    expect(await busWakeBacklogItems({ repo: REPO, runsRoot: root })).toEqual([]);

    // A clean queue emits nothing.
    rmSync(queueFile, { force: true });
    rmSync(join(root, 'bus'), { recursive: true, force: true });
    writeWakes(6);
    expect(await busWakeBacklogItems({ repo: REPO, runsRoot: root })).toEqual([]);

    // Another repository never inherits this install's bus evidence.
    writeDamaged(BUS_WAKE_MIN_DAMAGED_ROWS);
    expect(await busWakeBacklogItems({ repo: 'ashlrai/lexicon', runsRoot: root })).toEqual([]);
    expect(await busWakeBacklogItems({ repo: '', runsRoot: root })).toEqual([]);
  });

  it('emits one degraded item when the queue fails custody checks', async () => {
    writeWakes(2);
    if (process.platform !== 'win32') chmodSync(queueFile, 0o644);
    const items = await busWakeBacklogItems({ repo: REPO, runsRoot: root });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'buswake-queue-unreadable', area: 'agent-bus', priority: 3, repo: REPO,
    });
    expect(items[0]!.prompt).toContain('unreadable');
    expect(items[0]!.prompt).toContain('wake-queue.jsonl');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('honours the item limit and stays total on a throwing read', async () => {
    const limited = await busWakeBacklogItems({
      repo: REPO,
      limit: 1,
      readWakes: () => ({
        state: 'ok', wakes: [], matched: 9, truncated: false,
        skipped: BUS_WAKE_MIN_DAMAGED_ROWS,
      }),
    });
    expect(limited).toHaveLength(1);
    expect(limited.length).toBeLessThanOrEqual(BUS_WAKE_BACKLOG_MAX_ITEMS);

    const threw = await busWakeBacklogItems({
      repo: REPO,
      readWakes: () => { throw new Error('boom'); },
    });
    expect(threw).toEqual([]);

    mkdirSync(join(root, 'bus'), { recursive: true, mode: 0o700 });
    writeFileSync(queueFile, '{}\n', { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(queueFile, 0o644);
    const unreadableLimited = await busWakeBacklogItems({ repo: REPO, runsRoot: root, limit: 0 });
    expect(unreadableLimited).toHaveLength(1);
  });
});
