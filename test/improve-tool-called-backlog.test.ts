import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldToolCalledEvents,
  TOOL_CALLED_BACKLOG_MAX_ITEMS,
  toolCalledBacklogItems,
} from '../src/core/improve/tool-called-backlog.js';
import type { TelemetryEvent } from '../src/core/metrics/telemetry.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { parseTelemetryQualityText } from '../src/core/improve/telemetry-quality-backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-toolcalled-')));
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
  sessionId: `sess-${seq}`, agent: 'devin', model: 'swe-2',
  ...over,
});

/** A tool.called row: `ok` defaults true; `ms` optional. */
const called = (tool: string, ok: boolean, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ev('tool.called', daysAgo, { tool, ok, ms: 120, ...over });

/** `n` calls for `tool` under `agent`, the first `f` failing (ok:false), daysAgo cycling through `days`. */
const callsFor = (tool: string, agent: string, n: number, f: number, days: number[]): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    rows.push(called(tool, i >= f, days[i % days.length]!, { agent, sessionId: `sess-${tool}-${agent}-${i}` }));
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

describe('foldToolCalledEvents', () => {
  it('folds in-window tool.called rows per tool and skips other kinds and out-of-window rows', () => {
    const events = parse([
      ...callsFor('Bash', 'devin', 12, 7, [1, 2, 3]),
      called('Read', true, 1),
      called('Bash', true, 30),  // outside the 7-day window
      ev('usage', 1, { inputTokens: 3, outputTokens: 4 }),
      ev('decision', 1, { choice: 'a', options: 2, confidence: 0.5, ms: 9, attempts: 1 }),
    ]);
    const fold = foldToolCalledEvents(events, { nowMs: NOW_MS });
    expect(fold.events).toBe(13);
    expect(fold.skippedRows).toBe(1);
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.tool).toBe('Bash');
    expect(cell.calls).toBe(12);
    expect(cell.failures).toBe(7);
    expect(cell.days.size).toBe(3);
    expect(cell.maxMs).toBe(120);
  });

  it('emits a cell at the recurring bars and stays quiet below them', () => {
    // 12 calls, 6 failures (50%), 2 days → emits.
    const atBar = parse(callsFor('Bash', 'devin', 12, 6, [1, 2]));
    expect(foldToolCalledEvents(atBar, { nowMs: NOW_MS }).cells.map((c) => c.tool)).toEqual(['Bash']);
    // 9 calls — below MIN_CALLS.
    const fewCalls = parse(callsFor('Bash', 'devin', 9, 9, [1, 2]));
    expect(foldToolCalledEvents(fewCalls, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 3 failures — below MIN_FAILURES and below the share.
    const fewFailures = parse(callsFor('Bash', 'devin', 12, 3, [1, 2]));
    expect(foldToolCalledEvents(fewFailures, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 5 failures (42%) — below the share bar.
    const lowShare = parse(callsFor('Bash', 'devin', 12, 5, [1, 2]));
    expect(foldToolCalledEvents(lowShare, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 calls, 8 failures but all on one UTC day — below MIN_DAYS.
    const oneDay = parse(callsFor('Bash', 'devin', 12, 8, [1]));
    expect(foldToolCalledEvents(oneDay, { nowMs: NOW_MS }).cells).toEqual([]);
    // Healthy tool: 12 calls, 1 failure.
    const healthy = parse(callsFor('Bash', 'devin', 12, 1, [1, 2, 3]));
    expect(foldToolCalledEvents(healthy, { nowMs: NOW_MS }).cells).toEqual([]);
  });

  it('emits when one agent slice fails even though the aggregate share stays healthy', () => {
    // devin: 10 calls, 6 failures across 2 days (60%); claude: 50 calls, 2 failures.
    // Aggregate: 60 calls, 8 failures = 13% — below the whole-tool bar, but
    // devin's own slice meets every bar.
    const events = parse([
      ...callsFor('Bash', 'devin', 10, 6, [1, 2]),
      ...callsFor('Bash', 'claude', 50, 2, [1, 2, 3, 4]),
    ]);
    const fold = foldToolCalledEvents(events, { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.calls).toBe(60);
    expect(cell.failures).toBe(8);
    expect(cell.agents.get('devin')).toMatchObject({ calls: 10, failures: 6 });
  });

  it('requires the failing agent slice to span days too', () => {
    // devin's failures all land on one day even though the tool spans two.
    const devinRows = callsFor('Bash', 'devin', 10, 6, [1]);
    const claudeRows = callsFor('Bash', 'claude', 10, 1, [1, 2]);
    const events = parse([...devinRows, ...claudeRows]);
    // devin slice: 10 calls/6 failures but 1 day; claude slice healthy;
    // aggregate: 20 calls/7 failures = 35% — nothing emits.
    expect(foldToolCalledEvents(events, { nowMs: NOW_MS }).cells).toEqual([]);
  });

  it('dedupes replayed event ids so a replay cannot inflate counts', () => {
    const rows = callsFor('Bash', 'devin', 12, 7, [1, 2, 3]);
    const events = parse([...rows, rows[0]!, rows[5]!]);
    const fold = foldToolCalledEvents(events, { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]!.calls).toBe(12);
    expect(fold.cells[0]!.failures).toBe(7);
  });
});

describe('toolCalledBacklogItems', () => {
  it('emits an item for a tool whose calls keep failing', async () => {
    writeJournal(callsFor('Bash', 'devin', 12, 7, [1, 2, 3]));
    const items = await toolCalledBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 2, repo: REPO, area: 'agent-tools' });
    expect(item.id).toMatch(/^tool-called-[0-9a-f]{16}$/);
    expect(item.title).toContain('Bash');
    expect(item.title).toContain('7 of 12');
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('12 in-window calls');
    expect(item.prompt).toContain('7 not succeeding');
    expect(item.prompt).toContain('distinct UTC days');
    expect(item.prompt).toContain('agent loop');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('autoDiscover');
    expect(item.prompt).toContain('toolExecutors');
  });

  it('emits nothing below the recurring bars, for healthy tools, or on an empty journal', async () => {
    writeJournal(callsFor('Bash', 'devin', 12, 3, [1, 2])); // below MIN_FAILURES/share
    expect(await toolCalledBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal(callsFor('Bash', 'devin', 12, 1, [1, 2, 3])); // healthy
    expect(await toolCalledBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal('');
    expect(await toolCalledBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('yields nothing for a non-fleet repo, a missing journal, or an unreadable one', async () => {
    writeJournal(callsFor('Bash', 'devin', 12, 7, [1, 2, 3]));
    expect(await toolCalledBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await toolCalledBacklogItems({ repo: '', now: NOW })).toEqual([]);
    expect(await toolCalledBacklogItems({ repo: 'not-a-repo', now: NOW })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await toolCalledBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // A directory squats on the journal path: no items — journal health is
    // the sibling telemetry-quality feed's item, not this one's.
    const dir = path.join(home, '.ashlr', 'metrics');
    fs.mkdirSync(path.join(dir, 'events.jsonl'), { recursive: true });
    expect(await toolCalledBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('states a truncated tail as a lower bound and counts invalid rows as coverage', async () => {
    const file = writeJournal([
      ...callsFor('Bash', 'devin', 12, 7, [1, 2, 3]),
      'not json',
      '{"kind":"bogus"}',
    ]);
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await toolCalledBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('2 journal line(s) failed the recordEvent contract');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const rows = callsFor('Bash', 'devin', 12, 7, [1, 2, 3]);
    writeJournal(rows);
    const first = await toolCalledBacklogItems({ repo: REPO, now: NOW });
    const second = await toolCalledBacklogItems({ repo: REPO, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...rows, ...callsFor('Read', 'devin', 12, 8, [1, 2])]);
    const third = await toolCalledBacklogItems({ repo: REPO, now: NOW });
    expect(third.map((i) => i.id)).toEqual(expect.arrayContaining(first.map((i) => i.id)));
    expect(first.length).toBeLessThanOrEqual(TOOL_CALLED_BACKLOG_MAX_ITEMS);
  });

  it('appends tool-called items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp rows
    // relative to now — two distinct UTC days inside the window.
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    const realCalled = (i: number, ok: boolean, daysAgo: number): Record<string, unknown> => ({
      v: 1, id: `evt-tc-${i}`, ts: realAt(daysAgo), kind: 'tool.called',
      sessionId: `sess-tc-${i}`, agent: 'devin', tool: 'Bash', ok, ms: 80,
    });
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) rows.push(realCalled(i, i >= 7, i % 2 === 0 ? 1 : 2));
    writeJournal(rows);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const toolItems = first.items.filter((i) => i.id.startsWith('tool-called-'));
    expect(toolItems.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(toolItems)).toBe(toolItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('tool-called-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('tool-called-'))).toHaveLength(toolItems.length);
  });
});
