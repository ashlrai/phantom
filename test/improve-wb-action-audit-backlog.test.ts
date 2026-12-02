import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WB_ACTION_AUDIT_MAX_LINES,
  WB_ACTION_AUDIT_MIN_DAYS,
  WB_ACTION_AUDIT_MIN_ROWS,
  WB_ACTION_AUDIT_TAIL_BYTES,
  foldWbAuditRows,
  parseWbAuditJournal,
  parseWbAuditJournalEntry,
  wbActionAuditBacklogItems,
  wbActionAuditCells,
} from '../src/core/improve/wb-action-audit-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const J = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Fixed evaluation instant; fixture timestamps are ISO-8601 UTC like the writer's `at`. */
const NOW_MS = Date.parse('2026-11-23T12:00:00.000Z');
const NOW = new Date(NOW_MS);
const iso = (ms: number): string => new Date(ms).toISOString();
const REPO = 'ashlrai/phantom';

let home: string;
let savedHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'wb-action-audit-backlog-'));
  savedHome = process.env['HOME'];
});
afterEach(async () => {
  if (savedHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = savedHome;
  await rm(home, { recursive: true, force: true });
});

/** One row in the writer's journal shape — audit() emits {v:1, at, action, outcome}. */
function row(spec: {
  atMs?: number;
  action?: string;
  outcome?: string;
  extra?: Record<string, unknown>;
}): string {
  const o: Record<string, unknown> = {
    v: 1,
    at: iso(spec.atMs ?? NOW_MS),
    action: spec.action ?? 'job.stop',
    outcome: spec.outcome ?? 'unavailable',
    ...spec.extra,
  };
  return J(o);
}

/** Write journal text to <dir>/audit.jsonl and return its path. */
function writeJournal(lines: string[], dir = join(home, 'wb')): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'audit.jsonl');
  writeFileSync(file, lines.join('\n') + '\n');
  return file;
}

/** Write journal text to the production default location <home>/.ashlr/wb/audit.jsonl. */
function writeDefaultJournal(lines: string[]): void {
  writeJournal(lines, join(home, '.ashlr', 'wb'));
}

/** Three 'unavailable' rows for one action across three UTC days — the recurring cell. */
function recurringUnavailable(action = 'job.stop'): string[] {
  return [
    row({ atMs: NOW_MS - DAY, action, outcome: 'unavailable' }),
    row({ atMs: NOW_MS - 2 * DAY, action, outcome: 'unavailable' }),
    row({ atMs: NOW_MS - 3 * DAY, action, outcome: 'unavailable' }),
  ];
}

describe('parseWbAuditJournalEntry', () => {
  it('accepts the writer contract and rejects off-contract rows', () => {
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'job.stop', outcome: 'unavailable' })).not.toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'invalid', outcome: 'refused' })).not.toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'steer.note', outcome: 'apply-attempt' })).not.toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'job.stop', outcome: 'unavailable', future: 'field' })).not.toBeNull();
    expect(parseWbAuditJournalEntry({ v: 2, at: iso(NOW_MS), action: 'job.stop', outcome: 'unavailable' })).toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: 'not-a-date', action: 'job.stop', outcome: 'unavailable' })).toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, action: 'job.stop', outcome: 'unavailable' })).toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'job.delete', outcome: 'unavailable' })).toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: 'job.stop', outcome: 'exploded' })).toBeNull();
    expect(parseWbAuditJournalEntry({ v: 1, at: iso(NOW_MS), action: '', outcome: 'unavailable' })).toBeNull();
    expect(parseWbAuditJournalEntry('nope')).toBeNull();
    expect(parseWbAuditJournalEntry(null)).toBeNull();
  });

  it('counts malformed lines and off-contract rows without guessing', () => {
    const parsed = parseWbAuditJournal([
      'not json',
      row({ outcome: 'unavailable' }),
      J({ v: 1, at: iso(NOW_MS), action: 'job.delete', outcome: 'unavailable' }),
      '',
    ].join('\n'));
    expect(parsed.rows).toHaveLength(1);
    expect(parsed.invalidRows).toBe(2);
    expect(parsed.droppedLines).toBe(0);
  });

  it('keeps only the line cap and reports the dropped older lines', () => {
    const lines = Array.from({ length: WB_ACTION_AUDIT_MAX_LINES + 5 }, (_, i) =>
      row({ atMs: NOW_MS - i * 60_000, action: 'reap.count', outcome: 'completed' }));
    const parsed = parseWbAuditJournal(lines.join('\n'));
    expect(parsed.rows).toHaveLength(WB_ACTION_AUDIT_MAX_LINES);
    expect(parsed.droppedLines).toBe(5);
    // The kept window is the newest lines: the five oldest rows were dropped.
    expect(parsed.rows[0]!.atMs).toBe(NOW_MS - 5 * 60_000);
    expect(parsed.rows[parsed.rows.length - 1]!.atMs).toBe(NOW_MS - (WB_ACTION_AUDIT_MAX_LINES + 4) * 60_000);
  });
});

