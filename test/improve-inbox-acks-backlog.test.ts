/**
 * inboxAcksBacklogItems — the MASON-INBOX owed-ack set's stale cells as
 * self-improvement backlog items. The feed folds readInboxAcks's
 * per-entry states into per-channel 'pending' cells and one
 * 'no-channel' cell at the three-entry / two-UTC-day bars over entries
 * at least 48 h old, emits a source-health item when the inbox or ack
 * ledger is unreadable (suppressing cells, since every entry would
 * misclassify), and stays silent on a missing inbox. Hermetic: the
 * read seam is injected for unit cases; one suite writes the real
 * MASON-INBOX.md + ack ledger under a temp runs dir.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  foldInboxAckCells,
  INBOX_ACKS_MAX_ITEMS,
  INBOX_ACKS_MIN_DAYS,
  INBOX_ACKS_MIN_ITEMS,
  INBOX_ACKS_STALE_MS,
  inboxAcksBacklogItems,
} from '../src/core/improve/inbox-acks-backlog.js';
import { validBacklogItem } from '../src/core/cloud/backlog.js';
import type { InboxAckReportRow, InboxAcksRead } from '../src/core/fleet/inbox-acks-read.js';

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const HOUR = 3_600_000;
const DAY = 86_400_000;
const STALE = INBOX_ACKS_STALE_MS;

/** A channel-marked ISO entry line — the shape acknowledgeInboxEntries acks. */
const chan = (channel: string, id: string, msAgo: number, text = `fake ${id}`): string =>
  `${new Date(NOW - msAgo).toISOString()} [src:${channel} id:${id}] ${text}`;
/** A legacy `## … ET` heading — no [src:] marker, so channel is null. */
const legacy = (msAgo: number, n: number): string =>
  `## ${new Date(NOW - msAgo).toISOString().slice(0, 10)} ${new Date(NOW - msAgo).toISOString().slice(11, 16)} ET (legacy ${n})`;

const row = (raw: string, over: Partial<InboxAckReportRow> = {}): InboxAckReportRow => ({
  raw,
  entryId: 'e-1',
  channel: null,
  text: 'fake entry',
  state: 'pending',
  ...over,
});

const pending = (channel: string, id: string, msAgo: number): InboxAckReportRow =>
  row(chan(channel, id, msAgo), { entryId: id, channel, state: 'pending' });

const noChannel = (msAgo: number, n: number): InboxAckReportRow =>
  row(legacy(msAgo, n), { entryId: `legacy-${n}`, state: 'no-channel', reason: 'legacy entry has no channel' });

const canned = (over: Partial<InboxAcksRead> = {}): InboxAcksRead => ({
  inbox: 'healthy',
  ledger: 'healthy',
  replies: 'healthy',
  repliesWindowed: false,
  entries: [],
  malformedLedgerRows: 0,
  matched: 0,
  omitted: 0,
  tailTruncated: false,
  ...over,
});
const seam = (read: InboxAcksRead) => async () => read;

describe('foldInboxAckCells', () => {
  it('groups stale pending entries by channel and no-channel into one cell', () => {
    const { cells, unstamped } = foldInboxAckCells([
      pending('telegram', 'e1', 3 * DAY),
      pending('telegram', 'e2', 4 * DAY),
      pending('desktop', 'e3', 5 * DAY),
      noChannel(6 * DAY, 1),
      noChannel(7 * DAY, 2),
    ], { nowMs: NOW });
    expect(unstamped).toBe(0);
    expect(cells.map((c) => [c.state, c.channel, c.items])).toEqual([
      ['no-channel', '', 2],
      ['pending', 'telegram', 2],
      ['pending', 'desktop', 1],
    ]);
    expect(cells[1]!.days.length).toBe(2);
    expect(cells[0]!.reasons).toEqual([{ text: 'legacy entry has no channel', count: 2 }]);
  });

  it('never counts acked, skipped or young pending rows', () => {
    const { cells, unstamped } = foldInboxAckCells([
      pending('telegram', 'e1', 3 * DAY),
      row(chan('telegram', 'e2', 3 * DAY), { entryId: 'e2', channel: 'telegram', state: 'acked' }),
      row(chan('telegram', 'e3', 3 * DAY), { entryId: 'e3', channel: 'telegram', state: 'skipped', reason: 'channel has no sender' }),
      pending('telegram', 'e4', HOUR), // inside the retry cadence — not stale
      pending('telegram', 'e5', STALE - HOUR), // just under the bound — not stale
    ], { nowMs: NOW });
    expect(cells).toHaveLength(1);
    expect(cells[0]!.items).toBe(1);
    expect(unstamped).toBe(0);
  });

  it('counts unparseable entry timestamps as unstamped, never aged', () => {
    const { cells, unstamped } = foldInboxAckCells([
      pending('telegram', 'e1', 3 * DAY),
      row('not a timestamp at all', { entryId: 'e2', channel: 'telegram', state: 'pending' }),
      row('## not-a-date ET (x)', { entryId: 'e3', state: 'no-channel' }),
    ], { nowMs: NOW });
    expect(unstamped).toBe(2);
    expect(cells[0]!.items).toBe(1);
  });

  it('quotes only marker-alphabet entry ids, newest entry first, capped at three', () => {
    const { cells } = foldInboxAckCells([
      pending('telegram', 'bad id with spaces!', 8 * DAY),
      pending('telegram', 'e-old', 9 * DAY),
      pending('telegram', 'e-mid', 7 * DAY),
      pending('telegram', 'e-new', 6 * DAY),
      pending('telegram', 'e-newest', 5 * DAY),
    ], { nowMs: NOW });
    expect(cells[0]!.items).toBe(5);
    expect(cells[0]!.ids).toEqual(['e-newest', 'e-new', 'e-mid']);
  });

  it('carries the read coverage flags onto every cell', () => {
    const { cells } = foldInboxAckCells([pending('telegram', 'e1', 3 * DAY)], {
      nowMs: NOW, lowerBound: true, pendingUpperBound: true,
    });
    expect(cells[0]!.lowerBound).toBe(true);
    expect(cells[0]!.pendingUpperBound).toBe(true);
  });
});

