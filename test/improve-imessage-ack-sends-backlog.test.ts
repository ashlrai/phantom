import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  foldImessageAckSendRows,
  imessageAckSendCells,
  imessageAckSendsBacklogItems,
  IMESSAGE_ACK_SENDS_MIN_DAYS,
  parseImessageAckSendJournal,
  parseImessageAckSendJournalEntry,
} from '../src/core/improve/imessage-ack-sends-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture timestamps are ISO-8601 UTC like the journal writer's `at`. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const iso = (ms: number): string => new Date(ms).toISOString();
const receiptOf = (seed: string): string => seed.repeat(64).slice(0, 64);
const REPO = 'ashlrai/phantom';

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'imessage-ack-sends-backlog-'));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

/** One row in the writer's journal shape — recordAckSend emits exactly {at, rowid, receipt, send}. */
function row(spec: { atMs?: number; rowid?: number; receipt?: string; send?: string; extra?: Record<string, unknown> }): string {
  return J({
    at: iso(spec.atMs ?? NOW_MS),
    rowid: spec.rowid ?? 3,
    receipt: spec.receipt ?? receiptOf('a'),
    send: spec.send ?? 'failed',
    ...spec.extra,
  });
}

/** Write journal text to <home>/runs/imessage/ack-sends.jsonl and return its path. */
function writeJournal(lines: string[], runsDirName = 'runs'): string {
  const dir = join(home, runsDirName, 'imessage');
  const file = join(dir, 'ack-sends.jsonl');
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

describe('parseImessageAckSendJournalEntry', () => {
  it('accepts the writer contract and rejects off-contract rows', () => {
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 3, receipt: receiptOf('b'), send: 'sent' })).not.toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 3, receipt: receiptOf('b'), send: 'failed' })).not.toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: 'not-a-date', rowid: 3, receipt: receiptOf('b'), send: 'failed' })).toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 0, receipt: receiptOf('b'), send: 'failed' })).toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 1.5, receipt: receiptOf('b'), send: 'failed' })).toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 3, receipt: 'tooshort', send: 'failed' })).toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), rowid: 3, receipt: receiptOf('b'), send: 'maybe' })).toBeNull();
    expect(parseImessageAckSendJournalEntry({ at: iso(NOW_MS), receipt: receiptOf('b'), send: 'failed' })).toBeNull();
    expect(parseImessageAckSendJournalEntry('nope')).toBeNull();
    expect(parseImessageAckSendJournalEntry(null)).toBeNull();
  });

  it('counts malformed lines and off-contract rows without guessing', () => {
    const parsed = parseImessageAckSendJournal([
      'not json',
      row({ send: 'failed' }),
      J({ at: iso(NOW_MS), rowid: 3, receipt: 'bad', send: 'failed' }),
      '',
    ].join('\n'));
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.invalidRows).toBe(2);
  });
});

describe('foldImessageAckSendRows', () => {
  it('classes failed rows and healthy sent context inside the window', () => {
    const text = [
      row({ atMs: NOW_MS - DAY, rowid: 11, receipt: receiptOf('1'), send: 'failed' }),
      row({ atMs: NOW_MS - DAY + 3_600_000, rowid: 12, receipt: receiptOf('2'), send: 'sent' }),
      row({ atMs: NOW_MS - 2 * DAY, rowid: 13, receipt: receiptOf('3'), send: 'failed' }),
      row({ atMs: NOW_MS - 10 * DAY, rowid: 14, receipt: receiptOf('4'), send: 'failed' }), // outside window
      row({ atMs: NOW_MS + 10 * DAY, rowid: 15, receipt: receiptOf('5'), send: 'failed' }), // future beyond skew
    ].join('\n');
    const fold = foldImessageAckSendRows(text, { nowMs: NOW_MS });
    expect(fold.rows).toBe(3);
    expect(fold.failedRows).toBe(2);
    expect(fold.failedDays.size).toBe(2);
    expect(fold.sentRows).toBe(1);
    expect(fold.outsideWindow).toBe(2);
  });
});