describe('foldWbAuditRows', () => {
  it('classes adverse cells and keeps attempts, completions and outside rows as context', () => {
    const text = [
      row({ atMs: NOW_MS - DAY, action: 'job.stop', outcome: 'apply-attempt' }),
      row({ atMs: NOW_MS - DAY, action: 'job.stop', outcome: 'unavailable' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'steer.note', outcome: 'replay' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'invalid', outcome: 'refused' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'reap.count', outcome: 'dry-run-attempt' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'reap.count', outcome: 'completed' }),
      row({ atMs: NOW_MS - 30 * DAY, action: 'job.stop', outcome: 'unavailable' }), // outside
      'not json',
    ].join('\n');
    const fold = foldWbAuditRows(text, { nowMs: NOW_MS });
    expect(fold.rows).toBe(6);
    expect(fold.attemptRows).toBe(2);
    expect(fold.dryRunAttemptRows).toBe(1);
    expect(fold.applyAttemptRows).toBe(1);
    expect(fold.completedRows).toBe(1);
    expect(fold.outsideWindow).toBe(1);
    expect(fold.invalidRows).toBe(1);
    expect(fold.cells.size).toBe(3);
    const stop = fold.cells.get('job.stopunavailable');
    expect(stop).toMatchObject({ action: 'job.stop', outcome: 'unavailable', rows: 1 });
    const replay = fold.cells.get('steer.notereplay');
    expect(replay).toMatchObject({ action: 'steer.note', outcome: 'replay', rows: 1 });
    const refused = fold.cells.get('invalidrefused');
    expect(refused).toMatchObject({ action: 'invalid', outcome: 'refused', rows: 1 });
  });
});

