import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  metricsProducerPassBacklogItems,
  METRICS_PRODUCER_MIN_DAYS,
  METRICS_PRODUCER_MIN_PASSES,
} from '../src/core/improve/metrics-producer-pass-backlog.js';
import type { MetricsProducerPassRow } from '../src/core/improve/metrics-producer-pass-backlog.js';
import type { MetricsProducerName } from '../src/core/improve/metrics-producer-pass-journal.js';
import { metricsProducerPassJournalRelative } from '../src/core/improve/metrics-producer-pass-journal.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';

const HOUR = 3_600_000;
const DAY = 86_400_000;

/** Fixed reference instant; fixture timestamps are ISO-8601 UTC like the writer's. */
const NOW_MS = Date.parse('2026-12-05T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

let home = '';
let runsDir = '';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'phm-metrics-producer-backlog-'));
  runsDir = join(home, 'runs');
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function journalPathFor(name: MetricsProducerName): string {
  return join(runsDir, metricsProducerPassJournalRelative(name));
}

/** One pass row in the writer's {v:1, at, state, signals[], detail} shape, projected. */
function passRow(spec: {
  atMs?: number;
  state?: 'ok' | 'degraded' | 'error';
  signals?: string[];
  detail?: string | null;
} = {}): MetricsProducerPassRow {
  const signals = spec.signals ?? [];
  return {
    atMs: spec.atMs ?? NOW_MS,
    state: spec.state ?? (signals.length > 0 ? 'degraded' : 'ok'),
    signals,
    detail: spec.detail === undefined ? (signals.length > 0 ? `pass detail for ${signals[0]}` : 'state=read folded=8 recorded=6') : spec.detail,
  };
}