describe('inboxAcksBacklogItems', () => {
  it('emits only for the fleet repository', async () => {
    const items = await inboxAcksBacklogItems({
      repo: 'ashlrai/other', now: new Date(NOW), readAcks: seam(canned()),
    });
    expect(items).toEqual([]);
    const fleet = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW), readAcks: seam(canned()),
    });
    expect(fleet).toEqual([]);
  });

  it('is silent on a missing inbox and on an empty owed set', async () => {
    expect(await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({ inbox: 'missing', entries: [pending('telegram', 'e1', 9 * DAY)] })),
    })).toEqual([]);
    expect(await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW), readAcks: seam(canned()),
    })).toEqual([]);
  });

  it('emits one source-health item when the inbox or ledger is unreadable, suppressing cells', async () => {
    const inboxBad = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({
        inbox: 'unavailable', entries: [pending('telegram', 'e1', 9 * DAY), pending('telegram', 'e2', 8 * DAY), pending('telegram', 'e3', 7 * DAY)],
      })),
    });
    expect(inboxBad).toHaveLength(1);
    expect(inboxBad[0]!.id).toContain('inbox-acks-source-');
    expect(inboxBad[0]!.priority).toBe(2);
    expect(validBacklogItem(inboxBad[0]!)).not.toBeNull();

    const ledgerBad = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({
        ledger: 'unavailable',
        entries: [pending('telegram', 'e1', 9 * DAY), pending('telegram', 'e2', 8 * DAY), pending('telegram', 'e3', 7 * DAY)],
      })),
    });
    expect(ledgerBad).toHaveLength(1);
    expect(ledgerBad[0]!.id).toContain('inbox-acks-source-');
    expect(ledgerBad[0]!.prompt).toContain('ack ledger');
  });

  it('emits a pending cell at the recurring bars with the full evidence brief', async () => {
    const items = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({
        entries: [
          pending('telegram', 'e1', 3 * DAY),
          pending('telegram', 'e2', 4 * DAY),
          pending('telegram', 'e3', 5 * DAY),
          pending('desktop', 'e4', 6 * DAY), // different channel — its own cell, below the bar
        ],
      })),
    });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toContain('inbox-acks-pending-');
    expect(item.title).toContain('telegram');
    expect(item.area).toBe('inbox-acks');
    expect(item.priority).toBe(3);
    expect(item.repo).toBe('ashlrai/phantom');
    expect(validBacklogItem(item)).not.toBeNull();
    expect(item.prompt).toContain('3 entries are owed a channel ack');
    expect(item.prompt).toContain('3 distinct UTC day(s)');
    expect(item.prompt).toContain('catch-continue');
    expect(item.prompt).toContain('e1');
  });

  it('holds below the item and day bars', async () => {
    // Two entries only — under INBOX_ACKS_MIN_ITEMS.
    expect(await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({ entries: [pending('telegram', 'e1', 3 * DAY), pending('telegram', 'e2', 4 * DAY)] })),
    })).toEqual([]);
    // Three entries but all on one UTC day.
    const sameDay = [10, 11, 12].map((h, i) =>
      row(`${new Date(Date.parse('2026-11-20T00:00:00.000Z') + h * HOUR).toISOString()} [src:telegram id:s${i}] x`,
        { entryId: `s${i}`, channel: 'telegram', state: 'pending' }));
    expect(await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW), readAcks: seam(canned({ entries: sameDay })),
    })).toEqual([]);
    expect(INBOX_ACKS_MIN_ITEMS).toBe(3);
    expect(INBOX_ACKS_MIN_DAYS).toBe(2);
  });

  it('emits the no-channel cell for aged entries the ack pass never classified', async () => {
    const items = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({
        entries: [noChannel(3 * DAY, 1), noChannel(4 * DAY, 2), noChannel(5 * DAY, 3)],
      })),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.id).toContain('inbox-acks-no-channel-');
    expect(items[0]!.title).toContain('un-ackable');
    expect(items[0]!.prompt).toContain('no [src:');
    expect(items[0]!.prompt).toContain('legacy entry has no channel');
  });

  it('marks cells a lower bound on a cut tail and an upper bound on degraded replies', async () => {
    const entries = [pending('telegram', 'e1', 3 * DAY), pending('telegram', 'e2', 4 * DAY), pending('telegram', 'e3', 5 * DAY)];
    const cut = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({ entries, tailTruncated: true, omitted: 40 })),
    });
    expect(cut[0]!.prompt).toContain('lower bound');
    const degraded = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({ entries, replies: 'degraded' })),
    });
    expect(degraded[0]!.prompt).toContain('pending may overcount');
  });

  it('quotes unstamped pending rows as unknown, never counted', async () => {
    const items = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: seam(canned({
        entries: [
          pending('telegram', 'e1', 3 * DAY), pending('telegram', 'e2', 4 * DAY), pending('telegram', 'e3', 5 * DAY),
          row('garbage with no stamp', { entryId: 'e9', channel: 'telegram', state: 'pending' }),
        ],
      })),
    });
    expect(items).toHaveLength(1);
    expect(items[0]!.prompt).toContain('unparseable timestamp');
    expect(items[0]!.prompt).toContain('never aged');
  });

  it('keeps item ids stable across refreshes so dedupe re-asserts rather than duplicates', async () => {
    const entries = [pending('telegram', 'e1', 3 * DAY), pending('telegram', 'e2', 4 * DAY), pending('telegram', 'e3', 5 * DAY)];
    const a = await inboxAcksBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW), readAcks: seam(canned({ entries })) });
    const b = await inboxAcksBacklogItems({ repo: 'ashlrai/phantom', now: new Date(NOW + DAY), readAcks: seam(canned({ entries })) });
    expect(a[0]!.id).toBe(b[0]!.id);
  });

  it('honours the emit limit', async () => {
    const entries = [
      ...[pending('telegram', 't1', 3 * DAY), pending('telegram', 't2', 4 * DAY), pending('telegram', 't3', 5 * DAY)],
      ...[pending('desktop', 'd1', 3 * DAY), pending('desktop', 'd2', 4 * DAY), pending('desktop', 'd3', 5 * DAY)],
      ...[pending('email', 'm1', 3 * DAY), pending('email', 'm2', 4 * DAY), pending('email', 'm3', 5 * DAY)],
    ];
    const items = await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW), limit: 2, readAcks: seam(canned({ entries })),
    });
    expect(items).toHaveLength(2);
    expect(INBOX_ACKS_MAX_ITEMS).toBe(8);
  });

  it('never throws: a throwing read seam or fold bug yields no items', async () => {
    expect(await inboxAcksBacklogItems({
      repo: 'ashlrai/phantom', now: new Date(NOW),
      readAcks: async () => { throw new Error('boom'); },
    })).toEqual([]);
  });
});