describe('imessageAckSendCells', () => {
  const failedRows = (count: number, dayOffsetStep = DAY): string[] => {
    const lines: string[] = [];
    for (let i = 0; i < count; i += 1) {
      lines.push(row({ atMs: NOW_MS - i * dayOffsetStep, rowid: 100 + i, receipt: receiptOf(`f${i}`), send: 'failed' }));
    }
    return lines;
  };

  it('emits failed-send only at the recurring bars', () => {
    // 3 rows but all on one UTC day → no cell
    const sameDay = [
      row({ atMs: Date.parse('2026-11-20T01:00:00Z'), rowid: 1, receipt: receiptOf('a'), send: 'failed' }),
      row({ atMs: Date.parse('2026-11-20T05:00:00Z'), rowid: 2, receipt: receiptOf('b'), send: 'failed' }),
      row({ atMs: Date.parse('2026-11-20T09:00:00Z'), rowid: 3, receipt: receiptOf('c'), send: 'failed' }),
    ].join('\n');
    expect(imessageAckSendCells(foldImessageAckSendRows(sameDay, { nowMs: NOW_MS }))).toHaveLength(0);
    // 2 rows across 2 days → below MIN_ROWS
    const two = [
      row({ atMs: NOW_MS - DAY, rowid: 1, receipt: receiptOf('a'), send: 'failed' }),
      row({ atMs: NOW_MS - 2 * DAY, rowid: 2, receipt: receiptOf('b'), send: 'failed' }),
    ].join('\n');
    expect(imessageAckSendCells(foldImessageAckSendRows(two, { nowMs: NOW_MS }))).toHaveLength(0);
    // 3 rows across 2 days → cell
    const three = failedRows(3).join('\n');
    const cells = imessageAckSendCells(foldImessageAckSendRows(three, { nowMs: NOW_MS }));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({ kind: 'failed-send', rows: 3 });
    expect(cells[0]!.days.length).toBeGreaterThanOrEqual(IMESSAGE_ACK_SENDS_MIN_DAYS);
  });

  it('sent rows alone never emit', () => {
    const text = [
      row({ atMs: NOW_MS - DAY, send: 'sent' }),
      row({ atMs: NOW_MS - 2 * DAY, send: 'sent' }),
      row({ atMs: NOW_MS - 3 * DAY, send: 'sent' }),
    ].join('\n');
    const fold = foldImessageAckSendRows(text, { nowMs: NOW_MS });
    expect(fold.sentRows).toBe(3);
    expect(fold.failedRows).toBe(0);
    expect(imessageAckSendCells(fold)).toHaveLength(0);
  });
});

describe('imessageAckSendsBacklogItems', () => {
  const failedRows = (): string[] => [
    row({ atMs: NOW_MS - DAY, rowid: 11, receipt: receiptOf('1'), send: 'failed' }),
    row({ atMs: NOW_MS - 2 * DAY, rowid: 12, receipt: receiptOf('2'), send: 'failed' }),
    row({ atMs: NOW_MS - 3 * DAY, rowid: 13, receipt: receiptOf('3'), send: 'failed' }),
    row({ atMs: NOW_MS - DAY, rowid: 14, receipt: receiptOf('9'), send: 'sent' }),
  ];

  it('emits a failed-send item for the fleet repo only', async () => {
    const file = writeJournal(failedRows());
    expect(await imessageAckSendsBacklogItems({ repo: 'someone/else', journalPath: file, now: NOW })).toEqual([]);
    const items = await imessageAckSendsBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom', area: 'imessage-ack-sends-failed', priority: 3 });
    expect(items[0]!.id).toMatch(/^imessage-ack-sends-failed-send-/);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('never emits receipts or rowids into prompts', async () => {
    const file = writeJournal(failedRows());
    const items = await imessageAckSendsBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    for (const seed of ['1', '2', '3', '9']) {
      expect(items[0]!.prompt).not.toContain(receiptOf(seed));
    }
    expect(items[0]!.prompt).not.toContain('"rowid"');
    expect(items[0]!.prompt).toContain('3 \'failed\' send row(s)');
    expect(items[0]!.prompt).toContain('1 other in-window row(s) recorded \'sent\'');
  });

  it('yields nothing for a missing or malformed journal', async () => {
    expect(await imessageAckSendsBacklogItems({ repo: REPO, journalPath: join(home, 'nope.jsonl'), now: NOW })).toEqual([]);
    const file = writeJournal(['not json', '{"at":"x"}']);
    expect(await imessageAckSendsBacklogItems({ repo: REPO, journalPath: file, now: NOW })).toEqual([]);
  });

  it('states truncation as a lower bound on an oversized journal', async () => {
    // Fill past the tail bound with out-of-window 'sent' rows, then append
    // the recurring failed rows last so they sit inside the retained tail.
    const filler: string[] = [];
    for (let i = 0; i < 70_000; i += 1) {
      filler.push(row({ atMs: NOW_MS - 30 * DAY, rowid: 1_000_000 + i, receipt: receiptOf('f'), send: 'sent' }));
    }
    const file = writeJournal([...filler, ...failedRows()]);
    const items = await imessageAckSendsBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const cell = items.find((i) => i.area === 'imessage-ack-sends-failed');
    expect(cell).toBeDefined();
    expect(cell!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeJournal(failedRows());
    const first = await imessageAckSendsBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const second = await imessageAckSendsBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default journal path under the runs dir', async () => {
    writeJournal(failedRows(), 'custom-runs');
    const items = await imessageAckSendsBacklogItems({ repo: REPO, runsDir: join(home, 'custom-runs'), now: NOW });
    expect(items).toHaveLength(1);
  });

  it('appends ack-sends items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      process.env.ASHLR_RUNS_DIR = join(home, 'runs');
      writeJournal(failedRows());
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('imessage-ack-sends-'));
      expect(landed.length).toBeGreaterThanOrEqual(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('imessage-ack-sends-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('imessage-ack-sends-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
