import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PULSE_SYNC_MIN_DAYS,
  PULSE_SYNC_MIN_PASSES,
  PULSE_SYNC_WINDOW_HOURS,
  foldPulseSyncPasses,
  pulseSyncBacklogItems,
  pulseSyncCells,
} from '../src/core/improve/pulse-sync-backlog.js';
import type { PulseSyncPassRow } from '../src/core/improve/pulse-sync-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const WINDOW_MS = PULSE_SYNC_WINDOW_HOURS * HOUR;
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';
let journalPath = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-pulse-backlog-'));
  runsDir = join(home, 'runs');
  journalPath = join(runsDir, 'metrics', 'pulse-sync.jsonl');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One adverse pass row in the writer's {v:1, at, signals[], detail} shape. */
function passRow(spec: { atMs?: number; signals?: string[]; detail?: string | null } = {}): PulseSyncPassRow {
  return {
    atMs: spec.atMs ?? NOW_MS,
    signals: spec.signals ?? ['tick-export'],
    detail: spec.detail === undefined ? 'pulse-sync: tick skipped, 0/0 command(s) applied, 0 dep edge(s) shipped' : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; atMs?: number; detail?: string | null } = {}): PulseSyncPassRow[] {
  const rows = opts.rows ?? PULSE_SYNC_MIN_PASSES;
  const days = opts.days ?? PULSE_SYNC_MIN_DAYS;
  const base = opts.atMs ?? NOW_MS;
  const out: PulseSyncPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: base - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: opts.detail === undefined ? `detail for ${signal} ${i}` : opts.detail,
    }));
  }
  return out;
}