describe('inboxAcksBacklogItems against the real ack read', () => {
  let runsDir: string;
  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), 'inbox-acks-'));
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
  });
  afterEach(() => { rmSync(runsDir, { recursive: true, force: true }); });

  const writeInbox = (lines: string[]): void => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `${lines.join('\n')}\n`, { mode: 0o600 });
  };

  it('folds the real read path: stuck channel acks become backlog items', async () => {
    writeInbox([
      chan('telegram', 'e1', 3 * DAY),
      chan('telegram', 'e2', 4 * DAY),
      chan('telegram', 'e3', 5 * DAY),
      legacy(6 * DAY, 1),
      legacy(7 * DAY, 2),
      legacy(8 * DAY, 3),
    ]);
    const items = await inboxAcksBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW) });
    const ids = items.map((i) => i.id).sort();
    expect(ids.some((id) => id.includes('inbox-acks-pending-'))).toBe(true);
    expect(ids.some((id) => id.includes('inbox-acks-no-channel-'))).toBe(true);
    for (const item of items) expect(validBacklogItem(item)).not.toBeNull();
  });

  it('stays silent when every owed entry is acked in the ledger', async () => {
    writeInbox([chan('telegram', 'e1', 3 * DAY), chan('telegram', 'e2', 4 * DAY), chan('telegram', 'e3', 5 * DAY)]);
    // The ledger's entryId for a channel entry is its id: marker.
    writeFileSync(join(runsDir, 'queue', 'inbox-acks.jsonl'),
      ['e1', 'e2', 'e3'].map((id) => `${JSON.stringify({ entryId: id, status: 'acked' })}\n`).join(''), { mode: 0o600 });
    expect(await inboxAcksBacklogItems({ repo: 'ashlrai/phantom', runsDir, now: new Date(NOW) })).toEqual([]);
  });
});