/** `count` adverse rows carrying `signal`, spread across `days` UTC days, newest `ageMs` before now. */
function signalSeries(signal: string, opts: { rows?: number; days?: number; newestAgeMs?: number } = {}): MetricsProducerPassRow[] {
  const rows = opts.rows ?? METRICS_PRODUCER_MIN_PASSES;
  const days = opts.days ?? METRICS_PRODUCER_MIN_DAYS;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: MetricsProducerPassRow[] = [];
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
function okSeries(opts: { rows?: number; newestAgeMs?: number } = {}): MetricsProducerPassRow[] {
  const rows = opts.rows ?? 3;
  const newestAge = opts.newestAgeMs ?? HOUR;
  const out: MetricsProducerPassRow[] = [];
  for (let i = 0; i < rows; i++) {
    out.push(passRow({ atMs: NOW_MS - newestAge - i * HOUR, signals: [], detail: 'state=read folded=8 recorded=6' }));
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
    detail: spec.detail ?? (signals.length > 0 ? `detail for ${signals[0]}` : 'state=read folded=8 recorded=6'),
  };
}

/** Write projected rows as journal lines under one producer's metrics path. */
async function writeJournal(name: MetricsProducerName, rows: readonly MetricsProducerPassRow[]): Promise<void> {
  const path = journalPathFor(name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map((r) => `${JSON.stringify(journalRow({
    at: iso(r.atMs), state: r.state, signals: r.signals, detail: r.detail ?? undefined,
  }))}\n`).join(''), 'utf8');
}

/** Write raw journal lines (objects serialized) for one producer. */
async function writeRawJournal(name: MetricsProducerName, lines: readonly unknown[]): Promise<void> {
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

describe('metricsProducerPassBacklogItems', () => {
  it('emits one item per recurring (producer, signal) with stable ids and metadata', async () => {
    await writeJournal('reward-sync', [
      ...signalSeries('src-jobs-missing', { rows: 3, days: 2 }),
      ...signalSeries('conflicts-rows', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
    ]);
    await writeJournal('outside-pr-telemetry-sync', signalSeries('ignored-rows', { rows: 3, days: 2 }));
    const items = await metricsProducerPassBacklogItems(base());
    expect(items).toHaveLength(3);
    const ids = items.map((i) => i.id);
    expect(ids.every((id) => id.startsWith('metrics-producer-') && !id.startsWith('metrics-producer-degraded'))).toBe(true);
    expect(new Set(ids).size).toBe(3);
    expect(items.every((i) => i.priority === 3 && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const areas = items.map((i) => i.area).sort();
    expect(areas).toEqual(['outside-pr-telemetry-sync', 'reward-sync', 'reward-sync']);

    const jobs = items.find((i) => i.prompt.includes("keeps recording 'src-jobs-missing'"))!;
    expect(jobs.area).toBe('reward-sync');
    expect(jobs.prompt).toContain('improve-reward-sync.jsonl');
    expect(jobs.prompt).toContain('metrics-producer-pass-journal.ts');
    expect(jobs.prompt).toContain('metrics/jobs.jsonl');
    expect(jobs.prompt).toContain('reward-signals.jsonl');
    const ignored = items.find((i) => i.prompt.includes("keeps recording 'ignored-rows'"))!;
    expect(ignored.prompt).toContain('improve-outside-pr-telemetry-sync.jsonl');
    expect(ignored.prompt).toContain('outside-PR outcomes journal');
  });

  it('emits a tool-telemetry-sync item for recurring verse-sessions and write-boundary signals', async () => {
    await writeJournal('tool-telemetry-sync', [
      ...signalSeries('src-verseSessions-unreadable', { rows: 3, days: 2 }),
      ...signalSeries('invalid-rows', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
    ]);
    const items = await metricsProducerPassBacklogItems(base());
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.area === 'tool-telemetry-sync')).toBe(true);
    const sessions = items.find((i) => i.prompt.includes("keeps recording 'src-verseSessions-unreadable'"))!;
    expect(sessions.prompt).toContain('improve-tool-telemetry-sync.jsonl');
    expect(sessions.prompt).toContain('Verse session logs');
    expect(sessions.prompt).toContain('tool.called');
    const invalid = items.find((i) => i.prompt.includes("keeps recording 'invalid-rows'"))!;
    expect(invalid.prompt).toContain('recordEvent');
    expect(invalid.title).toContain('Tool-call telemetry fold');
  });

  it('emits a pr-rating-sync item for recurring producer and fetch signals', async () => {
    await writeJournal('pr-rating-sync', [
      ...signalSeries('fetch-failed', { rows: 3, days: 2 }),
      ...signalSeries('producer-missing', { rows: 3, days: 2, newestAgeMs: 2 * HOUR }),
    ]);
    const items = await metricsProducerPassBacklogItems(base());
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.area === 'pr-rating-sync')).toBe(true);
    const fetch = items.find((i) => i.prompt.includes("keeps recording 'fetch-failed'"))!;
    expect(fetch.prompt).toContain('improve-pr-rating-sync.jsonl');
    expect(fetch.prompt).toContain('pr.rated');
    expect(fetch.prompt).toContain('fetchFailed');
    expect(fetch.title).toContain('PR-rating producer');
    const missing = items.find((i) => i.prompt.includes("keeps recording 'producer-missing'"))!;
    expect(missing.prompt).toContain('metrics/pr-rating');
    expect(missing.title).toContain('PR-rating producer');
  });

  it('keeps producers independent — one clean pass never masks another\'s recurring signal', async () => {
    // reward-sync recovered: adverse rows superseded by a newer clean pass.
    await writeJournal('reward-sync', [
      ...signalSeries('invalid-rows', { rows: 3, days: 2, newestAgeMs: 5 * HOUR }),
      ...okSeries({ rows: 2, newestAgeMs: HOUR }),
    ]);
    // pr-telemetry-sync still failing.
    await writeJournal('pr-telemetry-sync', signalSeries('invalid-rows', { rows: 3, days: 2 }));
    const items = await metricsProducerPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.area).toBe('pr-telemetry-sync');
    expect(items[0]!.prompt).toContain('improve-pr-telemetry-sync.jsonl');
  });

  it('emits nothing below the bars, on missing journals, or for another repository', async () => {
    // Below the bars: two adverse rows on one UTC day.
    await writeJournal('session-telemetry-sync', signalSeries('src-jobs-missing', { rows: 2, days: 1 }));
    expect(await metricsProducerPassBacklogItems(base())).toEqual([]);

    // All journals missing — no pass has ever been recorded.
    await rm(journalPathFor('session-telemetry-sync'), { force: true });
    expect(await metricsProducerPassBacklogItems(base())).toEqual([]);

    // Another repository never inherits this install's evidence.
    await writeJournal('session-telemetry-sync', signalSeries('src-jobs-missing', { rows: 3, days: 2 }));
    expect(await metricsProducerPassBacklogItems(base({ repo: 'ashlrai/other' }))).toEqual([]);
    expect(await metricsProducerPassBacklogItems(base({ repo: 'AshlrAI/Phantom' }))).toHaveLength(1);
  });

  it('emits the degraded-source item alone when a journal cannot be read', async () => {
    // A directory at the journal path reads as not-file/unreadable, never as evidence.
    await mkdir(journalPathFor('reward-sync'), { recursive: true });
    const items = await metricsProducerPassBacklogItems(base());
    expect(items).toHaveLength(1);
    expect(items[0]!.id.startsWith('metrics-producer-degraded-')).toBe(true);
    expect(items[0]!.prompt).toContain('cannot be read');
    expect(items[0]!.prompt).toContain('improve-reward-sync.jsonl');
  });

  it('ages a signal out of currency once its last sighting passes the recency bound', async () => {
    await writeJournal('pr-telemetry-sync', [
      ...signalSeries('pass-error', { rows: 3, days: 2, newestAgeMs: 30 * HOUR }),
      ...okSeries({ rows: 3, newestAgeMs: HOUR }),
    ]);
    expect(await metricsProducerPassBacklogItems(base())).toEqual([]);
  });

  it('skips malformed rows and still folds the valid ones', async () => {
    await writeRawJournal('reward-sync', [
      { v: 1, at: iso(NOW_MS - 3 * HOUR), state: 'degraded', signals: ['invalid-rows'], detail: 'x' },
      { v: 2, at: iso(NOW_MS - 2 * HOUR), state: 'degraded', signals: ['invalid-rows'], detail: 'x' },
      'not json',
      { v: 1, at: 'not-a-date', state: 'degraded', signals: ['invalid-rows'], detail: 'x' },
      { v: 1, at: iso(NOW_MS - DAY), state: 'degraded', signals: ['invalid-rows'], detail: 'x' },
    ]);
    const items = await metricsProducerPassBacklogItems(base());
    // Two valid adverse rows — below the three-row bar.
    expect(items).toEqual([]);
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    await writeJournal('session-telemetry-sync', signalSeries('src-market-unreadable', { rows: 3, days: 2 }));
    const opts = base();
    const first = await metricsProducerPassBacklogItems(opts);
    const second = await metricsProducerPassBacklogItems(opts);
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });
});
