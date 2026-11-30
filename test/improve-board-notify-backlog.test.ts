import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BOARD_NOTIFY_BACKLOG_MAX_ITEMS,
  BOARD_NOTIFY_MIN_UNITS,
  boardNotifyBacklogItems,
  foldBoardNotifyEvidence,
  parseBoardNotifyAttempt,
  parseBoardNotifyJournal,
} from '../src/core/improve/board-notify-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW_MS = Date.parse('2026-12-01T12:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;

let home: string;
let saved: Record<string, string | undefined>;
beforeEach(async () => {
  saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
  delete process.env.ASHLR_HOME;
  delete process.env.ASHLR_RUNS_DIR;
  home = await mkdtemp(join(tmpdir(), 'improve-boardnotify-'));
  process.env.HOME = home;
});
afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  await rm(home, { recursive: true, force: true });
});

const at = (day: string, hour = 8): string => `${day}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const D1 = '2026-11-28';
const D2 = '2026-11-29';
const D3 = '2026-11-30';

const row = (at: string, over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    v: 1, at, itemId: 'req-fake-1', state: 'BLOCKED', channel: 'slack',
    thread: 'T0FAKEWS/C0FAKECH/1700000000.000001', stage: 'send', outcome: 'refused',
    reason: 'thread-ref-unusable', ...over,
  });

const sendFail = (day: string, over: Record<string, unknown> = {}): string => row(at(day), over);
const sendUnavailable = (day: string, over: Record<string, unknown> = {}): string =>
  row(at(day), { outcome: 'unavailable', reason: 'sender-timeout', ...over });
const noSender = (day: string, over: Record<string, unknown> = {}): string =>
  row(at(day), { channel: 'telegram', outcome: 'no-sender', reason: 'no sender for channel telegram', ...over });
const planDrop = (day: string, reason = 'BLOCKED dropped: no dependency named', over: Record<string, unknown> = {}): string =>
  row(at(day), { stage: 'plan', outcome: 'drop', reason, ...over });
const alreadyNotified = (day: string): string =>
  planDrop(day, 'BLOCKED dropped: already notified');

/** Three rows across three UTC days — past both recurring bars for one cell. */
const recurring = (line: (day: string) => string): string[] => [line(D1), line(D2), line(D3)];

/** Write <home>/<name>/work-board-notify/attempts.jsonl; returns the runs dir. */
const runsDir = async (name: string, lines: readonly string[]): Promise<string> => {
  const dir = join(home, name, 'work-board-notify');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'attempts.jsonl'), lines.join('\n') + '\n');
  return join(home, name);
};

describe('parseBoardNotifyAttempt / parseBoardNotifyJournal', () => {
  it('accepts the writer contract and rejects off-contract rows', () => {
    const parsed = parseBoardNotifyAttempt(JSON.parse(row(at(D1))));
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      stage: 'send', outcome: 'refused', itemId: 'req-fake-1', state: 'BLOCKED',
      channel: 'slack', thread: 'T0FAKEWS/C0FAKECH/1700000000.000001', reason: 'thread-ref-unusable',
    });
    expect(parsed!.utcDay).toBe(D1);

    // Plan rows carry outcome 'drop'; null thread and empty reason are legal.
    const plan = parseBoardNotifyAttempt(JSON.parse(planDrop(D1, 'ASSIGNED dropped: no named owner', { thread: null, reason: '' })));
    expect(plan).toMatchObject({ stage: 'plan', outcome: 'drop', thread: null, reason: '' });

    for (const bad of [
      null, 'x', [],
      { ...JSON.parse(row(at(D1))), v: 2 },
      { ...JSON.parse(row(at(D1))), at: 'not-a-date' },
      { ...JSON.parse(row(at(D1))), itemId: '' },
      { ...JSON.parse(row(at(D1))), itemId: 'x'.repeat(129) },
      { ...JSON.parse(row(at(D1))), state: 'RUNNING' },
      { ...JSON.parse(row(at(D1))), state: 'RECEIVED' },
      { ...JSON.parse(row(at(D1))), channel: '' },
      { ...JSON.parse(row(at(D1))), channel: 'x'.repeat(65) },
      { ...JSON.parse(row(at(D1))), thread: 42 },
      { ...JSON.parse(row(at(D1))), thread: 'x'.repeat(257) },
      { ...JSON.parse(row(at(D1))), stage: 'deliver' },
      { ...JSON.parse(row(at(D1))), outcome: 'sent' },
      { ...JSON.parse(row(at(D1))), outcome: 'duplicate' },
      { ...JSON.parse(row(at(D1))), outcome: 'bogus' },
      { ...JSON.parse(planDrop(D1)), outcome: 'refused' },
      { ...JSON.parse(row(at(D1))), reason: 7 },
      { ...JSON.parse(row(at(D1))), reason: 'x'.repeat(257) },
    ]) {
      expect(parseBoardNotifyAttempt(bad)).toBeNull();
    }
    // A missing required key rejects the row.
    const noReason = JSON.parse(row(at(D1))) as Record<string, unknown>;
    delete noReason['reason'];
    expect(parseBoardNotifyAttempt(noReason)).toBeNull();
  });

  it('counts malformed and off-contract lines without guessing', () => {
    const { rows, invalidRows } = parseBoardNotifyJournal([
      'not json',
      '{"v":1}',
      row(at(D1)),
      '',
      row(at(D2), { outcome: 'sent' }),
    ].join('\n'));
    expect(rows).toHaveLength(1);
    expect(invalidRows).toBe(3);
  });
});

describe('foldBoardNotifyEvidence', () => {
  const rowsOf = (lines: readonly string[]) => parseBoardNotifyJournal(lines.join('\n')).rows;

  it('folds each adverse cell at the recurring bars and skips the dedupe drop', () => {
    const lines = [
      ...recurring((d) => sendFail(d)),
      ...recurring((d) => sendUnavailable(d)),
      ...recurring((d) => noSender(d)),
      ...recurring((d) => planDrop(d)),
      ...recurring((d) => planDrop(d, 'ASSIGNED dropped: no named owner', { itemId: 'req-fake-2' })),
      // The dedupe drop is the sent ledger working — never a cell.
      ...recurring(alreadyNotified),
    ];
    const folded = foldBoardNotifyEvidence(rowsOf(lines), { nowMs: NOW_MS });
    expect(folded.cells.map((c) => c.key).sort()).toEqual([
      'plan:assigned-no-owner',
      'plan:blocked-no-dependency',
      'send:slack:refused',
      'send:slack:unavailable',
      'send:telegram:no-sender',
    ]);
    const send = folded.cells.find((c) => c.key === 'send:slack:refused')!;
    expect(send.units).toBe(BOARD_NOTIFY_MIN_UNITS);
    expect(send.days.size).toBe(3);
    expect(send.samples).toEqual(['thread-ref-unusable']);
    const plan = folded.cells.find((c) => c.key === 'plan:blocked-no-dependency')!;
    expect(plan.samples).toEqual(['BLOCKED dropped: no dependency named']);
  });

  it('folds unknown plan-drop reasons into the other cell with samples', () => {
    const folded = foldBoardNotifyEvidence(rowsOf(recurring((d) =>
      planDrop(d, d === D2 ? 'VERIFIED dropped: something new' : 'ASSIGNED dropped: odd reason', { itemId: `i-${d}` })
    )), { nowMs: NOW_MS });
    expect(folded.cells.map((c) => c.key)).toEqual(['plan:other']);
    expect(folded.cells[0]!.samples).toEqual(['ASSIGNED dropped: odd reason', 'VERIFIED dropped: something new']);
  });

  it('stays quiet below the recurring bars and outside the window', () => {
    // Three rows on ONE UTC day only.
    const oneDay = foldBoardNotifyEvidence(rowsOf([
      sendFail('2026-11-30'), sendFail('2026-11-30'), sendFail('2026-11-30'),
    ]), { nowMs: NOW_MS });
    expect(oneDay.cells).toEqual([]);

    // Two rows across two days — under the units bar.
    const two = foldBoardNotifyEvidence(rowsOf([sendFail(D1), sendFail(D2)]), { nowMs: NOW_MS });
    expect(two.cells).toEqual([]);

    // Old rows outside the 7-day window never count.
    const ancient = foldBoardNotifyEvidence(rowsOf([
      row(at('2026-11-20')), row(at('2026-11-21')), row(at('2026-11-22')),
      row(at('2026-11-23')), row(at('2026-11-24')),
    ]), { nowMs: NOW_MS });
    expect(ancient.records).toBe(0);
    expect(ancient.outsideWindow).toBe(5);
    expect(ancient.cells).toEqual([]);
  });

  it('caps distinct samples and counts the overflow', () => {
    const reasons = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
    const lines = reasons.flatMap((r, i) => [
      row(at(i % 2 === 0 ? D1 : D2), { reason: r, itemId: `i-${i}` }),
      row(at(i % 2 === 0 ? D2 : D3), { reason: r, itemId: `i-${i}` }),
      row(at(D3), { reason: r, itemId: `i-${i}` }),
    ]);
    const folded = foldBoardNotifyEvidence(rowsOf(lines), { nowMs: NOW_MS });
    const cell = folded.cells.find((c) => c.key === 'send:slack:refused')!;
    expect(cell.samples).toHaveLength(4);
    expect(cell.sampleOverflow).toBe(true);
  });
});

describe('boardNotifyBacklogItems', () => {
  it('emits one item per recurring cell with stable ids, prompts and metadata', async () => {
    const lines = [
      ...recurring((d) => sendFail(d)),
      ...recurring((d) => noSender(d)),
      ...recurring((d) => planDrop(d)),
      ...recurring(alreadyNotified),
    ];
    const dir = await runsDir('runs-all', lines);
    const items = await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(3);
    const ids = items.map((i) => i.id);
    expect(ids).toContain('boardnotify-plan-blocked-no-dependency');
    expect(ids.some((id) => /^boardnotify-send-[0-9a-f]{12}-refused$/.test(id))).toBe(true);
    expect(ids.some((id) => /^boardnotify-send-[0-9a-f]{12}-no-sender$/.test(id))).toBe(true);
    expect(new Set(ids).size).toBe(3);
    expect(items.every((i) => i.priority === 3 && i.area === 'board-notify' && i.repo === 'ashlrai/phantom')).toBe(true);
    expect(items.every((i) => validBacklogItem(i) !== null)).toBe(true);

    const send = items.find((i) => i.id.endsWith('-refused'))!;
    expect(send.title).toContain('slack');
    expect(send.title).toContain('refused');
    expect(send.prompt).toContain('attempts.jsonl');
    expect(send.prompt).toContain('work-board-notify');
    expect(send.prompt).toContain('thread-ref-unusable');
    expect(send.prompt).toContain('sent.jsonl');
    expect(send.prompt).toContain('no-change');

    const noSenderItem = items.find((i) => i.id.endsWith('-no-sender'))!;
    expect(noSenderItem.title).toContain('telegram');
    expect(noSenderItem.prompt).toContain('no sender is wired');

    const plan = items.find((i) => i.id === 'boardnotify-plan-blocked-no-dependency')!;
    expect(plan.title).toContain('BLOCKED');
    expect(plan.prompt).toContain('no dependency named');
    expect(plan.prompt).toContain('collectBusWorkItemEvidence');

    // Deterministic cap respected.
    expect(items.length).toBeLessThanOrEqual(Math.min(BOARD_NOTIFY_BACKLOG_MAX_ITEMS, 25));
    const limited = await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS), limit: 2 });
    expect(limited).toHaveLength(2);
  });

  it('emits nothing below the bars, on missing or unreadable journals, or for another repository', async () => {
    // Below the units bar: two rows across two days.
    const few = await runsDir('runs-few', [sendFail(D1), sendFail(D2)]);
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: few, now: new Date(NOW_MS) })).toEqual([]);

    // Below the days bar: three rows on one UTC day.
    const oneDay = await runsDir('runs-oneday', [
      sendFail('2026-11-30'), sendFail('2026-11-30'), sendFail('2026-11-30'),
    ]);
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: oneDay, now: new Date(NOW_MS) })).toEqual([]);

    // Missing runs dir and missing journal.
    const empty = await runsDir('runs-empty', []);
    await rm(join(empty, 'work-board-notify', 'attempts.jsonl'));
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: empty, now: new Date(NOW_MS) })).toEqual([]);
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW_MS) })).toEqual([]);

    // A directory where the journal should be is not a file.
    const dirAsFile = join(home, 'runs-dirfile');
    await mkdir(join(dirAsFile, 'work-board-notify', 'attempts.jsonl'), { recursive: true });
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dirAsFile, now: new Date(NOW_MS) })).toEqual([]);

    // Garbage lines are not evidence.
    const junk = await runsDir('runs-junk', ['not json', '{"v":1}', '']);
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: junk, now: new Date(NOW_MS) })).toEqual([]);

    // Another repository never inherits this install's evidence.
    const dir = await runsDir('runs-repo', recurring((d) => sendFail(d)));
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: new Date(NOW_MS) })).toEqual([]);
    expect(await boardNotifyBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: new Date(NOW_MS) })).toHaveLength(1);
  });

  it('honours the stateDir override and ASHLR_RUNS_DIR precedence', async () => {
    const dir = await runsDir('runs-override', recurring((d) => sendFail(d)));
    const stateDir = join(dir, 'work-board-notify');
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', stateDir, now: new Date(NOW_MS) })).toHaveLength(1);

    // ASHLR_RUNS_DIR resolves the same default the writer uses.
    process.env.ASHLR_RUNS_DIR = dir;
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW_MS) })).toHaveLength(1);
    // An explicit runsDir beats the env value.
    const other = await runsDir('runs-other', []);
    expect(await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: other, now: new Date(NOW_MS) })).toEqual([]);
  });

  it('states truncated tails as lower bounds and scrubs journal strings in prompts', async () => {
    // >512 KiB of retained rows: the bounded tail drops the oldest bytes.
    const filler: string[] = [];
    for (let i = 0; i < 2400; i += 1) {
      filler.push(row(at(D1, i % 24), { reason: `pad-${i}-${'x'.repeat(120)}`, itemId: `pad-${i}` }));
    }
    const dir = await runsDir('runs-big', [...filler, ...recurring((d) => sendFail(d))]);
    const items = await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((i) => i.prompt.includes('lower bound'))).toBe(true);
  }, 30_000);

  it('scrubs secret-shaped text out of journal reasons before it reaches a prompt', async () => {
    const token = '123456789:AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHJ';
    const dir = await runsDir('runs-secret', recurring((d) =>
      row(at(d), { reason: `sender said ${token}` })));
    const items = await boardNotifyBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).not.toContain(token);
    expect(items[0]!.prompt).toContain('[REDACTED]');
  });

  it('derives stable ids so a refresh re-adds nothing', async () => {
    const dir = await runsDir('runs-stable', [...recurring((d) => sendFail(d)), ...recurring((d) => planDrop(d))]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW_MS) };
    const first = await boardNotifyBacklogItems(opts);
    const second = await boardNotifyBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
  });

  it('appends board-notify items through discovery and dedupes on refresh', async () => {
    const runs = join(home, '.ashlr-runs');
    const stateDir = join(runs, 'work-board-notify');
    await mkdir(stateDir, { recursive: true });
    // discoverBacklog anchors the evidence window on the wall clock, so
    // the fixtures use days relative to real now — three distinct UTC
    // days inside the window, like the fixed-date fixtures above.
    const dayAgo = (days: number): string => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);
    const recent = (make: (day: string) => string): string[] => [1, 2, 3].map((d) => make(`${dayAgo(d)}T08:00:00.000Z`));
    const lines = [
      ...recent((iso) => row(iso)),
      ...recent((iso) => row(iso, { stage: 'plan', outcome: 'drop', reason: 'BLOCKED dropped: no dependency named' })),
    ];
    await writeFile(join(stateDir, 'attempts.jsonl'), lines.join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const notifyItems = first.items.filter((i) => i.id.startsWith('boardnotify-'));
    expect(notifyItems).toHaveLength(2);
    expect(notifyItems.map((i) => i.id)).toContain('boardnotify-plan-blocked-no-dependency');
    expect(notifyItems.some((i) => /^boardnotify-send-[0-9a-f]{12}-refused$/.test(i.id))).toBe(true);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(notifyItems)).toBe(2);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('boardnotify-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('boardnotify-'))).toHaveLength(2);
  });
});