/** Write raw journal lines (objects serialized) to the metrics path. */
async function writeJournal(lines: readonly unknown[]): Promise<void> {
  await mkdir(dirname(journalPath), { recursive: true });
  await writeFile(journalPath, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8');
}

/** A writer-shaped row object for journal files. */
function journalRow(spec: { at?: string; signals?: string[]; detail?: string } = {}): Record<string, unknown> {
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    signals: spec.signals ?? ['tick-export'],
    detail: spec.detail ?? 'pulse-sync: tick skipped, 0/0 command(s) applied, 0 dep edge(s) shipped',
  };
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('foldPulseSyncPasses', () => {
  it('folds adverse rows per signal inside the window', () => {
    const rows = [
      ...signalSeries('tick-export', { rows: 3, days: 2 }),
      passRow({ atMs: NOW_MS - HOUR, signals: ['command:assign_goal'] }),
      // Out of window — normal aging counts nowhere.
      passRow({ atMs: NOW_MS - WINDOW_MS - DAY, signals: ['tick-export'] }),
      // Future beyond skew — not evidence.
      passRow({ atMs: NOW_MS + 2 * HOUR, signals: ['tick-export'] }),
    ];
    const fold = foldPulseSyncPasses(rows, NOW_MS, WINDOW_MS);
    expect(fold.rows).toBe(4);
    expect(fold.outOfWindow).toBe(2);
    const tick = fold.signals.get('tick-export');
    expect(tick).toBeDefined();
    expect(tick!.rows).toBe(3);
    expect(tick!.days.size).toBe(2);
    const cmd = fold.signals.get('command:assign_goal');
    expect(cmd!.rows).toBe(1);
  });

  it('counts each signal once per row even when duplicated', () => {
    const fold = foldPulseSyncPasses([
      passRow({ signals: ['tick-export', 'tick-export', 'command:x'] }),
    ], NOW_MS, WINDOW_MS);
    expect(fold.signals.get('tick-export')!.rows).toBe(1);
    expect(fold.signals.get('command:x')!.rows).toBe(1);
  });
});

describe('pulseSyncCells', () => {
  it('requires the recurring bars: rows across distinct UTC days', () => {
    const oneDay = foldPulseSyncPasses(signalSeries('tick-export', { rows: 5, days: 1 }), NOW_MS, WINDOW_MS);
    expect(pulseSyncCells(oneDay)).toEqual([]);
    const tooFew = foldPulseSyncPasses(signalSeries('tick-export', { rows: PULSE_SYNC_MIN_PASSES - 1, days: 3 }), NOW_MS, WINDOW_MS);
    expect(pulseSyncCells(tooFew)).toEqual([]);
    const recurring = foldPulseSyncPasses(signalSeries('tick-export', { rows: PULSE_SYNC_MIN_PASSES, days: PULSE_SYNC_MIN_DAYS }), NOW_MS, WINDOW_MS);
    expect(pulseSyncCells(recurring)).toHaveLength(1);
  });
});

describe('pulseSyncBacklogItems', () => {
  it('emits nothing when the journal is missing — a clean empty source', async () => {
    expect(await pulseSyncBacklogItems(base())).toEqual([]);
  });

  it('emits the degraded-source item when the journal exists but cannot be read', async () => {
    await mkdir(journalPath, { recursive: true }); // a directory where the file should be
    const items = await pulseSyncBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('cannot be read');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits one item per recurring signal with stable ids', async () => {
    const rows = [
      ...signalSeries('tick-export', { rows: 3, days: 2 }).map((r) => journalRow({ at: iso(r.atMs), signals: r.signals, detail: r.detail ?? undefined })),
      ...signalSeries('command:assign_goal', { rows: 3, days: 2 }).map((r) => journalRow({ at: iso(r.atMs), signals: r.signals, detail: r.detail ?? undefined })),
    ];
    await writeJournal(rows);
    const items = await pulseSyncBacklogItems(base());
    expect(items).toHaveLength(2);
    const bySignal = new Map(items.map((i) => [i.title, i]));
    expect([...bySignal.keys()].some((t) => t.includes('tick-span export'))).toBe(true);
    expect([...bySignal.keys()].some((t) => t.includes('assign_goal'))).toBe(true);
    for (const item of items) {
      expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'pulse-sync' });
      expect(item.id).toMatch(/^pulse-sync-[0-9a-f]{16}$/);
      expect(validBacklogItem(item)).not.toBeNull();
      expect(item.prompt).toContain('pulse-sync.jsonl');
      expect(item.prompt).toContain('no-change');
    }
    // Stable ids across refreshes.
    const again = await pulseSyncBacklogItems(base());
    expect(again.map((i) => i.id).sort()).toEqual(items.map((i) => i.id).sort());
  });

  it('stays quiet below the recurring bars', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS), signals: ['tick-export'] }),
      journalRow({ at: iso(NOW_MS - DAY), signals: ['tick-export'] }),
      // Two rows is below PULSE_SYNC_MIN_PASSES even across two days.
    ]);
    expect(await pulseSyncBacklogItems(base())).toEqual([]);
  });

  it('ignores rows outside the window and malformed lines', async () => {
    await writeJournal([
      journalRow({ at: iso(NOW_MS - WINDOW_MS - 2 * DAY), signals: ['tick-export'] }),
      journalRow({ at: iso(NOW_MS - DAY), signals: ['tick-export'] }),
      journalRow({ at: iso(NOW_MS - 2 * DAY), signals: ['tick-export'] }),
      '{not json',
      JSON.stringify({ v: 2, at: iso(NOW_MS), signals: ['tick-export'] }),
      JSON.stringify({ v: 1, at: 'not-a-date', signals: ['tick-export'] }),
    ]);
    const items = await pulseSyncBacklogItems(base());
    // Only the two in-window rows remain — below the bar, so quiet.
    expect(items).toEqual([]);
  });

  it('emits only for the fleet repository', async () => {
    await writeJournal(signalSeries('tick-export', { rows: 3, days: 2 }).map((r) =>
      journalRow({ at: iso(r.atMs), signals: r.signals })));
    expect(await pulseSyncBacklogItems(base({ repo: 'someone/else' }))).toEqual([]);
    expect(await pulseSyncBacklogItems(base({ repo: '' }))).toEqual([]);
    expect(await pulseSyncBacklogItems(base({ repo: 'phantom' }))).toHaveLength(1);
  });

  it('honors the item limit', async () => {
    const signals = ['tick-export', 'authority-block', 'sync-error', 'command:assign_goal', 'command:enroll_repo', 'command:reject_goal', 'command:approve_proposal'];
    const rows = signals.flatMap((s) =>
      signalSeries(s, { rows: 3, days: 2 }).map((r) => journalRow({ at: iso(r.atMs), signals: [s] })));
    await writeJournal(rows);
    const items = await pulseSyncBacklogItems(base({ limit: 2 }));
    expect(items).toHaveLength(2);
    const capped = await pulseSyncBacklogItems(base({ limit: 100 }));
    expect(capped.length).toBeLessThanOrEqual(12);
  });
});
