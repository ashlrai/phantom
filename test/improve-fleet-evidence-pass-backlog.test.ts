import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fleetEvidencePassBacklogItems,
  FLEET_EVIDENCE_MIN_DAYS,
  FLEET_EVIDENCE_MIN_PASSES,
} from '../src/core/improve/fleet-evidence-pass-backlog.js';
import type { FleetEvidencePassRow } from '../src/core/improve/fleet-evidence-pass-backlog.js';
import type { FleetEvidenceSyncName } from '../src/core/improve/fleet-evidence-pass-journal.js';
import { fleetEvidencePassJournalRelative } from '../src/core/improve/fleet-evidence-pass-journal.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-fleet-evidence-backlog-'));
  runsDir = join(home, 'runs');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function journalPathFor(name: FleetEvidenceSyncName): string {
  return join(runsDir, fleetEvidencePassJournalRelative(name));
}

/** One pass row in the writer's {v:1, at, state, signals[], detail} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
} = {}): FleetEvidencePassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'state=read candidates=4 recorded=4') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): FleetEvidencePassRow[] {
  const rows = opts.rows ?? FLEET_EVIDENCE_MIN_PASSES;
  const days = opts.days ?? FLEET_EVIDENCE_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: FleetEvidencePassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({
      atMs: NOW_MS - newestAge - (i % days) * DAY - i * HOUR,
      signals: [signal],
      detail: `detail for ${signal} row ${i}`,
      state: signal === 'pass-error' ? 'error' : 'degraded',
    }));
  }
  // File order is append order — oldest first so the newest lands last.
  return out.reverse();
}

/** `count` healthy heartbeat rows, newest `newestAgeMs` before now. */
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): FleetEvidencePassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: FleetEvidencePassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'state=read candidates=4 recorded=4' }));
  }
  return out.reverse();
}

/** A writer-shaped row object for journal files. */
function journalRow(spec: {
  at?: string;
  state?: string;
  signals?: string[];
  detail?: string;
} = {}): Record<string, unknown> {
  const signals = spec.signals ?? [];
  return {
    v: 1,
    at: spec.at ?? iso(NOW_MS),
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'state=read candidates=4 recorded=4'),
  };
}

/** Write projected rows as journal lines under one sync's metrics path. */
async function writeJournal(name: FleetEvidenceSyncName, rows: readonly FleetEvidencePassRow[]): Promise<void> {
  const path = journalPathFor(name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map((r) => `${JSON.stringify(journalRow({
    at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
  }))}\n`).join(''), 'utf8');
}

/** Write raw journal lines (objects serialized) for one sync. */
async function writeRawJournal(name: FleetEvidenceSyncName, lines: readonly unknown[]): Promise<void> {
  const path = journalPathFor(name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.map((l) => `${JSON.stringify(l)}\n`).join(''), 'utf8');
}

const base = (over: Record<string, unknown> = {}) => ({
  repo: 'ashlrai/phantom',
  runsDir,
  homeDir: home,
  now: new Date(NOW_MS),
  ...over,
});

