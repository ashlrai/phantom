/** One Leader thread from the inbox, outbox and plan log, with or without --since/--before. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLeaderCli } from '../src/cli/leader.js';
import { mergeLeaderThread, mergeLeaderThreadView, parseThreadFilters, parseThreadWindow, prRefs, readLeaderThread } from '../src/core/fleet/leader-thread-merge.js';
import { handleLeaderThreadMerged, VERSE_LEADER_THREAD_MERGED_PATH } from '../src/core/verse/leader-thread-merged-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const none = { inbox: '', outbox: '', planLog: '' };
const HEADING = '## 2026-11-17 09:40 ET (Mason, Phantom desktop) PRIORITY P0\nShip the billing fix\n';
const LINE = '2026-11-17T14:30:00.000Z [src:phone id:phone-1] Is the release green?\n';
const OUTBOX = '# Outbox\n\n## 2026-11-17 10:00 ET\nBilling fix is merging now\n';
const PLAN = '## 2026-11-17 10:05 ET plan\n**Reply for Mason**: "Billing fix is merging now"\n';

describe('mergeLeaderThread', () => {
  it('reads both inbox forms', () => {
    const thread = mergeLeaderThread({ ...none, inbox: `${HEADING}\n${LINE}` });
    expect(thread.map(e => [e.from, e.channel, e.text, e.source])).toEqual([
      ['mason', 'phone', 'Is the release green?', 'inbox'],
      ['mason', 'desktop', 'Ship the billing fix', 'inbox'],
    ]);
    expect(thread[0]!.at).toBe('2026-11-17T14:30:00.000Z');
  });

  it('shows a reply found in both the outbox and the plan log once', () => {
    const thread = mergeLeaderThread({ inbox: HEADING, outbox: OUTBOX, planLog: PLAN });
    expect(thread.filter(e => e.from === 'leader')).toHaveLength(1);
    expect(thread.map(e => e.from)).toEqual(['mason', 'leader']);
    expect(thread[1]).toMatchObject({ source: 'outbox', text: 'Billing fix is merging now' });
  });

  it('takes a plan-log reply date from the nearest heading above it', () => {
    const [reply] = mergeLeaderThread({ ...none, planLog: PLAN });
    expect(reply).toMatchObject({ from: 'leader', source: 'plan-log', text: 'Billing fix is merging now' });
    expect(reply!.at).toBe('2026-11-17T15:05:00.000Z');
  });

  it('keeps an entry with no readable date, at: null, last', () => {
    const thread = mergeLeaderThread({ ...none, inbox: `## not a date (Mason, phone)\nWho am I?\n\n${LINE}` });
    expect(thread.map(e => e.text)).toEqual(['Is the release green?', 'Who am I?']);
    expect(thread[1]!.at).toBeNull();
  });

  it('skips a stray flag line such as --help', () => {
    const thread = mergeLeaderThread({ ...none, inbox: `--help\n\n${HEADING}--help\n\n2026-11-17T15:00:00.000Z [src:cli] --help\n` });
    expect(thread.map(e => e.text)).toEqual(['Ship the billing fix']);
  });

  it('marks a teammate heading and an empty who as such', () => {
    const thread = mergeLeaderThread({ ...none, inbox: '## 2026-11-17 09:00 ET (Evan, bus) PRIORITY P1\nHi\n\n## 2026-11-17 09:30 ET ()\nYo\n' });
    expect(thread.map(e => e.from)).toEqual(['teammate', 'unknown']);
  });

  it('is empty for three empty sources', () => {
    expect(mergeLeaderThread(none)).toEqual([]);
  });

  it('--since drops old dated entries but never an undated one', () => {
    const now = Date.parse('2026-11-17T15:00:00Z');
    const thread = mergeLeaderThread({ ...none, inbox: `## nope (Mason, phone)\nNo date\n\n${HEADING}\n${LINE}` }, { nowMs: now, sinceHours: 0.4 });
    expect(thread.map(e => e.text)).toEqual(['Ship the billing fix', 'No date']);
  });

  it('--before drops entries at or after the ceiling but never an undated one', () => {
    const inbox = '## nope (Mason, phone)\nNo date\n\n'
      + '2026-11-17T10:00:00.000Z [src:phone] Early\n'
      + '2026-11-17T12:00:00.000Z [src:phone] On the bound\n'
      + '2026-11-17T14:00:00.000Z [src:phone] Late\n';
    const thread = mergeLeaderThread({ ...none, inbox }, { beforeAt: '2026-11-17T12:00:00.000Z' });
    expect(thread.map(e => e.text)).toEqual(['Early', 'No date']);
  });

  it('--before hours is a relative ceiling and composes with --since as [since, before)', () => {
    const now = Date.parse('2026-11-17T15:00:00Z');
    const inbox = '## nope (Mason, phone)\nNo date\n\n'
      + '2026-11-17T10:00:00.000Z [src:phone] Too old\n'
      + '2026-11-17T13:00:00.000Z [src:phone] Inside\n'
      + '2026-11-17T14:30:00.000Z [src:phone] Too new\n';
    const windowed = mergeLeaderThread({ ...none, inbox }, { nowMs: now, sinceHours: 3, beforeHours: 1 });
    expect(windowed.map(e => e.text)).toEqual(['Inside', 'No date']);
    const bounded = mergeLeaderThread({ ...none, inbox }, { nowMs: now, beforeHours: 1 });
    expect(bounded.map(e => e.text)).toEqual(['Too old', 'Inside', 'No date']);
  });

  it('parses PR numbers from the text, once each, ascending', () => {
    const thread = mergeLeaderThread({ ...none, outbox: '## 2026-11-17 10:00 ET\nMerged #7873 and PR 7871, then #7873 again; see github.com/x/y/pull/12\n' });
    expect(thread[0]!.refs).toEqual([12, 7871, 7873]);
    expect(prRefs('no refs here, issue-ish 5 and abc#')).toEqual([]);
  });

  it('merges inbox, outbox and a plan-log-only reply in time order', () => {
    const planOnly = '## 2026-11-17 11:05 ET plan\n**Reply for Mason**: "Release shipped in #7877"\n';
    const thread = mergeLeaderThread({ inbox: HEADING, outbox: OUTBOX, planLog: PLAN + planOnly });
    expect(thread.map(e => [e.from, e.source])).toEqual([['mason', 'inbox'], ['leader', 'outbox'], ['leader', 'plan-log']]);
    expect(thread[2]!.refs).toEqual([7877]);
  });

  it('--limit keeps the newest n, newest last; since a time drops older ones', () => {
    const inbox = `${HEADING}\n${LINE}`;
    const t = { inbox, outbox: OUTBOX, planLog: '' };
    expect(mergeLeaderThread(t, { limit: 1 }).map(e => e.text)).toEqual(['Billing fix is merging now']);
    expect(mergeLeaderThread(t, { sinceAt: '2026-11-17T14:45:00Z' }).map(e => e.text)).toEqual(['Billing fix is merging now']);
    expect(mergeLeaderThread(t, { limit: 0 })).toEqual([]);
  });

  it('mergeLeaderThreadView reports the filtered total before the limit slice', () => {
    const t = { inbox: `${HEADING}\n${LINE}`, outbox: OUTBOX, planLog: '' };
    const view = mergeLeaderThreadView(t, { limit: 1 });
    expect(view.matched).toBe(3);
    expect(view.entries.map(e => e.text)).toEqual(['Billing fix is merging now']);
    // Without a limit the whole filtered view shows and matched is its size.
    expect(mergeLeaderThreadView(t)).toEqual({ entries: mergeLeaderThread(t), matched: 3 });
    // The window filters count toward matched, the limit slice does not.
    const windowed = mergeLeaderThreadView(t, { sinceAt: '2026-11-17T14:45:00Z', limit: 1 });
    expect(windowed).toEqual({ entries: mergeLeaderThread(t, { sinceAt: '2026-11-17T14:45:00Z', limit: 1 }), matched: 1 });
  });

  it('filters the merged view by from, channel and contains', () => {
    const t = { inbox: `${HEADING}\n${LINE}`, outbox: OUTBOX, planLog: PLAN };
    // from keeps only the entries carrying that sender side; the outbox and
    // plan-log copies of one reply already merged to a single leader entry.
    expect(mergeLeaderThread(t, { from: 'leader' }).map(e => e.text)).toEqual(['Billing fix is merging now']);
    expect(mergeLeaderThread(t, { from: 'mason' }).map(e => e.channel)).toEqual(['phone', 'desktop']);
    expect(mergeLeaderThread(t, { from: 'teammate' })).toEqual([]);
    // channel is the entry's own recorded channel: an inbox slug, or the
    // reply's journal name.
    expect(mergeLeaderThread(t, { channel: 'phone' }).map(e => e.text)).toEqual(['Is the release green?']);
    expect(mergeLeaderThread(t, { channel: 'outbox' }).map(e => [e.source, e.text])).toEqual([['outbox', 'Billing fix is merging now']]);
    expect(mergeLeaderThread(t, { channel: 'plan-log' })).toEqual([]);
    // contains is the same folded case-insensitive substring rule the other
    // thread reads apply, and it composes with the window and from filters.
    expect(mergeLeaderThread(t, { contains: 'BILLING   fix' }).map(e => e.from)).toEqual(['mason', 'leader']);
    expect(mergeLeaderThread(t, { contains: 'release green', from: 'leader' })).toEqual([]);
    expect(mergeLeaderThread(t, { sinceAt: '2026-11-17T14:00:00.000Z', contains: 'green' }).map(e => e.text)).toEqual(['Is the release green?']);
    // The view filters count toward matched before the limit slice.
    expect(mergeLeaderThreadView(t, { from: 'mason', limit: 1 })).toEqual({
      entries: mergeLeaderThread(t, { from: 'mason', limit: 1 }), matched: 2,
    });
  });
});

describe('parseThreadWindow', () => {
  it('reads hours, a date and a limit; refuses nonsense', () => {
    expect(parseThreadWindow('2', '5')).toEqual({ sinceHours: 2, limit: 5 });
    expect(parseThreadWindow('2026-11-17', undefined)).toEqual({ sinceAt: '2026-11-17T00:00:00.000Z' });
    expect(parseThreadWindow(undefined, undefined)).toEqual({});
    for (const bad of [['abc', undefined], ['0', undefined], [undefined, '0'], [undefined, 'x'], ['99999', undefined]] as const) expect(parseThreadWindow(bad[0], bad[1])).toBeNull();
  });

  it('reads --before as hours or a date on the same grammar and refuses nonsense', () => {
    expect(parseThreadWindow(undefined, undefined, '2')).toEqual({ beforeHours: 2 });
    expect(parseThreadWindow('1', '5', '2026-11-17')).toEqual({ sinceHours: 1, limit: 5, beforeAt: '2026-11-17T00:00:00.000Z' });
    expect(parseThreadWindow(undefined, undefined, '2026-11-17T12:30:00Z')).toEqual({ beforeAt: '2026-11-17T12:30:00.000Z' });
    for (const bad of ['abc', '0', '99999', '-1', ''] as const) expect(parseThreadWindow(undefined, undefined, bad)).toBeNull();
  });
});

describe('parseThreadFilters', () => {
  it('passes each filter through and refuses values outside its rule', () => {
    expect(parseThreadFilters({})).toEqual({});
    expect(parseThreadFilters({ from: 'leader', channel: 'phone', contains: 'billing fix' }))
      .toEqual({ from: 'leader', channel: 'phone', contains: 'billing fix' });
    // from is the closed sender vocabulary the merged entries carry.
    for (const from of ['mason', 'leader', 'teammate', 'unknown'] as const) expect(parseThreadFilters({ from })).toEqual({ from });
    for (const bad of ['Leader', 'owner', 'inbound', '']) expect(parseThreadFilters({ from: bad })).toBeNull();
    // channel is the lowercase label grammar every recorded channel satisfies.
    for (const channel of ['phone', 'plan-log', 'a.b_c-1']) expect(parseThreadFilters({ channel })).toEqual({ channel });
    for (const bad of ['Phone', 'two words', '', 'x'.repeat(33)]) expect(parseThreadFilters({ channel: bad })).toBeNull();
    // contains is bounded free text: a flag-looking or blank value is a
    // missing needle, not a search.
    expect(parseThreadFilters({ contains: 'x'.repeat(512) })).toEqual({ contains: 'x'.repeat(512) });
    for (const bad of ['', '   ', '--json', 'x'.repeat(513)]) expect(parseThreadFilters({ contains: bad })).toBeNull();
  });
});

describe('phm leader thread', () => {
  let runsDir: string;
  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), 'leader-thread-'));
    mkdirSync(join(runsDir, 'leader'));
    vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
    vi.stubEnv('PHANTOM_PLAN_LOG', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(runsDir, { recursive: true, force: true }); });

  it('uses the merged shape without --since and includes old, undated and plan-only messages', async () => {
    const old = '2020-01-01T00:00:00Z [src:phone] Old question\n';
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), '## no date (Mason, desktop)\nUndated note\n' + old + LINE);
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), OUTBOX);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN + '## 2026-11-17 11:05 ET plan\n**Reply for Mason**: "Shipped #7877"\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(read.schema).toBe('leader.thread.v1');
    expect(read.sources).toEqual({ inbox: 'healthy', outbox: 'healthy', planLog: 'healthy' });
    expect(read.thread.map(e => e.text)).toEqual(['Old question', 'Is the release green?', 'Billing fix is merging now', 'Shipped #7877', 'Undated note']);
    expect(read.thread[3]).toMatchObject({ source: 'plan-log', refs: [7877] });
    expect(read.thread[4]!.at).toBeNull();
    expect(await runLeaderCli(['thread', '--since', '2020-01-01', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0])).thread).toEqual(read.thread);
  });

  it('prints merged plain lines by default, supports --text and applies --limit without --since', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN.replace('merging now', 'merged in #7873'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread'])).toBe(0);
    expect(log.mock.calls.map(([line]) => line).join('\n')).toContain('Owner (phone)');
    expect(log.mock.calls.map(([line]) => line).join('\n')).toContain('Leader (plan-log)');
    log.mockClear();
    expect(await runLeaderCli(['thread', '--text', '--limit', '1'])).toBe(0);
    // One entry line plus the matched/omitted footer. The footer is present
    // because --limit hid an entry.
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining('[#7873]'),
      'matched=2 omitted=1',
    ]);
    log.mockClear();
    expect(await runLeaderCli(['thread', '--limit', '1', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls[0]![0]));
    expect(read.thread).toHaveLength(1);
    expect(read.thread[0].refs).toEqual([7873]);
  });

  it('reports matched/omitted only for the page a limit actually shortened', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `${HEADING}\n${LINE}`);
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), OUTBOX);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Every journal fit the window and the page shows all of it, so the
    // read invents no coverage fields.
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const whole = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(whole.thread).toHaveLength(3);
    expect(whole.matched).toBeUndefined();
    expect(whole.omitted).toBeUndefined();
    expect(whole.windowed).toBeUndefined();
    log.mockClear();
    // --limit caps the page but matched still counts every filtered entry.
    expect(await runLeaderCli(['thread', '--limit', '2', '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(page.thread).toHaveLength(2);
    expect(page.matched).toBe(3);
    expect(page.omitted).toBe(1);
    expect(page.matched).toBe(page.thread.length + 1);
    expect(page.windowed).toBeUndefined();
  });

  it('marks a journal that exceeds the 256 KiB read window and keeps the tail', async () => {
    // One ignored filler line pushes the file past the tail window; the
    // entry before it is older than the window and never parsed.
    const ancient = '2020-01-01T00:00:00.000Z [src:phone] Ancient question\n';
    const filler = `${'x'.repeat(270 * 1024)}\n`;
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), ancient + filler + LINE);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(read.sources.inbox).toBe('healthy');
    expect(read.windowed).toEqual(['inbox']);
    expect(read.thread.map(e => e.text)).toEqual(['Is the release green?']);
    // The page shows the whole observed window, so matched stays absent.
    // The windowed list is what says the tail is not the whole file.
    expect(read.matched).toBeUndefined();
    expect(read.omitted).toBeUndefined();
    log.mockClear();
    expect(await runLeaderCli(['thread'])).toBe(0);
    const out = log.mock.calls.map(([line]) => line).join('\n');
    expect(out).toContain('Is the release green?');
    expect(out).toContain('windowed: inbox journal tail-truncated');
    expect(out).not.toContain('matched=');
    expect(out).not.toContain('Ancient question');
  });

  it('leaves window coverage unknown when a journal cannot be read', async () => {
    // A directory where the journal file belongs fails the read: the source
    // is 'unknown' and windowed stays absent — never a guessed false that
    // would claim the tail was complete.
    mkdirSync(join(runsDir, 'leader', 'MASON-INBOX.md'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(read.sources.inbox).toBe('unknown');
    expect(read.windowed).toBeUndefined();
    expect(read.matched).toBeUndefined();
    expect(read.omitted).toBeUndefined();
    log.mockClear();
    expect(await runLeaderCli(['thread'])).toBe(0);
    const out = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(out).toContain('(inbox could not be read)');
    expect(out).not.toContain('windowed:');
  });

  it('prints the empty merged view without --since', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread'])).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toEqual(['No messages yet.']);
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0]))).toMatchObject({ schema: 'leader.thread.v1', thread: [], sources: { inbox: 'missing', outbox: 'missing', planLog: 'missing' } });
  });

  it.each([
    ['--limit'], ['--limit', '0'], ['--json', '--text'], ['--bogus'],
    ['--legacy', '--since', '24'], ['--legacy', '--follow'],
  ])('rejects invalid or incompatible options: %j (row %#)', async (...args) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', ...args])).toBe(2);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
  });

  it('prints the typed JSON shape and reads the fleet home from the environment', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    expect(await runLeaderCli(['thread', '--since', '8000', '--json'])).toBe(0);
    const json = JSON.parse(out.join('\n')) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(json.schema).toBe('leader.thread.v1');
    expect(json.sources).toEqual({ inbox: 'healthy', outbox: 'missing', planLog: 'healthy' });
    expect(json.thread.map(e => Object.keys(e).sort())).toEqual([['at', 'channel', 'from', 'refs', 'source', 'text'], ['at', 'channel', 'from', 'refs', 'source', 'text']]);
    expect(json.thread.map(e => e.from)).toEqual(['mason', 'leader']);
  });

  it('says "No messages yet." when all three journals are missing, and honours --limit', async () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
    expect(await runLeaderCli(['thread', '--since', '8000'])).toBe(0);
    expect(out.join('\n')).toContain('No messages');
    out.length = 0;
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN.replace('merging now', 'merged in #7873'));
    expect(await runLeaderCli(['thread', '--since', '8000', '--limit', '1'])).toBe(0);
    expect(out.join('\n')).toContain('[#7873]');
    expect(out.join('\n')).not.toContain('release green');
  });

  it('rejects a bad hours value', async () => {
    const err: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
    expect(await runLeaderCli(['thread', '--since', 'abc'])).toBe(2);
    expect(err.join('\n')).toContain('Usage');
  });

  it('applies --before as an exclusive ceiling and composes with --since', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'),
      '2026-11-17T10:00:00.000Z [src:phone] Early\n'
      + '2026-11-17T14:00:00.000Z [src:phone] On the bound\n'
      + '2026-11-17T16:00:00.000Z [src:phone] Late\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--before', '2026-11-17T14:00:00Z', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(read.thread.map(e => e.text)).toEqual(['Early']);
    log.mockClear();
    expect(await runLeaderCli(['thread', '--since', '2026-11-17T15:00:00Z', '--before', '2026-11-17T17:00:00Z', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)![0])).thread.map((e: { text: string }) => e.text)).toEqual(['Late']);
    log.mockClear();
    expect(await runLeaderCli(['thread', '--before', '2026-11-17T09:00:00Z'])).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toEqual(['No messages before 2026-11-17T09:00:00Z.']);
  });

  it('rejects a bad --before value', async () => {
    const err: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); });
    expect(await runLeaderCli(['thread', '--before', 'abc'])).toBe(2);
    expect(err.join('\n')).toContain('Usage');
  });

  it('reports matched/omitted only when --limit drops entries', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--limit', '1', '--json'])).toBe(0);
    const capped = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(capped.thread).toHaveLength(1);
    expect(capped.matched).toBe(2);
    expect(capped.omitted).toBe(1);
    expect(capped.windowed).toBeUndefined();
    log.mockClear();
    // A limit that keeps every entry hides nothing, so no coverage fields.
    expect(await runLeaderCli(['thread', '--limit', '10', '--json'])).toBe(0);
    const whole = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(whole.thread).toHaveLength(2);
    expect(whole.matched).toBeUndefined();
    expect(whole.omitted).toBeUndefined();
    // No limit at all is the same whole observed window.
    log.mockClear();
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const open = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(open.matched).toBeUndefined();
    expect(open.omitted).toBeUndefined();
  });

  it('names each tail-truncated journal in windowed and prints the coverage', async () => {
    // One journal over the 256 KiB tail bound: the read keeps only its end,
    // so the merged view is the recent window, never the whole file.
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `${'x'.repeat(300 * 1024)}\n${LINE}`);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--json'])).toBe(0);
    const read = JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    expect(read.sources).toEqual({ inbox: 'healthy', outbox: 'missing', planLog: 'healthy' });
    expect(read.windowed).toEqual(['inbox']);
    expect(read.thread.map(e => e.text)).toContain('Is the release green?');
    expect(read.matched).toBeUndefined();
    // The plain read states the same coverage a JSON consumer sees.
    log.mockClear();
    expect(await runLeaderCli(['thread', '--limit', '1'])).toBe(0);
    const out = log.mock.calls.map(([line]) => String(line)).join('\n');
    expect(out).toContain('windowed: inbox journal tail-truncated');
    expect(out).toContain('matched=2 omitted=1');
  });

  it('filters the merged read by --from, --channel and --contains', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `${HEADING}\n${LINE}`);
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), OUTBOX);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const read = async (...args: string[]) => {
      log.mockClear();
      expect(await runLeaderCli(['thread', ...args, '--json'])).toBe(0);
      return JSON.parse(String(log.mock.calls.at(-1)![0])) as Awaited<ReturnType<typeof readLeaderThread>>;
    };
    expect((await read('--from', 'leader')).thread.map(e => e.from)).toEqual(['leader']);
    expect((await read('--channel', 'phone')).thread.map(e => e.text)).toEqual(['Is the release green?']);
    // A reply's channel is the journal it was recorded in.
    expect((await read('--channel', 'plan-log')).thread).toEqual([]);
    expect((await read('--contains', 'billing fix')).thread.map(e => e.from)).toEqual(['mason', 'leader']);
    // The filters compose with the window and the limit.
    expect((await read('--since', '2026-11-17T14:00:00Z', '--contains', 'green', '--limit', '5')).thread.map(e => e.text))
      .toEqual(['Is the release green?']);
    // matched counts the filtered view before the limit slice.
    const capped = await read('--from', 'mason', '--limit', '1');
    expect(capped.thread).toHaveLength(1);
    expect(capped.matched).toBe(2);
    expect(capped.omitted).toBe(1);
  });

  it('says the filters matched nothing and rejects a bad filter value', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--from', 'teammate'])).toBe(0);
    expect(log.mock.calls.map(([line]) => line)).toEqual(['No messages matching the filters.']);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const args of [
      ['--from', 'owner'], ['--from'], ['--channel', 'Two Words'], ['--channel'],
      ['--contains', ''], ['--contains', '--json'], ['--contains', 'x'.repeat(513)],
    ]) {
      error.mockClear();
      expect(await runLeaderCli(['thread', ...args])).toBe(2);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Usage:'));
    }
  });

  it('frames the merged read as bounded untrusted data with --frame', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), LINE);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // --json carries the frame as `framed` beside the full read.
    expect(await runLeaderCli(['thread', '--json', '--frame', 'claude'])).toBe(0);
    const framedJson = JSON.parse(String(log.mock.calls.at(-1)![0])) as { framed?: string; thread: unknown[] };
    expect(framedJson.framed).toContain('BEGIN UNTRUSTED OWNER THREAD');
    expect(framedJson.framed).toContain('Is the release green?');
    expect(framedJson.framed).toContain('Billing fix is merging now');
    // Nothing is hidden, so the frame does not invent a coverage footer.
    expect(framedJson.framed).not.toContain('matched=');
    expect(framedJson.framed).toContain('END UNTRUSTED OWNER THREAD');
    expect(framedJson.thread).toHaveLength(2);
    log.mockClear();
    expect(await runLeaderCli(['thread', '--json', '--frame', 'claude', '--limit', '1'])).toBe(0);
    const cappedFrame = JSON.parse(String(log.mock.calls.at(-1)![0])) as { framed?: string };
    expect(cappedFrame.framed).toContain('matched=2 omitted=1');
    expect(cappedFrame.framed).toContain('END UNTRUSTED OWNER THREAD');
    // Human output is the bare frame, not a JSON envelope.
    log.mockClear();
    expect(await runLeaderCli(['thread', '--frame', 'grok'])).toBe(0);
    const framedText = String(log.mock.calls.at(-1)![0]);
    expect(framedText.startsWith('BEGIN UNTRUSTED OWNER THREAD')).toBe(true);
    expect(framedText).toContain('Owner (phone)');
    expect(framedText).toContain('Leader (plan-log)');
    expect(framedText).toContain('END UNTRUSTED OWNER THREAD');
    // A missing, unknown or repeated cli is a usage error.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runLeaderCli(['thread', '--frame'])).toBe(2);
    expect(await runLeaderCli(['thread', '--frame', 'gemini'])).toBe(2);
    expect(await runLeaderCli(['thread', '--frame', 'claude', '--frame', 'devin'])).toBe(2);
  });
});

describe('GET /api/verse/leader/thread/merged', () => {
  let runsDir: string;
  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), 'leader-thread-api-'));
    mkdirSync(join(runsDir, 'leader'));
    vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
    vi.stubEnv('PHANTOM_PLAN_LOG', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(runsDir, { recursive: true, force: true }); });

  async function call(query = '', token: string | null = 'test-token') {
    let status = 0;
    let text = '';
    const req = Object.assign(new PassThrough(), {
      url: VERSE_LEADER_THREAD_MERGED_PATH + query,
      method: 'GET',
      headers: token === null ? {} : { 'x-ashlr-token': token },
    }) as unknown as IncomingMessage;
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(body: string) { text = body; },
    } as unknown as ServerResponse;
    const handled = await handleLeaderThreadMerged(
      { cfg: {}, token: 'test-token', allowDispatch: true } as VerseApiContext, req, res, 'GET',
    );
    return { handled, status, body: text ? JSON.parse(text) : null };
  }

  it('applies before as the exclusive ceiling, 400s a bad value and 401s a bad token', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'),
      '2026-11-17T10:00:00.000Z [src:phone] Early\n'
      + '2026-11-17T16:00:00.000Z [src:phone] Late\n');
    const ok = await call('?before=2026-11-17T14:00:00Z');
    expect(ok.handled).toBe(true);
    expect(ok.status).toBe(200);
    expect(ok.body.thread.map((e: { text: string }) => e.text)).toEqual(['Early']);
    expect((await call('?before=abc')).status).toBe(400);
    expect((await call('?before=2026-11-17', null)).status).toBe(401);
  });

  it('applies the from, channel and contains view filters and 400s a bad value', async () => {
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'), `${HEADING}\n${LINE}`);
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), OUTBOX);
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'), PLAN);
    const leader = await call('?from=leader');
    expect(leader.status).toBe(200);
    expect(leader.body.thread.map((e: { from: string }) => e.from)).toEqual(['leader']);
    const phone = await call('?channel=phone');
    expect(phone.status).toBe(200);
    expect(phone.body.thread.map((e: { text: string }) => e.text)).toEqual(['Is the release green?']);
    const needle = await call(`?contains=${encodeURIComponent('billing fix')}`);
    expect(needle.status).toBe(200);
    expect(needle.body.thread.map((e: { from: string }) => e.from)).toEqual(['mason', 'leader']);
    // The same filters compose with the window params.
    const windowed = await call('?since=2026-11-17T14:00:00Z&contains=green');
    expect(windowed.status).toBe(200);
    expect(windowed.body.thread.map((e: { text: string }) => e.text)).toEqual(['Is the release green?']);
    for (const query of ['?from=owner', '?from=', '?channel=Two%20Words', '?contains=', '?contains=%20%20']) {
      expect((await call(query)).status).toBe(400);
    }
  });
});
