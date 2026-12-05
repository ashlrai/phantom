import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  DECISION_UNLABELED_USE,
  decisionBacklogItems,
  foldDecisionEvents,
} from '../src/core/improve/decision-backlog.js';
import type { TelemetryEvent } from '../src/core/metrics/telemetry.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { parseTelemetryQualityText } from '../src/core/improve/telemetry-quality-backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-decision-')));
  process.env.HOME = home;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(home, { recursive: true, force: true });
});

const NOW = new Date('2026-11-23T12:00:00Z');
const NOW_MS = NOW.getTime();
/** ISO timestamp `days` before NOW. */
const at = (days: number): string => new Date(NOW_MS - days * 86400_000).toISOString();

const REPO = 'ashlrai/phantom';

let seq = 0;
/** One recordEvent v1 row under telemetry.ts's contract. */
const ev = (kind: string, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, id: `evt-${++seq}`, ts: at(daysAgo), kind,
  sessionId: `sess-${seq}`, agent: 'decide', model: 'swe-2',
  ...over,
});

/**
 * A decision row: `choice` defaults a listed option. `model` in `over`:
 * a string names the answering model, null records no model field (every
 * attempt failed before a reply), and omitting it defaults to the
 * producer's contract — a model value on answered rows, none on
 * "unknown" ones unless the caller passes one explicitly (a model that
 * replied "cannot tell").
 */
const decided = (use: string | undefined, choice: string, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> => {
  const { model, ...rest } = over;
  const includeModel = model === null ? false : model !== undefined ? true : choice !== 'unknown';
  const modelValue = typeof model === 'string' ? model : 'cheap-model';
  return ev('decision', daysAgo, {
    choice, options: 4, confidence: choice === 'unknown' ? 0 : 0.8, ms: 900, attempts: 1,
    ...(use !== undefined ? { taskType: use } : {}),
    model: includeModel ? modelValue : undefined,
    ...rest,
  });
};

/** `n` decisions for `use`, the first `u` ending "unknown" with no model answer, daysAgo cycling through `days`. */
const decisionsFor = (use: string | undefined, n: number, u: number, days: number[], over: Record<string, unknown> = {}): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const unknown = i < u;
    rows.push(decided(use, unknown ? 'unknown' : 'yes', days[i % days.length]!, {
      sessionId: `sess-${use ?? 'none'}-${i}`,
      ...(unknown ? { model: null } : {}),
      ...over,
    }));
  }
  return rows;
};

const journal = (rows: Array<Record<string, unknown> | string>): string =>
  rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

/** Write the telemetry journal inside the temp Phantom home's metrics dir. */
const writeJournal = (rows: Array<Record<string, unknown> | string> | string): string => {
  const dir = path.join(home, '.ashlr', 'metrics');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(file, typeof rows === 'string' ? rows : journal(rows));
  return file;
};

// Re-parse rows the same way the feed does (the sibling fold's shared
// recordEvent-contract parser) so fold tests exercise contract-valid events.
const parse = (rows: Array<Record<string, unknown>>): TelemetryEvent[] =>
  parseTelemetryQualityText(journal(rows)).events;

