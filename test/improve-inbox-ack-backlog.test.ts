import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyInboxAckRow,
  foldInboxAckCells,
  inboxAckBacklogItems,
  INBOX_ACK_MAX_ITEMS,
  INBOX_ACK_MIN_DAYS,
  INBOX_ACK_MIN_ENTRIES,
  INBOX_ACK_STUCK_MS,
  INBOX_ACK_WINDOW_HOURS,
} from '../src/core/improve/inbox-ack-backlog.js';
import { discoverBacklog } from '../src/core/improve/discover.js';
import { appendUserBacklogItems, readUserBacklogItems, validBacklogItem } from '../src/core/cloud/backlog.js';

const NOW = Date.parse('2026-11-24T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

/** A channel-tagged entry line: ISO stamp, [src:channel id:...], body. */
const chan = (iso: string, channel: string, id: string, body = 'please look at this'): string =>
  `${iso} [src:${channel} id:${id}] ${body}`;
/** A legacy unmarked entry: the `## <date> <time> ET (...)` heading shape. */
const legacy = (et: string, note = 'old style note'): string =>
  `## ${et} ET (${note})`;
/** An ack-ledger row as acknowledgeInboxEntries writes it. */
const ackRow = (entryId: string, status: 'acked' | 'skipped', reason?: string): string =>
  JSON.stringify({ entryId, status, ...(reason ? { reason } : {}) });

describe('classifyInboxAckRow', () => {
  const base = { state: 'pending' as const, channel: 'slack', reason: undefined };

  it('returns null for delivered and in-flight rows', () => {
    expect(classifyInboxAckRow({ ...base, state: 'acked' }, NOW, NOW, INBOX_ACK_STUCK_MS)).toBeNull();
    expect(classifyInboxAckRow(base, NOW - 60_000, NOW, INBOX_ACK_STUCK_MS)).toBeNull();
    // At the stuck bar exactly is still in flight — the bar is strict.
    expect(classifyInboxAckRow(base, NOW - INBOX_ACK_STUCK_MS, NOW, INBOX_ACK_STUCK_MS)).toBeNull();
  });

  it('classifies a pending entry past the stuck bar', () => {
    expect(classifyInboxAckRow(base, NOW - INBOX_ACK_STUCK_MS - 1, NOW, INBOX_ACK_STUCK_MS))
      .toEqual({ kind: 'stuck', channel: 'slack' });
  });

  it('classifies a channel skip as no-sender', () => {
    expect(classifyInboxAckRow({ ...base, state: 'skipped', reason: 'channel has no sender' }, NOW, NOW, INBOX_ACK_STUCK_MS))
      .toEqual({ kind: 'no-sender', channel: 'slack' });
  });

  it('classifies unmarked entries as no-channel whether pending-read or ledger-skipped', () => {
    const noChannel = { state: 'no-channel' as const, channel: null, reason: 'came from an unlabelled source; no reply channel wired, answered in PLAN-LOG' };
    expect(classifyInboxAckRow(noChannel, NOW, NOW, INBOX_ACK_STUCK_MS)).toEqual({ kind: 'no-channel', channel: null });
    const legacySkip = { state: 'skipped' as const, channel: null, reason: 'legacy entry has no channel' };
    expect(classifyInboxAckRow(legacySkip, NOW, NOW, INBOX_ACK_STUCK_MS)).toEqual({ kind: 'no-channel', channel: null });
    // An acked unmarked entry is delivered, never evidence.
    expect(classifyInboxAckRow({ ...noChannel, state: 'acked' as const }, NOW, NOW, INBOX_ACK_STUCK_MS)).toBeNull();
  });
});

describe('foldInboxAckCells', () => {
  it('groups by kind and channel, counts entries and spans days', () => {
    const T0 = Date.parse('2026-11-23T10:00:00.000Z');
    const cells = foldInboxAckCells([
      { kind: 'no-sender', channel: 'slack', atMs: T0 },
      { kind: 'no-sender', channel: 'slack', atMs: T0 + 60_000 },
      { kind: 'no-sender', channel: 'telegram', atMs: T0 },
      { kind: 'no-channel', channel: null, atMs: T0 - DAY },
      { kind: 'stuck', channel: 'slack', atMs: T0 + DAY },
    ]);
    expect(cells.map((c) => [c.kind, c.channel, c.entries, c.days])).toEqual([
      ['no-sender', 'slack', 2, 1],
      ['no-channel', null, 1, 1],
      ['no-sender', 'telegram', 1, 1],
      ['stuck', 'slack', 1, 1],
    ]);
    const slack = cells[0]!;
    expect(slack.firstSeen).toBe(new Date(T0).toISOString());
    expect(slack.lastSeen).toBe(new Date(T0 + 60_000).toISOString());
    expect(slack.lowerBound).toBe(false);
  });

  it('marks cells as lower bounds when the reads were truncated', () => {
    const cells = foldInboxAckCells([{ kind: 'no-channel', channel: null, atMs: NOW }], true);
    expect(cells[0]!.lowerBound).toBe(true);
  });
});

describe('inboxAckBacklogItems', () => {
  let home: string;
  let saved: { HOME?: string; ASHLR_HOME?: string; ASHLR_RUNS_DIR?: string };

  beforeEach(async () => {
    saved = { HOME: process.env.HOME, ASHLR_HOME: process.env.ASHLR_HOME, ASHLR_RUNS_DIR: process.env.ASHLR_RUNS_DIR };
    delete process.env.ASHLR_HOME;
    delete process.env.ASHLR_RUNS_DIR;
    home = await mkdtemp(join(tmpdir(), 'inbox-ack-backlog-'));
    process.env.HOME = home;
  });
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });

  /** Write a scratch runs dir: leader/MASON-INBOX.md plus an optional ack ledger. */
  async function runs(name: string, inbox: string, ledger?: string[]): Promise<string> {
    const dir = join(home, name);
    await mkdir(join(dir, 'leader'), { recursive: true });
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'leader', 'MASON-INBOX.md'), inbox);
    if (ledger !== undefined) await writeFile(join(dir, 'queue', 'inbox-acks.jsonl'), ledger.join('\n') + '\n');
    return dir;
  }

  it('emits an item for recurring channel skips', async () => {
    const dir = await runs('r1', [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'e1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'e2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'e3'),
    ].join('\n') + '\n', [
      ackRow('e1', 'skipped', 'channel has no sender'),
      ackRow('e2', 'skipped', 'channel has no sender'),
      ackRow('e3', 'skipped', 'channel has no sender'),
    ]);
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item).toMatchObject({ priority: 3, repo: 'ashlrai/phantom', area: 'inbox-acks' });
    expect(item!.id).toMatch(/^fleet-inbox-ack-[0-9a-f]{16}$/);
    expect(item!.title).toContain('slack');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item!.prompt).toContain('inbox-acks.jsonl');
    expect(item!.prompt).toContain('MASON-INBOX.md');
    expect(item!.prompt).toContain('no-change');
    // Entry text never reaches the prompt.
    expect(item!.prompt).not.toContain('please look at this');
  });

  it('emits an item for recurring unmarked entries', async () => {
    const dir = await runs('r2', [
      legacy('2026-11-23 10:00'),
      legacy('2026-11-23 15:00'),
      legacy('2026-11-22 09:00'),
    ].join('\n\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('no ack channel');
    expect(items[0]!.prompt).toContain('no-channel');
  });

  it('emits an item for entries pending past the stuck bar', async () => {
    // 30h and 50h old — past INBOX_ACK_STUCK_MS but inside the window; no ledger rows, no replies.
    const dir = await runs('r3', [
      chan('2026-11-23T06:00:00.000Z', 'telegram', 'p1'),
      chan('2026-11-23T08:00:00.000Z', 'telegram', 'p2'),
      chan('2026-11-22T10:00:00.000Z', 'telegram', 'p3'),
    ].join('\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('telegram');
    expect(items[0]!.prompt).toContain('stuck');
  });

  it('emits nothing for delivered, young pending, or below-bar evidence', async () => {
    const dir = await runs('r4', [
      // acked via the ledger
      chan('2026-11-23T10:00:00.000Z', 'slack', 'a1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'a2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'a3'),
      // pending but only minutes old — in flight, never evidence
      chan('2026-11-24T11:30:00.000Z', 'slack', 'y1'),
      chan('2026-11-24T11:45:00.000Z', 'slack', 'y2'),
      chan('2026-11-24T11:50:00.000Z', 'slack', 'y3'),
    ].join('\n') + '\n', [
      ackRow('a1', 'acked'), ackRow('a2', 'acked'), ackRow('a3', 'acked'),
    ]);
    expect(await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) })).toEqual([]);
    // Below the entry bar: two skips only.
    const thin = await runs('r5', [
      chan('2026-11-23T10:00:00.000Z', 'slack', 't1'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 't2'),
    ].join('\n') + '\n', [
      ackRow('t1', 'skipped', 'channel has no sender'),
      ackRow('t2', 'skipped', 'channel has no sender'),
    ]);
    expect(await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: thin, now: new Date(NOW) })).toEqual([]);
    // Below the day bar: three skips all on one UTC day.
    const sameDay = await runs('r6', [
      chan('2026-11-23T01:00:00.000Z', 'slack', 's1'),
      chan('2026-11-23T05:00:00.000Z', 'slack', 's2'),
      chan('2026-11-23T09:00:00.000Z', 'slack', 's3'),
    ].join('\n') + '\n', [
      ackRow('s1', 'skipped', 'channel has no sender'),
      ackRow('s2', 'skipped', 'channel has no sender'),
      ackRow('s3', 'skipped', 'channel has no sender'),
    ]);
    expect(await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: sameDay, now: new Date('2026-11-23T12:00:00.000Z') })).toEqual([]);
    expect(INBOX_ACK_MIN_ENTRIES).toBe(3);
    expect(INBOX_ACK_MIN_DAYS).toBe(2);
    expect(INBOX_ACK_WINDOW_HOURS).toBe(168);
    expect(INBOX_ACK_STUCK_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('emits nothing for a missing inbox or another repository', async () => {
    expect(await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: join(home, 'no-such'), now: new Date(NOW) })).toEqual([]);
    const dir = await runs('r7', [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'e1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'e2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'e3'),
    ].join('\n') + '\n', [
      ackRow('e1', 'skipped', 'channel has no sender'),
      ackRow('e2', 'skipped', 'channel has no sender'),
      ackRow('e3', 'skipped', 'channel has no sender'),
    ]);
    expect(await inboxAckBacklogItems({ repo: 'ashlrai/other', runsDir: dir, now: new Date(NOW) })).toEqual([]);
    expect(await inboxAckBacklogItems({ repo: 'AshlrAI/Phantom', runsDir: dir, now: new Date(NOW) })).toHaveLength(1);
  });

  it('reads the default runs dir under the home when no override is given', async () => {
    const dir = join(home, '.ashlr-runs');
    await mkdir(join(dir, 'leader'), { recursive: true });
    await mkdir(join(dir, 'queue'), { recursive: true });
    await writeFile(join(dir, 'leader', 'MASON-INBOX.md'), [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'e1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'e2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'e3'),
    ].join('\n') + '\n');
    await writeFile(join(dir, 'queue', 'inbox-acks.jsonl'), [
      ackRow('e1', 'skipped', 'channel has no sender'),
      ackRow('e2', 'skipped', 'channel has no sender'),
      ackRow('e3', 'skipped', 'channel has no sender'),
    ].join('\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('slack');
  });

  it('honours ASHLR_RUNS_DIR and an empty env value falls back to the home runs dir', async () => {
    const custom = join(home, 'custom-runs');
    await mkdir(join(custom, 'leader'), { recursive: true });
    await mkdir(join(custom, 'queue'), { recursive: true });
    await writeFile(join(custom, 'leader', 'MASON-INBOX.md'), [
      chan('2026-11-23T10:00:00.000Z', 'bus', 'c1'),
      chan('2026-11-23T11:00:00.000Z', 'bus', 'c2'),
      chan('2026-11-22T10:00:00.000Z', 'bus', 'c3'),
    ].join('\n') + '\n');
    await writeFile(join(custom, 'queue', 'inbox-acks.jsonl'), [
      ackRow('c1', 'skipped', 'channel has no sender'),
      ackRow('c2', 'skipped', 'channel has no sender'),
      ackRow('c3', 'skipped', 'channel has no sender'),
    ].join('\n') + '\n');
    process.env.ASHLR_RUNS_DIR = custom;
    const viaEnv = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
    expect(viaEnv).toHaveLength(1);
    expect(viaEnv[0]!.title).toContain('bus');
    // Explicit runsDir wins over the env.
    const other = await runs('other-runs', [
      chan('2026-11-23T10:00:00.000Z', 'page', 'o1'),
      chan('2026-11-23T11:00:00.000Z', 'page', 'o2'),
      chan('2026-11-22T10:00:00.000Z', 'page', 'o3'),
    ].join('\n') + '\n', [
      ackRow('o1', 'skipped', 'channel has no sender'),
      ackRow('o2', 'skipped', 'channel has no sender'),
      ackRow('o3', 'skipped', 'channel has no sender'),
    ]);
    const viaOpt = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: other, now: new Date(NOW) });
    expect(viaOpt).toHaveLength(1);
    expect(viaOpt[0]!.title).toContain('page');
    // Empty env is no dir at all — falls back to ~/.ashlr-runs, not cwd.
    process.env.ASHLR_RUNS_DIR = '';
    const fallback = join(home, '.ashlr-runs');
    await mkdir(join(fallback, 'leader'), { recursive: true });
    await mkdir(join(fallback, 'queue'), { recursive: true });
    await writeFile(join(fallback, 'leader', 'MASON-INBOX.md'), [
      chan('2026-11-23T10:00:00.000Z', 'phone', 'f1'),
      chan('2026-11-23T11:00:00.000Z', 'phone', 'f2'),
      chan('2026-11-22T10:00:00.000Z', 'phone', 'f3'),
    ].join('\n') + '\n');
    await writeFile(join(fallback, 'queue', 'inbox-acks.jsonl'), [
      ackRow('f1', 'skipped', 'channel has no sender'),
      ackRow('f2', 'skipped', 'channel has no sender'),
      ackRow('f3', 'skipped', 'channel has no sender'),
    ].join('\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toContain('phone');
  });

  it('counts a dated PLAN-LOG reply as the ack and suppresses the entry', async () => {
    const dir = await runs('r8', [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'p1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'p2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'p3'),
      chan('2026-11-23T12:00:00.000Z', 'slack', 'p4'),
    ].join('\n') + '\n');
    // p1..p3 stay pending past the stuck bar, but a dated PLAN-LOG reply
    // after them is the ack evidence — they report 'acked', not 'stuck'.
    await writeFile(join(dir, 'leader', 'PLAN-LOG.md'), [
      '## 2026-11-23 20:00 ET (planner)',
      'Reply for Mason: acknowledged the notes above.',
    ].join('\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    // p4 (12:00Z = 26h before NOW? no — 2026-11-23T12:00Z is 24h before NOW, at the bar) plus p1..p3 all acked by reply.
    expect(items).toEqual([]);
  });

  it('states truncation as a lower bound in the prompt', async () => {
    const dir = await runs('r9', [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'e1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'e2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'e3'),
    ].join('\n') + '\n', [
      ackRow('e1', 'skipped', 'channel has no sender'),
      ackRow('e2', 'skipped', 'channel has no sender'),
      ackRow('e3', 'skipped', 'channel has no sender'),
    ]);
    // Push the inbox past the 256 KiB tail window so older entries sit unscanned.
    const pad = 'x'.repeat(300 * 1024);
    await writeFile(join(dir, 'leader', 'MASON-INBOX.md'), pad + '\n' + [
      chan('2026-11-23T10:00:00.000Z', 'slack', 'e1'),
      chan('2026-11-23T11:00:00.000Z', 'slack', 'e2'),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'e3'),
    ].join('\n') + '\n');
    const items = await inboxAckBacklogItems({ repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('lower bound');
  });

  it('derives stable ids so a refresh re-adds nothing and honours the limit', async () => {
    const dir = await runs('r10', [
      ...[1, 2, 3].map((i) => chan(`2026-11-23T1${i}:00:00.000Z`, 'slack', `a${i}`)),
      chan('2026-11-22T10:00:00.000Z', 'slack', 'a4'),
      ...[1, 2, 3].map((i) => chan(`2026-11-23T1${i}:00:00.000Z`, 'bus', `b${i}`)),
      chan('2026-11-22T11:00:00.000Z', 'bus', 'b4'),
      ...[1, 2, 3].map((i) => chan(`2026-11-23T1${i}:00:00.000Z`, 'page', `c${i}`)),
      chan('2026-11-22T12:00:00.000Z', 'page', 'c4'),
    ].join('\n') + '\n', [
      ...['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3', 'b4', 'c1', 'c2', 'c3', 'c4']
        .map((id) => ackRow(id, 'skipped', 'channel has no sender')),
    ]);
    const opts = { repo: 'ashlrai/phantom', runsDir: dir, now: new Date(NOW) };
    const first = await inboxAckBacklogItems(opts);
    const second = await inboxAckBacklogItems(opts);
    expect(second.map((i) => i.id)).toEqual(first.map((i) => i.id));
    expect(first.length).toBeLessThanOrEqual(INBOX_ACK_MAX_ITEMS);
    expect(first.length).toBe(3);
    expect(await inboxAckBacklogItems({ ...opts, limit: 1 })).toHaveLength(1);
  });

  it('appends inbox-ack items through discovery and dedupes on refresh', async () => {
    const dir = join(home, '.ashlr-runs');
    await mkdir(join(dir, 'leader'), { recursive: true });
    await mkdir(join(dir, 'queue'), { recursive: true });
    const d1 = new Date(Date.now() - 24 * 3600_000).toISOString();
    const d2 = new Date(Date.now() - 23 * 3600_000).toISOString();
    const d3 = new Date(Date.now() - 48 * 3600_000).toISOString();
    await writeFile(join(dir, 'leader', 'MASON-INBOX.md'), [
      chan(d1, 'slack', 'e1'),
      chan(d2, 'slack', 'e2'),
      chan(d3, 'slack', 'e3'),
    ].join('\n') + '\n');
    await writeFile(join(dir, 'queue', 'inbox-acks.jsonl'), [
      ackRow('e1', 'skipped', 'channel has no sender'),
      ackRow('e2', 'skipped', 'channel has no sender'),
      ackRow('e3', 'skipped', 'channel has no sender'),
    ].join('\n') + '\n');
    const greenGh = async (args: string[]) => {
      const p = args[4] ?? '';
      if (p === 'repos/ashlrai/phantom') return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n{"default_branch":"master"}', stderr: '' };
      return { ok: true, stdout: 'HTTP/2.0 200 OK\n\n[]', stderr: '' };
    };
    const first = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    const items = first.items.filter((i) => i.id.startsWith('fleet-inbox-ack-'));
    expect(items).toHaveLength(1);
    expect(first.items.every((i) => validBacklogItem(i) !== null)).toBe(true);
    expect(appendUserBacklogItems(items)).toBe(1);
    const second = await discoverBacklog('ashlrai/phantom', { gh: greenGh });
    expect(appendUserBacklogItems(second.items.filter((i) => i.id.startsWith('fleet-inbox-ack-')))).toBe(0);
    expect(readUserBacklogItems().filter((i) => i.id.startsWith('fleet-inbox-ack-'))).toHaveLength(1);
  });
});