describe('fleetEvidencePassBacklogItems', () => {
  it('emits one item per recurring (sync, signal) with stable ids and metadata', async () => {
    await writeJournal('empty-tag-sync', [
      ...signalSeries('src-tags-unreadable', { rows: 3, days: 2 }),
      ...signalSeries('src-jobs-missing', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
    ]);
    await writeJournal('model-cap-sync', signalSeries('pass-error', { rows: 3, days: 2 }));
    const items = await fleetEvidencePassBacklogItems(base());
    expect(items).toHaveLength(3);
    const ids = items.map((i) => i.id);
    expect(ids.every((id) => id.startsWith('fleet-evidence-') && !id.startsWith('fleet-evidence-degraded'))).toBe(true);
    expect(new Set(ids).size).toBe(3);
    expect(items.every((i) => i.priority === 3 && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const areas = items.map((i) => i.area).sort();
    expect(areas).toEqual(['empty-tag-sync', 'empty-tag-sync', 'model-cap-sync']);

    const tags = items.find((i) => i.prompt.includes("keeps recording 'src-tags-unreadable'"))!;
    expect(tags.area).toBe('empty-tag-sync');
    expect(tags.prompt).toContain('improve-empty-tag-sync.jsonl');
    expect(tags.prompt).toContain('fleet-evidence-pass-journal.ts');
    expect(tags.prompt).toContain('empty-tags.jsonl');
    expect(tags.prompt).toContain('dupcheck');
    const passError = items.find((i) => i.prompt.includes("keeps recording 'pass-error'"))!;
    expect(passError.prompt).toContain('improve-model-cap-sync.jsonl');
    expect(passError.prompt).toContain('model-caps.json');
  });

  it('emits a model-cap-sync item for a recurring gated caps ledger', async () => {
    await writeJournal('model-cap-sync', signalSeries('src-caps-unreadable', { rows: 3, days: 2 }));
    const items = await fleetEvidencePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.area).toBe('model-cap-sync');
    expect(items[0]!.prompt).toContain('improve-model-cap-sync.jsonl');
    expect(items[0]!.prompt).toContain('model-caps.json');
    expect(items[0]!.prompt).toContain('pickModel');
    expect(items[0]!.title).toContain('model usage-cap fold');
  });

  it('keeps syncs independent — one clean pass never masks the other\'s recurring signal', async () => {
    // empty-tag-sync recovered: adverse rows superseded by a newer clean pass.
    await writeJournal('empty-tag-sync', [
      ...signalSeries('src-tags-not-file', { rows: 3, days: 2, newestAgeMs: 5 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }),
    ]);
    // model-cap-sync still failing.
    await writeJournal('model-cap-sync', signalSeries('src-jobs-unreadable', { rows: 3, days: 2 }));
    const items = await fleetEvidencePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.area).toBe('model-cap-sync');
    expect(items[0]!.prompt).toContain('improve-model-cap-sync.jsonl');
  });

  it('emits nothing below the bars, on missing journals, or for another repository', async () => {
    // Below the bars: two adverse rows on one UTC day.
    await writeJournal('model-cap-sync', signalSeries('src-jobs-missing', { rows: 2, days: 1 }));
    expect(await fleetEvidencePassBacklogItems(base())).toEqual([]);

    // All journals missing — no pass has ever been recorded.
    await rm(journalPathFor('model-cap-sync'), { force: true });
    expect(await fleetEvidencePassBacklogItems(base())).toEqual([]);

    // Another repository never inherits this install's evidence.
    await writeJournal('model-cap-sync', signalSeries('src-jobs-missing', { rows: 3, days: 2 }));
    expect(await fleetEvidencePassBacklogItems(base({ repo: 'ashlrai/other' }))).toEqual([]);
    expect(await fleetEvidencePassBacklogItems(base({ repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits the degraded-source item alone when a journal cannot be read', async () => {
    // A directory at the journal path reads as not-file/unreadable, never as evidence.
    await mkdir(journalPathFor('empty-tag-sync'), { recursive: true });
    const items = await fleetEvidencePassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('fleet-evidence-degraded-')).toBe(true);
    expect(items[0]!.prompt).toContain('cannot be read');
    expect(items[0]!.prompt).toContain('improve-empty-tag-sync.jsonl');
  });

  it('ages a signal out of currency once its last sighting passes the recency bound', async () => {
    await writeJournal('empty-tag-sync', [
      ...signalSeries('pass-error', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      ...okSeries({ rows: 3, newestAgeMs: HOUR }),
    ]);
    expect(await fleetEvidencePassBacklogItems(base())).toEqual([]);
  });

  it('skips malformed rows and still folds the valid ones', async () => {
    await writeRawJournal('model-cap-sync', [
      { v: 1, at: iso(NOW_MS - 3 * HOUR), state: 'degraded', signals: ['src-caps-unreadable'], detail: 'x' },
      { v: 2, at: iso(NOW_MS - 2 * HOUR), state: 'degraded', signals: ['src-caps-unreadable'], detail: 'x' },
      'not json',
      { v: 1, at: 'not-a-date', state: 'degraded', signals: ['src-caps-unreadable'], detail: 'x' },
      { v: 1, at: iso(NOW_MS - DAY), state: 'degraded', signals: ['src-caps-unreadable'], detail: 'x' },
    ]);
    const items = await fleetEvidencePassBacklogItems(base());
    // Two valid adverse rows — below the three-row bar.
    expect(items).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    await writeJournal('empty-tag-sync', signalSeries('src-tags-too-large', { rows: 3, days: 2 }));
    const opts = base();
    const first = await fleetEvidencePassBacklogItems(opts);
    const second = await fleetEvidencePassBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});
