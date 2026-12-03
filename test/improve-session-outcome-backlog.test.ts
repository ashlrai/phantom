import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverBacklog } from '../src/core/improve/discover.js';
import {
  foldSessionOutcomeEvents,
  SESSION_OUTCOME_BACKLOG_MAX_ITEMS,
  sessionOutcomeBacklogItems,
} from '../src/core/improve/session-outcome-backlog.js';
import type { TelemetryEvent } from '../src/core/metrics/telemetry.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';
import { parseTelemetryQualityText } from '../src/core/improve/telemetry-quality-backlog.js';

let home: string;
let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };
beforeEach(() => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-sessionoutcome-')));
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

type Outcome = 'success' | 'failure' | 'abandoned';

/** A session.ended row: `outcome` defaults 'failure'; wallMs defaults 60000. */
const ended = (sessionId: string, outcome: Outcome, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ev('session.ended', daysAgo, { sessionId, outcome, wallMs: 60000, ...over });

/** A usage row sharing the ended row's (sessionId, ts) attempt key when given the same sessionId and daysAgo. */
const usage = (sessionId: string, daysAgo: number, over: Record<string, unknown> = {}): Record<string, unknown> =>
  ev('usage', daysAgo, { sessionId, inputTokens: 1000, outputTokens: 200, ...over });

/** `n` ended sessions for `agent`: the first `a` non-success (failure/abandoned alternating), daysAgo cycling through `days`. */
const endsFor = (agent: string, n: number, a: number, days: number[]): Record<string, unknown>[] => {
  const rows: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const o: Outcome = i < a ? (i % 2 === 0 ? 'failure' : 'abandoned') : 'success';
    rows.push(ended(`sess-${agent}-${i}`, o, days[i % days.length]!, { agent, wallMs: 120000 }));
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

describe('foldSessionOutcomeEvents', () => {
  it('folds in-window session.ended and usage rows per agent and skips other kinds and out-of-window rows', () => {
    const events = parse([
      ...endsFor('devin', 12, 8, [1, 2, 3]),
      usage('sess-devin-0', 1, { agent: 'devin', inputTokens: 500, outputTokens: 50, costUsd: 0.25 }),
      ended('sess-x', 'failure', 30),  // outside the 7-day window
      ev('session.started', 1, { sessionId: 'sess-devin-0' }),
      ev('tool.called', 1, { tool: 'Bash', ok: false }),
      ev('decision', 1, { choice: 'a', options: 2, confidence: 0.5, ms: 9, attempts: 1 }),
      ev('pr.merged', 1, { pr: { repo: 'ashlrai/phantom', number: 1 } }),
    ]);
    const fold = foldSessionOutcomeEvents(events, { nowMs: NOW_MS });
    // 12 ended + 1 usage in-window; the out-of-window ended row is skipped.
    expect(fold.events).toBe(13);
    expect(fold.skippedRows).toBe(1);
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.agent).toBe('devin');
    expect(cell.ended).toBe(12);
    expect(cell.failure + cell.abandoned).toBe(8);
    expect(cell.success).toBe(4);
    expect(cell.days.size).toBe(3);
    // The usage row pairs with sess-devin-0's ended row (failure, day 1).
    expect(cell.adverseUsage.sessions).toBe(1);
    expect(cell.adverseUsage.inputTokens).toBe(500);
    expect(cell.adverseUsage.costUsd).toBeCloseTo(0.25);
    expect(cell.adverseUsage.costRows).toBe(1);
  });

  it('emits a cell at the recurring bars and stays quiet below them', () => {
    // 12 ended, 6 non-success (50%), 2 days → emits.
    const atBar = parse(endsFor('devin', 12, 6, [1, 2]));
    expect(foldSessionOutcomeEvents(atBar, { nowMs: NOW_MS }).cells.map((c) => c.agent)).toEqual(['devin']);
    // 9 ended — below MIN_ENDED.
    const fewEnded = parse(endsFor('devin', 9, 9, [1, 2]));
    expect(foldSessionOutcomeEvents(fewEnded, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 ended, 3 non-success — below MIN_ADVERSE and below the share.
    const fewAdverse = parse(endsFor('devin', 12, 3, [1, 2]));
    expect(foldSessionOutcomeEvents(fewAdverse, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 ended, 5 non-success (42%) — below the share bar.
    const lowShare = parse(endsFor('devin', 12, 5, [1, 2]));
    expect(foldSessionOutcomeEvents(lowShare, { nowMs: NOW_MS }).cells).toEqual([]);
    // 12 ended, 8 non-success but all on one UTC day — below MIN_DAYS.
    const oneDay = parse(endsFor('devin', 12, 8, [1]));
    expect(foldSessionOutcomeEvents(oneDay, { nowMs: NOW_MS }).cells).toEqual([]);
    // Healthy agent: 12 ended, all success.
    const healthy = parse(endsFor('devin', 12, 0, [1, 2, 3]));
    expect(foldSessionOutcomeEvents(healthy, { nowMs: NOW_MS }).cells).toEqual([]);
  });

  it('keeps success and non-success tallies separate per agent', () => {
    const events = parse([
      ...endsFor('devin', 12, 8, [1, 2]),
      ...endsFor('claude', 12, 1, [1, 2]),
    ]);
    const fold = foldSessionOutcomeEvents(events, { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]!.agent).toBe('devin');
    expect(fold.cells[0]!.ended).toBe(12);
    expect(fold.cells[0]!.success).toBe(4);
  });

  it('joins usage only on the exact unique (sessionId, ts) attempt pair', () => {
    const rows = [
      // Paired: ended + usage share sessionId and ts.
      ended('sess-a', 'failure', 1, { agent: 'devin' }),
      usage('sess-a', 1, { agent: 'devin', inputTokens: 10, outputTokens: 5, costUsd: 0.01 }),
      // Unjoined: usage with no in-window ended counterpart.
      usage('sess-orphan', 1, { agent: 'devin', inputTokens: 999, outputTokens: 9 }),
      // Ambiguous: two ended rows share the key, one usage row cannot pick.
      ended('sess-b', 'failure', 1, { agent: 'devin' }),
      ended('sess-b', 'failure', 1, { agent: 'devin' }),
      usage('sess-b', 1, { agent: 'devin', inputTokens: 50, outputTokens: 5 }),
      // Fill the cell over the bars on day 2.
      ...endsFor('devin', 9, 5, [2]),
    ];
    const fold = foldSessionOutcomeEvents(parse(rows), { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    // sess-a's failure joined its usage; sess-b's ambiguous key did not;
    // sess-orphan's usage matched no ended row.
    expect(cell.adverseUsage.sessions).toBe(1);
    expect(cell.adverseUsage.inputTokens).toBe(10);
    expect(cell.endedWithUsage).toBe(1);
    expect(fold.usageUnjoined).toBe(1);
    expect(fold.usageAmbiguous).toBe(1);
  });

  it('tallies total-only usage rows separately from the recorded split', () => {
    const rows = [
      ended('sess-a', 'failure', 1, { agent: 'devin' }),
      ev('usage', 1, { sessionId: 'sess-a', agent: 'devin', totalTokens: 5000, costUsd: 0.2 }),
      ended('sess-b', 'failure', 1, { agent: 'devin' }),
      usage('sess-b', 1, { agent: 'devin', inputTokens: 10, outputTokens: 5 }),
      ...endsFor('devin', 10, 6, [1, 2]),
    ];
    const fold = foldSessionOutcomeEvents(parse(rows), { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    const u = fold.cells[0]!.adverseUsage;
    expect(u.sessions).toBe(2);
    expect(u.splitRows).toBe(1);
    expect(u.inputTokens).toBe(10);
    expect(u.outputTokens).toBe(5);
    expect(u.totalRows).toBe(1);
    expect(u.totalTokens).toBe(5000);
    expect(u.costUsd).toBeCloseTo(0.2);
  });

  it('counts usage on successful sessions toward coverage but not the adverse tally', () => {
    const rows = [
      ended('sess-ok', 'success', 1, { agent: 'devin' }),
      usage('sess-ok', 1, { agent: 'devin', inputTokens: 700, outputTokens: 70, costUsd: 0.5 }),
      ...endsFor('devin', 11, 6, [1, 2]),
    ];
    const fold = foldSessionOutcomeEvents(parse(rows), { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    const cell = fold.cells[0]!;
    expect(cell.endedWithUsage).toBeGreaterThanOrEqual(1);
    // The success session's usage never enters adverseUsage.
    expect(cell.adverseUsage.inputTokens).not.toBe(700);
  });

  it('dedupes replayed event ids so a replay cannot inflate counts', () => {
    const rows = endsFor('devin', 12, 8, [1, 2, 3]);
    const events = parse([...rows, rows[0]!, rows[5]!]);
    const fold = foldSessionOutcomeEvents(events, { nowMs: NOW_MS });
    expect(fold.cells).toHaveLength(1);
    expect(fold.cells[0]!.ended).toBe(12);
    expect(fold.cells[0]!.failure + fold.cells[0]!.abandoned).toBe(8);
  });
});

describe('sessionOutcomeBacklogItems', () => {
  it('emits an item for an agent whose sessions keep ending failure/abandoned', async () => {
    const rows = endsFor('devin', 12, 8, [1, 2, 3]);
    // Pair usage onto two of the non-success sessions.
    rows.push(usage('sess-devin-0', 1, { agent: 'devin', inputTokens: 4000, outputTokens: 800, costUsd: 0.4 }));
    rows.push(usage('sess-devin-1', 2, { agent: 'devin', inputTokens: 2000, outputTokens: 400 }));
    writeJournal(rows);
    const items = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item).toMatchObject({ priority: 2, repo: REPO, area: 'agent-sessions' });
    expect(item.id).toMatch(/^session-outcome-[0-9a-f]{16}$/);
    expect(item.title).toContain('devin');
    expect(item.title).toContain('8 of 12');
    expect(item.prompt).toContain('events.jsonl');
    expect(item.prompt).toContain('12 ended session(s)');
    expect(item.prompt).toContain('failure /');
    expect(item.prompt).toContain('abandoned');
    expect(item.prompt).toContain('distinct UTC days');
    expect(item.prompt).toContain('session-telemetry-sync');
    expect(item.prompt).toContain('jobs.jsonl');
    expect(item.prompt).toContain('6000 input + 1200 output tokens');
    expect(item.prompt).toContain('0.4 USD');
    expect(item.prompt).toContain('no-change');
    expect(item.prompt).toContain('autoDiscover');
  });

  it('quotes total-only usage rows as recorded totals, never a zero split', async () => {
    const rows = endsFor('devin', 12, 8, [1, 2, 3]);
    rows.push(ev('usage', 1, { sessionId: 'sess-devin-0', agent: 'devin', totalTokens: 5000 }));
    writeJournal(rows);
    const items = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('5000 total tokens across 1 row(s)');
    expect(items[0]!.prompt).not.toContain('0 input + 0 output tokens');
  });

  it('emits nothing below the recurring bars, for healthy agents, or on an empty journal', async () => {
    writeJournal(endsFor('devin', 12, 3, [1, 2])); // below MIN_ADVERSE/share
    expect(await sessionOutcomeBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal(endsFor('devin', 12, 0, [1, 2, 3])); // all success
    expect(await sessionOutcomeBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    writeJournal('');
    expect(await sessionOutcomeBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('yields nothing for a non-fleet repo, a missing journal, or an unreadable one', async () => {
    writeJournal(endsFor('devin', 12, 8, [1, 2, 3]));
    expect(await sessionOutcomeBacklogItems({ repo: 'ashlrai/other', now: NOW })).toEqual([]);
    expect(await sessionOutcomeBacklogItems({ repo: '', now: NOW })).toEqual([]);
    expect(await sessionOutcomeBacklogItems({ repo: 'not-a-repo', now: NOW })).toEqual([]);
    fs.rmSync(path.join(home, '.ashlr', 'metrics', 'events.jsonl'));
    expect(await sessionOutcomeBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
    // A directory squats on the journal path: no items — journal health is
    // the sibling telemetry-quality feed's item, not this one's.
    const dir = path.join(home, '.ashlr', 'metrics');
    fs.mkdirSync(path.join(dir, 'events.jsonl'), { recursive: true });
    expect(await sessionOutcomeBacklogItems({ repo: REPO, now: NOW })).toEqual([]);
  });

  it('states a truncated tail as a lower bound and counts invalid rows and unjoined usage as coverage', async () => {
    const file = writeJournal([
      ...endsFor('devin', 12, 8, [1, 2, 3]),
      usage('sess-orphan', 1, { agent: 'devin', inputTokens: 1, outputTokens: 1 }),
      'not json',
      '{"kind":"bogus"}',
    ]);
    fs.writeFileSync(file, 'x'.repeat(17 * 1024 * 1024) + '\n' + fs.readFileSync(file, 'utf8'));
    const items = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
    expect(items[0]!.prompt).toContain('2 journal line(s) failed the recordEvent contract');
    expect(items[0]!.prompt).toContain('1 usage row(s) matched no in-window session.ended row');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const rows = endsFor('devin', 12, 8, [1, 2, 3]);
    writeJournal(rows);
    const first = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    const second = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    expect(first.length).toBeGreaterThan(0);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    writeJournal([...rows, ...endsFor('claude', 12, 9, [1, 2])]);
    const third = await sessionOutcomeBacklogItems({ repo: REPO, now: NOW });
    expect(third.map((i) => i.id)).toEqual(expect.arrayContaining(first.map((i) => i.id)));
    expect(first.length).toBeLessThanOrEqual(SESSION_OUTCOME_BACKLOG_MAX_ITEMS);
  });

  it('appends session-outcome items through discovery and dedupes on refresh', async () => {
    // discoverBacklog calls the feed with the real clock, so stamp rows
    // relative to now — two distinct UTC days inside the window.
    const now = Date.now();
    const realAt = (days: number): string => new Date(now - days * 86400_000).toISOString();
    const realEnded = (i: number, outcome: Outcome, daysAgo: number): Record<string, unknown> => ({
      v: 1, id: `evt-so-${i}`, ts: realAt(daysAgo), kind: 'session.ended',
      sessionId: `sess-so-${i}`, agent: 'devin', outcome, wallMs: 90000,
    });
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) rows.push(realEnded(i, i < 7 ? 'failure' : 'success', i % 2 === 0 ? 1 : 2));
    writeJournal(rows);
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog(REPO, { gh: greenGh });
    const sessionItems = first.items.filter((i) => i.id.startsWith('session-outcome-'));
    expect(sessionItems.length).toBeGreaterThan(0);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(sessionItems)).toBe(sessionItems.length);
    const second = await discoverBacklog(REPO, { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('session-outcome-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('session-outcome-'))).toHaveLength(sessionItems.length);
  });
});