describe('wbActionAuditCells', () => {
  it('emits a cell only at the row and day bars', () => {
    // 3 rows all on one UTC day → below the day bar
    const sameDay = [
      row({ atMs: Date.parse('2026-11-20T01:00:00Z'), action: 'job.stop', outcome: 'unavailable' }),
      row({ atMs: Date.parse('2026-11-20T05:00:00Z'), action: 'job.stop', outcome: 'unavailable' }),
      row({ atMs: Date.parse('2026-11-20T09:00:00Z'), action: 'job.stop', outcome: 'unavailable' }),
    ].join('\n');
    expect(wbActionAuditCells(foldWbAuditRows(sameDay, { nowMs: NOW_MS }))).toHaveLength(0);
    // 2 rows across 2 days → below MIN_ROWS
    const two = [
      row({ atMs: NOW_MS - DAY, action: 'job.stop', outcome: 'unavailable' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'job.stop', outcome: 'unavailable' }),
    ].join('\n');
    expect(wbActionAuditCells(foldWbAuditRows(two, { nowMs: NOW_MS }))).toHaveLength(0);
    // 3 rows across 3 days → cell
    const three = recurringUnavailable().join('\n');
    const cells = wbActionAuditCells(foldWbAuditRows(three, { nowMs: NOW_MS }));
    expect(cells).toHaveLength(1);
    expect(cells[0]).toMatchObject({
      action: 'job.stop', outcome: 'unavailable', rows: WB_ACTION_AUDIT_MIN_ROWS,
      records: WB_ACTION_AUDIT_MIN_ROWS, attemptContext: 0, completedContext: 0,
    });
    expect(cells[0]!.days.length).toBeGreaterThanOrEqual(WB_ACTION_AUDIT_MIN_DAYS);
  });

  it('splits cells by action and outcome and never emits the healthy path', () => {
    const text = [
      ...recurringUnavailable('job.stop'),
      row({ atMs: NOW_MS - DAY, action: 'steer.note', outcome: 'apply-attempt' }),
      row({ atMs: NOW_MS - DAY, action: 'steer.note', outcome: 'replay' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'steer.note', outcome: 'replay' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'steer.note', outcome: 'replay' }),
      row({ atMs: NOW_MS - DAY, action: 'invalid', outcome: 'refused' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'invalid', outcome: 'refused' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'invalid', outcome: 'refused' }),
      // Healthy-path storms on other actions never form cells.
      row({ atMs: NOW_MS - DAY, action: 'queue.hold', outcome: 'dry-run-attempt' }),
      row({ atMs: NOW_MS - DAY, action: 'queue.hold', outcome: 'completed' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'queue.hold', outcome: 'apply-attempt' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'queue.hold', outcome: 'completed' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'queue.hold', outcome: 'completed' }),
    ].join('\n');
    const cells = wbActionAuditCells(foldWbAuditRows(text, { nowMs: NOW_MS }));
    expect(cells.map((c) => `${c.action}:${c.outcome}`)).toEqual([
      'invalid:refused',
      'job.stop:unavailable',
      'steer.note:replay',
    ]);
    const stop = cells.find((c) => c.action === 'job.stop')!;
    // The healthy-path rows on queue.hold and the steer.note attempt
    // count as context on every cell.
    expect(stop.attemptContext).toBe(3);
    expect(stop.completedContext).toBe(3);
    expect(stop.records).toBe(15);
  });

  it('marks cells lowerBound when told the tail truncated', () => {
    const fold = foldWbAuditRows(recurringUnavailable().join('\n'), { nowMs: NOW_MS });
    expect(wbActionAuditCells(fold, true)[0]!.lowerBound).toBe(true);
    expect(wbActionAuditCells(fold, false)[0]!.lowerBound).toBe(false);
  });
});