describe('foldDecisionEvents', () => {
  it('folds in-window decision rows per use and skips other kinds and out-of-window rows', () => {
    const events = parse([
      ...decisionsFor('empty-job-class', 12, 7, [1, 2, 3]),
      decided('cli', 'yes', 1),
      decided('empty-job-class', 'yes', 30),  // outside the 7-day window
      ev('usage', 1, { inputTokens: 3, outputTokens: 4 }),
      ev('tool.called', 1, { tool: 'Bash', ok: true, ms: 5 }),
    ]);
    const fold = foldDecisionEvents(events, { nowMs: NOW_MS });
    expect(fold.events).toBe(13);
    expect(fold.skippedRows).toBe(1);
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.use).toBe('empty-job-class');
    expect(cell.calls).toBe(12);
    expect(cell.unknowns).toBe(7);
    expect(cell.unknownNoModel).toBe(7);
    expect(cell.noModel).toBe(7);
    expect(cell.days.size).toBe(3);
    expect(cell.maxMs).toBe(900);
  });

  it('emits a cell at the recurring bars and stays quiet below them', () => {
    // 12 calls, 6 unknowns (50%), 2 days → emits.
    const atBar = parse(decisionsFor('cli', 12, 6, [1, 2]));
    expect(foldDecisionEvents(atBar, { nowMs: NOW_MS }).cells.map((c) => c.use)).toEqual(['cli']);
    // 9 calls — below MIN_CALLS.
    const fewCalls = parse(decisionsFor('cli', 9, 9, [1, 2]));
    expect(foldDecisionEvents(fewCalls, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 3 unknowns — below MIN_UNKNOWNS and below the share.
    const fewUnknowns = parse(decisionsFor('cli', 12, 3, [1, 2]));
    expect(foldDecisionEvents(fewUnknowns, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 5 unknowns (42%) — below the share bar.
    const lowShare = parse(decisionsFor('cli', 12, 5, [1, 2]));
    expect(foldDecisionEvents(lowShare, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 8 unknowns but all on one UTC day — below MIN_DAYS.
    const oneDay = parse(decisionsFor('cli', 12, 8, [1]));
    expect(foldDecisionEvents(oneDay, { nowMs: NOW_MS }).cells).toEqual([]);
    // Healthy use: 12 calls, 1 unknown.
    const healthy = parse(decisionsFor('cli', 12, 1, [1, 2, 3]));
    expect(foldDecisionEvents(healthy, { nowMs: NOW_MS }).cells).toEqual([]);
  });

  it('splits unknowns into no-model rows and model-answered declines, and counts retries', () => {
    // 6 no-model unknowns + 4 model-answered unknowns + 2 retried answers = 12 calls, 10 unknowns.
    const rows = [
      ...decisionsFor('cli', 6, 6, [1, 2]),
      ...Array.from({ length: 4 }, (_, i) => decided('cli', 'unknown', (i % 2) + 1, { model: 'cheap-model', sessionId: `sess-m-${i}` })),
      ...Array.from({ length: 2 }, (_, i) => decided('cli', 'yes', (i % 2) + 1, { attempts: 2, sessionId: `sess-r-${i}` })),
    ];
    const fold = foldDecisionEvents(parse(rows), { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.calls).toBe(12);
    expect(cell.unknowns).toBe(10);
    expect(cell.unknownNoModel).toBe(6);
    expect(cell.noModel).toBe(6);
    expect(cell.retries).toBe(2);
    expect(cell.unknownRetries).toBe(0);
    expect(cell.models.get('cheap-model')).toBe(6);
    // Confidence folds over answered calls only: the two retried 'yes'
    // answers recorded 0.8 each; every "unknown" verdict sits at 0.
    expect(cell.answered).toBe(2);
    expect(cell.confidenceSum).toBeCloseTo(1.6);
    expect(cell.confidenceMin).toBe(0.8);
  });

  it('reports mean and lowest recorded confidence over answered calls', () => {
    const rows = [
      ...decisionsFor('cli', 6, 6, [1, 2]),
      decided('cli', 'yes', 1, { confidence: 0.9, sessionId: 'sess-c-1' }),
      decided('cli', 'yes', 2, { confidence: 0.4, sessionId: 'sess-c-2' }),
      decided('cli', 'yes', 1, { confidence: 0.7, sessionId: 'sess-c-3' }),
      decided('cli', 'yes', 2, { confidence: 0.95, sessionId: 'sess-c-4' }),
      decided('cli', 'yes', 1, { confidence: 0.6, sessionId: 'sess-c-5' }),
      decided('cli', 'yes', 2, { confidence: 0.8, sessionId: 'sess-c-6' }),
    ];
    const cell = foldDecisionEvents(parse(rows), { nowMs: NOW_MS }).cells[0]!;
    expect(cell.calls).toBe(12);
    expect(cell.answered).toBe(6);
    expect(cell.confidenceSum).toBeCloseTo(4.35);
    expect(cell.confidenceMin).toBe(0.4);
  });

  it('keeps per-use cells independent and buckets unlabeled rows together', () => {
    const events = parse([
      ...decisionsFor('cli', 12, 8, [1, 2]),
      ...decisionsFor('other-use', 12, 1, [1, 2]),   // healthy — stays quiet
      ...decisionsFor(undefined, 12, 9, [1, 3]),    // no taskType → unlabeled cell
    ]);
    const fold = foldDecisionEvents(events, { nowMs: NOW_MS });
    expect(fold.cells.map((c) => c.use).sort()).toEqual(['cli', DECISION_UNLABELED_USE].sort());
    const unlabeled = fold.cells.find((c) => c.use === DECISION_UNLABELED_USE)!;
    expect(unlabeled.calls).toBe(12);
    expect(unlabeled.unknowns).toBe(9);
  });

  it('dedupes replayed event ids so a replay cannot inflate counts', () => {
    const rows = decisionsFor('cli', 12, 7, [1, 2, 3]);
    const events = parse([...rows, rows[0]!, rows[5]!]);
    const fold = foldDecisionEvents(events, { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]!.calls).toBe(12);
    expect(fold.cells[0]!.unknowns).toBe(7);
  });
});

describe('decisionBacklogItems', () => {
  it('emits an item for a use whose decisions keep ending unknown', async () => {
    writeJournal(decisionsFor('empty-job-class', 12, 7, [1, 2, 3]));
    const items = await decisionBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 2, repo: REPO, area: 'agent-quality' });
    expect(item.id).toMatch(/^decision-[0-9a-f]{16}$/);
    expect(item.title).toContain('empty-job-class');
    expect(item.title).toContain('7 of 12');
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('12 in-window decisions');
    expect(item.prompt).toContain('7 ending "unknown"');
    expect(item.prompt).toContain('distinct UTC days');
    expect(item.prompt).toContain('no model field');
    expect(item.prompt).toContain('5 answered call(s) recorded mean confidence 0.8 (lowest 0.8)');
    expect(item.prompt).toContain('empty-jobs.ts');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('autoDiscover');
  });

  it('emits nothing below the recurring bars, for healthy uses, or on an empty journal', async () => {
    writeJournal(decisionsFor('cli', 12, 3, [1, 2])); // below MIN_UNKNOWNS/share
    expect(await decisionBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal(decisionsFor('cli', 12, 1, [1, 2, 3])); // healthy
    expect(await decisionBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal('');
    expect(await decisionBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('yields nothing for a non-fleet repo, a missing journal, or an unreadable one', async () => {
    writeJournal(decisionsFor('cli', 12, 7, [1, 2, 3]));
    expect(await decisionBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await decisionBacklogItems({ repo: '', now: NOW })).toEqual([]);
    expect(await decisionBacklogItems({ repo: 'not-a-repo', now: NOW })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await decisionBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // A directory squats on the journal path: no items — journal health is
    // the sibling telemetry-quality feed's item, not this one's.
    const dir = path.join(home, '.ashlr', 'metrics');
    fs.mkdirSync(path.join(dir, 'events.jsonl'), { recursive: true });
    expect(await decisionBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('states a truncated tail as a lower bound and counts invalid rows as coverage', async () => {
    const file = writeJournal([
      ...decisionsFor('cli', 12, 7, [1, 2, 3]),
      'not json',
      '{"kind":"bogus"}',
    ]);
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await decisionBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('2 journal line(s) failed the recordEvent contract');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const rows = decisionsFor('cli', 12, 7, [1, 2, 3]);
    writeJournal(rows);
    const first = await decisionBacklogItems({ repo: REPO, now: NOW });
    const second = await decisionBacklogItems({ repo: REPO, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...rows, ...decisionsFor('other-use', 12, 9, [1, 2])]);
    const third = await decisionBacklogItems({ repo: REPO, now: NOW });
    expect(third.map((i) => i.id)).toEqual(expect.arrayContaining(first.map((i) => i.id)));
  });

  it('appends decision items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp rows
    // relative to now — two distinct UTC days inside the window.
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    const realDecided = (i: number, unknown: boolean, daysAgo: number): Record<string, unknown> => ({
      v: 1, id: `evt-dc-${i}`, ts: realAt(daysAgo), kind: 'decision',
      sessionId: `sess-dc-${i}`, agent: 'decide', taskType: 'cli',
      choice: unknown ? 'unknown' : 'yes', options: 3, confidence: unknown ? 0 : 0.9,
      ms: 700, attempts: 1, ...(unknown ? {} : { model: 'cheap-model' }),
    });
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) rows.push(realDecided(i, i < 7, i % 2 === 0 ? 1 : 2));
    writeJournal(rows);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const decisionItems = first.items.filter((i) => i.id.startsWith('decision-'));
    expect(decisionItems.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(decisionItems)).toBe(decisionItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('decision-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('decision-'))).toHaveLength(decisionItems.length);
  });
});
