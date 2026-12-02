import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { INBOX_ATTACH_MAX_CHARS } from '../src/core/fleet/inbox-attachment.js';
import {
  appendInboxEntry, formatInboxEntry, INBOX_MAX_CHARS, parseInbox, readInboxEntries, readRecentChannelEntries,
} from '../src/core/fleet/mason-inbox.js';

let runsDir: string;
const when = new Date('2026-01-02T05:04:05Z');
const channelEntry = (channel: string, prefix: string, text: string): string => {
  const iso = when.toISOString();
  const [first, ...rest] = text.split('\n');
  return `\n${[`${iso} [src:${channel} id:${prefix}-${createHash('sha256').update(iso + text).digest('hex').slice(0, 16)}] ${first}`, ...rest].join('\n')}\n`;
};
const inboxPath = (): string => join(runsDir, 'leader', 'MASON-INBOX.md');

beforeEach(async () => {
  runsDir = await mkdtemp(join(tmpdir(), 'mason-inbox-'));
});
afterEach(async () => {
  await rm(runsDir, { recursive: true, force: true });
});

describe('Mason inbox', () => {
  it('appends exact UTF-8 entries and dispatch events in order', async () => {
    const first = channelEntry('desktop', 'desk', 'Héllo\nline two');
    const second = channelEntry('telegram', 'telegram', 'Next');
    expect(await appendInboxEntry('  Héllo\r\nline two  ', { runsDir, now: () => when })).toEqual({
      ok: true, at: '2026-01-02 00:04', bytes: Buffer.byteLength(first), id: /id:([^\]]+)/.exec(first)![1],
    });
    expect(await appendInboxEntry('Next', { runsDir, source: 'Telegram', now: () => when })).toEqual({
      ok: true, at: '2026-01-02 00:04', bytes: Buffer.byteLength(second), id: /id:([^\]]+)/.exec(second)![1],
    });
    expect(await readFile(inboxPath(), 'utf8')).toBe(first + second);
    expect(await readFile(join(runsDir, 'dispatch-events.log'), 'utf8')).toBe(
      '2026-01-02 05:04:05 INBOX new entry from Phantom desktop\n' +
      '2026-01-02 05:04:05 INBOX new entry from Telegram\n',
    );
    expect(await readInboxEntries({ runsDir })).toEqual({ sourceState: 'healthy', entries: [
      { channel: 'telegram', id: /id:([^\]]+)/.exec(second)![1], at: '2026-01-02 00:04', source: second.match(/src:(telegram) id:(\S+)\]/)!.slice(1).join(' (') + ')', priority: null, text: 'Next' },
      { channel: 'desktop', id: /id:([^\]]+)/.exec(first)![1], at: '2026-01-02 00:04', source: first.match(/src:(desktop) id:(\S+)\]/)!.slice(1).join(' (') + ')', priority: null, text: 'Héllo\nline two' },
    ] });
  });

  it('formats Eastern time across daylight saving changes', () => {
    expect(formatInboxEntry(' x ', 'terminal', new Date('2026-07-04T16:03:02Z'))).toBe(
      '\n## 2026-07-04 12:03 ET (Mason, terminal) PRIORITY P0\nx\n',
    );
  });

  it('refuses invalid text before creating any files', async () => {
    expect(await appendInboxEntry(' \r\n ', { runsDir })).toEqual({ ok: false, reason: 'empty' });
    expect(await appendInboxEntry('x'.repeat(INBOX_ATTACH_MAX_CHARS + 1), { runsDir })).toEqual({ ok: false, reason: 'too-long' });
    expect(await appendInboxEntry('sk-FAKEFAKEFAKEFAKEFAKEFAKE1234', { runsDir })).toEqual({ ok: false, reason: 'secret-shaped' });
    expect(await readInboxEntries({ runsDir })).toEqual({ sourceState: 'missing', entries: [] });
    await expect(readFile(join(runsDir, 'dispatch-events.log'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await appendInboxEntry('x'.repeat(INBOX_MAX_CHARS), { runsDir })).ok).toBe(true);
  });

  it('falls back for unsafe, overlong, and secret-shaped sources', async () => {
    for (const source of ['terminal\ninjected', 'x'.repeat(41), 'sk-FAKEFAKEFAKEFAKEFAKEFAKE1234']) {
      expect((await appendInboxEntry('safe', { runsDir, source, now: () => when })).ok).toBe(true);
    }
    const file = await readFile(inboxPath(), 'utf8');
    expect(file.match(/\[src:desktop id:desk-[0-9a-f]{16}\] safe/g)).toHaveLength(3);
    expect(await readFile(join(runsDir, 'dispatch-events.log'), 'utf8')).toBe(
      '2026-01-02 05:04:05 INBOX new entry from Phantom desktop\n'.repeat(3),
    );
  });

  it('parses current and legacy headings newest first, with a limit', () => {
    const fixture = [
      'preamble',
      '## 2026-01-01 01:02 ET (Mason, terminal) PRIORITY P1', 'first',
      '## legacy heading', 'old', 'body',
      '## 2026-01-02 03:04 ET (Someone, Phantom page) PRIORITY P2', 'second',
      '## 2026-01-03 05:06 ET (Mason, Telegram) PRIORITY P0', 'third', '',
    ].join('\n');
    const expected = [
      { at: '2026-01-03 05:06', source: 'Telegram', priority: 'P0', text: 'third' },
      { at: '2026-01-02 03:04', source: 'Phantom page', priority: 'P2', text: 'second' },
      { at: '## legacy heading', source: 'unknown', priority: null, text: 'old\nbody' },
      { at: '2026-01-01 01:02', source: 'terminal', priority: 'P1', text: 'first' },
    ];
    expect(parseInbox(fixture)).toEqual(expected);
    expect(parseInbox(fixture, 2)).toEqual(expected.slice(0, 2));
    expect(parseInbox(fixture, 0)).toEqual([]);
    expect(parseInbox(`## legacy\n${'a'.repeat(6001)}`)[0]?.text).toHaveLength(6000);
    expect(parseInbox(Array.from({ length: 22 }, (_, i) => `## entry ${i}\ntext`).join('\n'))).toHaveLength(20);
  });

  it('reads only the tail and discards a partial first line', async () => {
    await mkdir(join(runsDir, 'leader'));
    const recent = '\n## 2026-01-02 00:04 ET (Mason, terminal) PRIORITY P0\nrecent\n';
    await writeFile(inboxPath(), '## old\n' + 'x'.repeat(256 * 1024) + recent);
    // The file exceeds the bounded tail, so the read says older entries were
    // never observed instead of passing the slice off as the whole inbox.
    expect(await readInboxEntries({ runsDir })).toEqual({ sourceState: 'healthy', entries: [
      { at: '2026-01-02 00:04', source: 'terminal', priority: 'P0', text: 'recent' },
    ], tailTruncated: true });
  });

  it('reports matched and omitted coverage only when the limit slice drops rows', async () => {
    await mkdir(join(runsDir, 'leader'));
    const entries = Array.from({ length: 5 }, (_, i) =>
      `## 2026-01-02 00:0${i} ET (Mason, terminal) PRIORITY P0\nentry ${i}\n`).join('');
    await writeFile(inboxPath(), entries);
    // Whole observed window fits the page: no coverage fields.
    expect(await readInboxEntries({ runsDir, limit: 5 })).toEqual({ sourceState: 'healthy', entries: expect.any(Array) });
    const sliced = await readInboxEntries({ runsDir, limit: 2 });
    expect(sliced.matched).toBe(5);
    expect(sliced.omitted).toBe(3);
    expect(sliced.entries).toHaveLength(2);
    expect(sliced.entries[0]?.text).toBe('entry 4');
    // A missing or degraded read carries no invented coverage.
    await rm(inboxPath());
    expect(await readInboxEntries({ runsDir, limit: 2 })).toEqual({ sourceState: 'missing', entries: [] });
  });

  it('reports unreadable paths and failed writes', async () => {
    await writeFile(join(runsDir, 'leader'), 'not a directory');
    expect(await readInboxEntries({ runsDir })).toEqual({ sourceState: 'degraded', entries: [] });
    expect(await appendInboxEntry('hello', { runsDir })).toEqual({ ok: false, reason: 'write-failed' });
  });

  it('reports success if the event log cannot be appended after the inbox write', async () => {
    await mkdir(join(runsDir, 'dispatch-events.log'));
    expect(await appendInboxEntry('hello', { runsDir, now: () => when })).toEqual({
      ok: true, at: '2026-01-02 00:04', bytes: Buffer.byteLength(channelEntry('desktop', 'desk', 'hello')),
      id: /id:([^\]]+)/.exec(channelEntry('desktop', 'desk', 'hello'))![1],
    });
    expect(await readFile(inboxPath(), 'utf8')).toBe(channelEntry('desktop', 'desk', 'hello'));
  });

  describe('readRecentChannelEntries', () => {
    const T = Date.parse('2026-01-02T05:04:05.000Z');
    const iso = (offsetMs: number): string => new Date(T + offsetMs).toISOString();
    const line = (at: string, channel: string, id: string, text: string): string =>
      `${at} [src:${channel} id:${id}] ${text}\n`;

    it('reports missing and degraded coverage instead of an empty window', async () => {
      // No inbox file at all: a verified-empty recent window.
      expect(readRecentChannelEntries(runsDir, T, 60_000)).toEqual({ sourceState: 'missing', entries: [] });
      // A leader path that is not a directory: unreadable, never proven empty.
      await writeFile(join(runsDir, 'leader'), 'not a directory');
      expect(readRecentChannelEntries(runsDir, T, 60_000)).toEqual({ sourceState: 'degraded', entries: [] });
    });

    it('keeps the since window, honours the until ceiling and merges also-channels', async () => {
      await mkdir(join(runsDir, 'leader'), { recursive: true });
      await writeFile(inboxPath(), [
        line(iso(-90_000), 'desktop', 'old-1', 'stale note'),
        line(iso(-30_000), 'telegram', 'mid-1', 'line one\nline two'),
        line(iso(0), 'slack', 'new-1', '[also:imessage] merged note'),
        // An opener without an id terminates the previous body but starts no entry.
        `${iso(10_000)} [src:page] opener without id\n`,
        line(iso(30_000), 'cli', 'future-1', 'clock skew'),
        '## 2026-01-02 00:04 ET (Mason, terminal) PRIORITY P0\nheading body\n',
      ].join('\n'));
      const read = readRecentChannelEntries(runsDir, T, 60_000);
      expect(read.sourceState).toBe('healthy');
      expect(read.tailTruncated).toBeUndefined();
      expect(read.entries).toEqual([
        { id: 'mid-1', text: 'line one\nline two', receivedAt: T - 30_000, channels: ['telegram'] },
        { id: 'new-1', text: 'merged note', receivedAt: T, channels: ['slack', 'imessage'] },
        { id: 'future-1', text: 'clock skew', receivedAt: T + 30_000, channels: ['cli'] },
      ]);
      // The exclusive until ceiling drops entries recorded at or after it.
      const bounded = readRecentChannelEntries(runsDir, T + 120_000, 300_000, T + 1);
      expect(bounded.entries.map((entry) => entry.id)).toEqual(['old-1', 'mid-1', 'new-1']);
    });

    it('bounds the read to the tail and reports tailTruncated on an oversized file', async () => {
      await mkdir(join(runsDir, 'leader'), { recursive: true });
      // Older than the 256 KiB tail: never observed, and the read says so.
      await writeFile(inboxPath(),
        line(iso(-300_000), 'telegram', 'ancient-1', 'ancient note beyond the tail\n') +
        'x'.repeat(256 * 1024) + '\n' +
        channelEntry('cli', 'cli', 'recent note inside the tail'));
      const read = readRecentChannelEntries(runsDir, T, 60_000);
      expect(read.sourceState).toBe('healthy');
      expect(read.tailTruncated).toBe(true);
      expect(read.entries).toHaveLength(1);
      expect(read.entries[0]).toMatchObject({ text: 'recent note inside the tail', channels: ['cli'] });
    });
  });
});