describe('wbActionAuditBacklogItems', () => {
  it('emits an item for the fleet repo only', async () => {
    const file = writeJournal(recurringUnavailable());
    expect(await wbActionAuditBacklogItems({ repo: 'someone/else', journalPath: file, now: NOW })).toEqual([]);
    const items = await wbActionAuditBacklogItems({ repo: 'AshlrAI/Phantom', journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ repo: 'AshlrAI/Phantom', area: 'wb-action-unavailable', priority: 3 });
    expect(items[0]!.id).toMatch(/^wb-action-audit-job\.stop-unavailable-/);
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('quotes the recorded counts and names the action and outcome in the prompt', async () => {
    const file = writeJournal([
      ...recurringUnavailable('job.stop'),
      row({ atMs: NOW_MS - HOUR, action: 'reap.count', outcome: 'completed' }),
    ]);
    const items = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('job.stop');
    expect(items[0]!.prompt).toContain("'unavailable' row(s) for action 'job.stop'");
    expect(items[0]!.prompt).toContain('3 UTC day(s)');
    expect(items[0]!.prompt).toContain('POST /api/wb/v1/action');
    expect(items[0]!.prompt).toContain('runSteerAction');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits the refused cell with the invalid-action framing', async () => {
    const file = writeJournal([
      row({ atMs: NOW_MS - DAY, action: 'invalid', outcome: 'refused' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'invalid', outcome: 'refused' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'invalid', outcome: 'refused' }),
    ]);
    const items = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'wb-action-refused' });
    expect(items[0]!.id).toMatch(/^wb-action-audit-invalid-refused-/);
    expect(items[0]!.prompt).toContain("400 'invalid action'");
    expect(items[0]!.prompt).toContain('off-contract');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits the invalid-action unavailable cell with the safety-check framing', async () => {
    const file = writeJournal([
      row({ atMs: NOW_MS - DAY, action: 'invalid', outcome: 'unavailable' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'invalid', outcome: 'unavailable' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'invalid', outcome: 'unavailable' }),
    ]);
    const items = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'wb-action-unavailable' });
    expect(items[0]!.prompt).toContain('Unsafe directory');
    expect(items[0]!.prompt).toContain('install-level fault');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('emits the replay cell pointing at the nonce fence', async () => {
    const file = writeJournal([
      row({ atMs: NOW_MS - DAY, action: 'queue.reprioritize', outcome: 'replay' }),
      row({ atMs: NOW_MS - 2 * DAY, action: 'queue.reprioritize', outcome: 'replay' }),
      row({ atMs: NOW_MS - 3 * DAY, action: 'queue.reprioritize', outcome: 'replay' }),
    ]);
    const items = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ area: 'wb-action-replay' });
    expect(items[0]!.prompt).toContain('nonce already used');
    expect(items[0]!.prompt).toContain('freshNonce');
    expect(validBacklogItem(items[0]!)).not.toBeNull();
  });

  it('yields nothing for a missing or malformed journal', async () => {
    expect(await wbActionAuditBacklogItems({ repo: REPO, journalPath: join(home, 'nope.jsonl'), now: NOW })).toEqual([]);
    const file = writeJournal(['not json', '{"v":1,"at":"x"}']);
    expect(await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW })).toEqual([]);
  });

  it('states a lower bound when the byte tail truncated the journal', async () => {
    // Pad the journal past the 256 KiB tail bound with healthy rows,
    // then append the recurring adverse cell inside the retained tail —
    // the fold must mark it a lower bound.
    const noise: string[] = [];
    for (let i = 0; i < 3200; i += 1) {
      noise.push(row({ atMs: NOW_MS - HOUR, action: 'reap.count', outcome: 'completed' }));
    }
    const file = writeJournal([...noise, ...recurringUnavailable()]);
    expect(statSync(file).size).toBeGreaterThan(WB_ACTION_AUDIT_TAIL_BYTES);
    const items = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const cell = items.find((i) => i.area === 'wb-action-unavailable');
    expect(cell).toBeDefined();
    expect(cell!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const file = writeJournal(recurringUnavailable());
    const first = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    const second = await wbActionAuditBacklogItems({ repo: REPO, journalPath: file, now: NOW });
    expect(first).toHaveLength(1);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('reads the default journal path under the wb directory', async () => {
    writeDefaultJournal(recurringUnavailable());
    const items = await wbActionAuditBacklogItems({ repo: REPO, homeDir: home, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('follows $HOME like the writer\'s homedir() default', async () => {
    writeDefaultJournal(recurringUnavailable());
    process.env['HOME'] = home;
    const items = await wbActionAuditBacklogItems({ repo: REPO, now: NOW });
    expect(items).toHaveLength(1);
  });

  it('appends wb-action-audit items through discovery and dedupes on refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    try {
      // discoverBacklog calls the feed with no path overrides, so the feed
      // resolves <os.homedir()>/.ashlr/wb — under vitest the process-home
      // fixture makes os.homedir() follow process.env.HOME, so relocate HOME
      // to this test's temp dir and place the journal at .ashlr/wb.
      process.env['HOME'] = home;
      writeDefaultJournal(recurringUnavailable());
      const greenGh = async (args: string[]) => {
        const p = args[4] ?? '';
        if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
        return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
      };
      const first = await discoverBacklog(REPO, { gh: greenGh });
      const landed = first.items.filter((i) => i.id.startsWith('wb-action-audit-'));
      expect(landed.length).toBeGreaterThanOrEqual(1);
      expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
      expect(appendUserBacklogItems(landed)).toBe(landed.length);
      const second = await discoverBacklog(REPO, { gh: greenGh });
      expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('wb-action-audit-')))).toBe(0);
      expect(readUserBacklogItems().filter((i) => i.id.startsWith('wb-action-audit-'))).toHaveLength(landed.length);
    } finally {
      vi.useRealTimers();
    }
  });
});
