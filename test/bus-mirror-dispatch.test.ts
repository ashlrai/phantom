import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  buildFleetBusEnvelope,
  fleetBusEventId,
  mirrorDispatchToBus,
  readBusMirrorLag,
  readBusMirrorLagSync,
  type BusMirrorLagFeed,
  type BusMirrorLagOptions,
} from '../src/core/fleet/bus-mirror-dispatch.js';
import { readFleetBusFeed } from '../src/core/fleet/bus-feed.js';
import { appendBusInbox, inspectBusInbox, listBusInboxAfter, type BusInboxInspection, type BusInboxPost } from '../src/core/fleet/bus-inbox.js';
import { CHANNEL_BUS_TTL_MS } from '../src/core/fleet/channel-bus-publish.js';
import type { BusFeedEvent, BusFeedEventKind } from '../src/core/fleet/bus-feed.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { PRIVATE_STORAGE_TEST_CONTROL, _setPrivateStorageTestControlForTest, assurePrivateStoragePath } from '../src/core/util/private-storage.js';
import { createSemanticPrivateStorageHarness, trustedWindowsSystemRootForTest, type SemanticPrivateStorageHarness } from './helpers/semantic-private-storage.js';

const dirs: string[] = [];
const dir = () => { const root = mkdtempSync(join(tmpdir(), 'bus-mirror-')); dirs.push(root); return root; };
afterEach(() => {
  _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, undefined);
  dirs.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true }));
});
/**
 * A real bus store root. On POSIX the first append creates `fleet/` and
 * `fleet/bus-inbox/` itself, as production does under `<ashlr home>`, so the
 * fixture does nothing there.
 *
 * On Windows every append runs the strict `inspect-existing` check on both
 * directories, and that check requires this user as owner. An elevated CI token
 * creates directories owned by Administrators, and the store's icacls fast
 * path for a fresh directory sets the access list but not the owner. Left to
 * the store, every append would answer `unavailable` and nothing post. So the
 * fixture makes exactly those two directories private, with one
 * `secure-created` call each. That call sets owner and access list and reads
 * them back. It is the least work that passes the check: the batch adapter
 * only inspects files, and the store's own repair of an existing directory
 * stops at the anchor check, before PowerShell runs, for a root outside the
 * profile. Asserting each result makes a refusal fail here, with its reason.
 * The cursor's `queue/` directory has no private-storage precondition.
 *
 * Cost, counted per store call with the adapter stubbed: 2 PowerShell starts
 * here, 14 for the first append, 16 for each later one, 4 for a list or an
 * inspection of a store that has rows (2 when it has none). Only a repeat check
 * with no write to `bus-inbox/` in between is answered from the verdict cache.
 */
function busRoot(runs: string): string {
  const root = join(runs, 'fleet');
  if (process.platform !== 'win32') return root;
  for (const path of [root, join(root, 'bus-inbox')]) {
    mkdirSync(path);
    expect(assurePrivateStoragePath(path, 'directory', 'secure-created', { anchorPath: root }), path).toMatchObject({ ok: true });
  }
  return root;
}

/**
 * Windows only: answer the ACL adapter from the semantic harness instead of
 * starting PowerShell. The store still runs every lstat, lock, staged write and
 * rename for real, and still sends each private-path request. The harness
 * checks the request (executable, script hash, path inside the anchor, kind)
 * before it answers. The native case below covers the real adapter.
 */
function semanticAclAdapter(): SemanticPrivateStorageHarness | null {
  if (process.platform !== 'win32') return null;
  const harness = createSemanticPrivateStorageHarness({ systemRoot: trustedWindowsSystemRootForTest() });
  _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, { runner: harness.runner });
  return harness;
}
/** The whole budget of the native case, the same 30 seconds its siblings get. */
const NATIVE_BUDGET_MS = 30_000;
/** Adapter starts the native case may cost with no cache hit at all:
 * 2 (fixture) + 2 (inspection) + 14 (first append) + 4 (list). */
const NATIVE_ADAPTER_STARTS = 22;

const event = (at: string, kind: BusFeedEventKind, text: string): BusFeedEvent => ({ at, kind, text });
const feed = (events: BusFeedEvent[]) => async () => ({ events });
const okInspect: BusInboxInspection = {
  source: 'available', retainedCount: 0, retainedBytes: 0,
  maxMessages: 1024, maxBytes: 1024 * 1024, liveCount: 0, expiredCount: 0, skipped: 0,
};
const posted = () => vi.fn((envelope: BusEnvelope) =>
  ({ status: 'posted' as const, id: envelope.id, cursor: 1 }));

function harness(events: BusFeedEvent[], opts: { append?: (envelope: BusEnvelope) => BusInboxPost; inspect?: () => BusInboxInspection } = {}) {
  const append = opts.append ?? posted();
  const cursorFile = join(dir(), 'queue', 'bus-mirror.cursor');
  return {
    cursorFile,
    append,
    run: () => mirrorDispatchToBus({
      read: feed(events), append, inspect: opts.inspect ?? (() => okInspect), cursorFile,
    }),
  };
}

describe('fleet dispatch bus mirror', () => {
  it('builds a deterministic fleet -> all P2 fleet-event envelope', () => {
    const at = '2026-10-31 23:51:00';
    const text = 'RQ-PHX-FOO31 phantom claude frontier';
    const envelope = buildFleetBusEnvelope(event(at, 'launch', text));
    expect(envelope.id).toBe(`fleet-launch-${createHash('sha256').update(at + text, 'utf8').digest('hex').slice(0, 16)}`);
    expect(envelope.id).toBe(fleetBusEventId('launch', at, text));
    expect(envelope).toMatchObject({ from: 'fleet', to: 'all', priority: 'P2', ttl: CHANNEL_BUS_TTL_MS });
    expect(envelope.body).toEqual({ kind: 'fleet-event', event: 'launch', at, text, job: 'RQ-PHX-FOO31', lane: 'claude' });
    // Same event, same id — the store's id dedupe makes re-scans idempotent.
    expect(buildFleetBusEnvelope(event(at, 'launch', text)).id).toBe(envelope.id);
    expect(buildFleetBusEnvelope(event(at, 'launch', `${text} later`)).id).not.toBe(envelope.id);
  });

  it('extracts the first job token and first known lane, omitting both when absent', () => {
    const withLane = buildFleetBusEnvelope(event('2026-10-31 00:00:01', 'lane-hold', 'claude autobackoff job=RQ-PHX-BAR9 until=x'));
    expect(withLane.body).toMatchObject({ job: 'RQ-PHX-BAR9', lane: 'claude' });
    const unknownLane = buildFleetBusEnvelope(event('2026-10-31 00:00:02', 'lane-hold', 'released lane-a by reset-detect'));
    expect(unknownLane.body).not.toHaveProperty('job');
    expect(unknownLane.body).not.toHaveProperty('lane');
    const noJob = buildFleetBusEnvelope(event('2026-10-31 00:00:03', 'inbox', 'new entry from mason'));
    expect(noJob.body).not.toHaveProperty('job');
    expect(buildFleetBusEnvelope(event('2026-10-31 00:00:04', 'other', 'x'.repeat(600))).body)
      .toMatchObject({ text: 'x'.repeat(500) });
  });

  it('posts each new event oldest first and records the counters', async () => {
    const append = posted();
    const events = [
      event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 phantom claude frontier'),
      event('2026-10-31 23:52:00', 'published', 'RQ-PHX-A1 pr opened'),
      event('2026-10-31 23:53:00', 'other', 'MERGED RQ-PHX-A1'),
    ];
    // Deliberately out of order: the mirror appends oldest first regardless.
    const { run } = harness([...events].reverse(), { append });
    const result = await run();
    expect(result).toMatchObject({ scanned: 3, posted: 3, duplicate: 0, skipped: 0, reason: 'ok' });
    expect(append.mock.calls.map((call) => (call[0] as BusEnvelope).body)).toEqual(
      events.map((e) => expect.objectContaining({ at: e.at, event: e.kind })));
  });

  it('advances the {at, key} cursor and skips covered rows on the next run', { timeout: 30_000 }, async () => {
    // Four real appends cost 60 to 80 PowerShell starts on Windows, more than
    // this budget holds, so the adapter answers come from the harness there.
    const adapter = semanticAclAdapter();
    const runs = dir(), root = busRoot(runs), cursorFile = join(runs, 'queue', 'bus-mirror.cursor');
    const events = [
      event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 phantom claude frontier'),
      event('2026-10-31 23:52:00', 'published', 'RQ-PHX-A1 pr opened'),
      event('2026-10-31 23:53:00', 'other', 'MERGED RQ-PHX-A1'),
    ];
    // Every real store answer in order, so a refused pass names the refusing
    // step (an unavailable inspection or the append's own status).
    const answers: string[] = [];
    const deps = (evs: BusFeedEvent[]) => ({
      read: feed(evs),
      append: (envelope: BusEnvelope, o?: { now?: () => number }) => {
        const post = appendBusInbox(envelope, { root, now: o?.now });
        answers.push(`append:${post.status}`);
        return post;
      },
      inspect: (o?: { now?: () => number }) => {
        const inspection = inspectBusInbox({ root, now: o?.now });
        if (inspection.source === 'unavailable') answers.push('inspect:unavailable');
        return inspection;
      },
      cursorFile,
    });
    const first = await mirrorDispatchToBus(deps(events));
    expect(answers).toEqual(['append:posted', 'append:posted', 'append:posted']);
    expect(first).toMatchObject({ posted: 3, skipped: 0, reason: 'ok' });
    const cursor = JSON.parse(readFileSync(cursorFile, 'utf8')) as { at: string; key: string };
    expect(cursor).toEqual({ at: events[2]!.at, key: fleetBusEventId('other', events[2]!.at, events[2]!.text) });
    // Second run over the same rows: nothing posts and nothing is attempted again.
    const second = await mirrorDispatchToBus(deps(events));
    expect(second).toMatchObject({ scanned: 3, posted: 0, duplicate: 0, skipped: 3, reason: 'ok' });
    expect(answers).toHaveLength(3);
    // A newer event posts alone; the cursor advances to it.
    const next = [...events, event('2026-10-31 23:54:00', 'inbox', 'new entry from mason')];
    expect(await mirrorDispatchToBus(deps(next))).toMatchObject({ posted: 1, skipped: 3, reason: 'ok' });
    expect(answers).toEqual(['append:posted', 'append:posted', 'append:posted', 'append:posted']);
    expect(JSON.parse(readFileSync(cursorFile, 'utf8'))).toMatchObject({ at: next[3]!.at });
    const page = listBusInboxAfter(0, 50, { root });
    expect(page.status === 'ok' && page.messages.map((m) => m.envelope.from)).toEqual(['fleet', 'fleet', 'fleet', 'fleet']);
    // The store asked for its strict directory check; nothing went around it.
    if (adapter) {
      expect(adapter.requests).toContainEqual(
        expect.objectContaining({ mode: 'inspect-existing', kind: 'directory', paths: [join(root, 'bus-inbox')] }));
    }
  });

  it('round-trips one event through the native ACL-protected store in a bounded number of adapter starts', { timeout: NATIVE_BUDGET_MS }, async () => {
    // The real adapter with the production verdict cache; the observer only counts.
    let starts = 0;
    _setPrivateStorageTestControlForTest(PRIVATE_STORAGE_TEST_CONTROL, {
      observeInvocation: () => { starts++; }, enableVerdictCache: true,
    });
    // Where the time went, per phase, attached to every assertion below.
    const phases: string[] = [], began = Date.now();
    const phase = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
      const at = Date.now(), before = starts;
      try { return await run(); }
      finally { phases.push(`${name}: ${starts - before} adapter starts, ${Date.now() - at} ms`); }
    };
    const report = () => phases.join('; ');
    const runs = dir(), cursorFile = join(runs, 'queue', 'bus-mirror.cursor');
    const only = event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 phantom claude frontier');
    const root = await phase('fixture', () => busRoot(runs));
    const answers: string[] = [];
    const deps = {
      read: feed([only]),
      append: (envelope: BusEnvelope, o?: { now?: () => number }) => {
        const post = appendBusInbox(envelope, { root, now: o?.now });
        answers.push(`append:${post.status}`);
        return post;
      },
      inspect: (o?: { now?: () => number }) => {
        const inspection = inspectBusInbox({ root, now: o?.now });
        answers.push(`inspect:${inspection.source}`);
        return inspection;
      },
      cursorFile,
    };
    const first = await phase('mirror', () => mirrorDispatchToBus(deps));
    expect(answers, report()).toEqual(['inspect:missing', 'append:posted']);
    expect(first, report()).toMatchObject({ scanned: 1, posted: 1, duplicate: 0, skipped: 0, reason: 'ok' });
    const page = await phase('read', () => listBusInboxAfter(0, 50, { root }));
    expect(page, report()).toMatchObject({
      status: 'ok', nextCursor: 1,
      messages: [{ cursor: 1, envelope: { id: fleetBusEventId('launch', only.at, only.text), from: 'fleet', to: 'all' } }],
    });
    // The covered row is settled by the cursor alone: no store call, no adapter start.
    const settled = starts;
    expect(await phase('replay', () => mirrorDispatchToBus(deps)), report())
      .toMatchObject({ scanned: 1, posted: 0, duplicate: 0, skipped: 1, reason: 'ok' });
    expect(answers).toHaveLength(2);
    expect(starts - settled, report()).toBe(0);
    expect(starts, report()).toBeLessThanOrEqual(NATIVE_ADAPTER_STARTS);
    // Synchronous work is only timed out after it returns; fail with the phases instead.
    expect(Date.now() - began, report()).toBeLessThan(NATIVE_BUDGET_MS);
  });

  it('posts only the rows after the cursor key within one timestamp', async () => {
    const cursorFile = join(dir(), 'queue', 'bus-mirror.cursor');
    const [a, b, c] = [
      event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 one'),
      event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-B2 two'),
      event('2026-10-31 23:51:00', 'published', 'RQ-PHX-B2 three'),
    ];
    const deps = (evs: BusFeedEvent[]) => ({
      read: feed(evs), append: posted(), inspect: () => okInspect, cursorFile,
    });
    expect(await mirrorDispatchToBus(deps([a, b]))).toMatchObject({ posted: 2 });
    expect(await mirrorDispatchToBus(deps([a, b, c]))).toMatchObject({ posted: 1, skipped: 2, reason: 'ok' });
  });

  it('stops before posting when the store is near its caps', async () => {
    const nearFull: BusInboxInspection = { ...okInspect, retainedCount: 950 };
    const append = posted();
    const { run } = harness([event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 x')], { append, inspect: () => nearFull });
    expect(await run()).toMatchObject({ scanned: 1, posted: 0, reason: 'headroom' });
    expect(append).not.toHaveBeenCalled();
    const nearBytes: BusInboxInspection = { ...okInspect, retainedBytes: Math.ceil(0.9 * okInspect.maxBytes) };
    const second = harness([event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 x')], { inspect: () => nearBytes });
    expect((await second.run()).reason).toBe('headroom');
  });

  it('stops on a full store without throwing and lets the next run retry', { timeout: 30_000 }, async () => {
    const runs = dir(), root = busRoot(runs), cursorFile = join(runs, 'queue', 'bus-mirror.cursor');
    const events = [event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 x')];
    const failing = await mirrorDispatchToBus({
      read: feed(events),
      append: () => ({ status: 'full' }),
      inspect: () => okInspect,
      cursorFile,
    });
    expect(failing).toMatchObject({ posted: 0, reason: 'full' });
    expect(existsSync(cursorFile)).toBe(false);
    const retry = await mirrorDispatchToBus({
      read: feed(events),
      append: (envelope: BusEnvelope, o?: { now?: () => number }) => appendBusInbox(envelope, { root, now: o?.now }),
      inspect: (o?: { now?: () => number }) => inspectBusInbox({ root, now: o?.now }),
      cursorFile,
    });
    expect(retry).toMatchObject({ posted: 1, reason: 'ok' });
    expect(existsSync(cursorFile)).toBe(true);
  });

  it('skips permanently refused envelopes and keeps mirroring later events', async () => {
    const append = vi.fn((envelope: BusEnvelope): BusInboxPost =>
      (envelope.body as { text?: string }).text === 'poison'
        ? { status: 'conflict' }
        : { status: 'posted', id: envelope.id, cursor: 1 });
    const events = [
      event('2026-10-31 23:51:00', 'other', 'poison'),
      event('2026-10-31 23:52:00', 'launch', 'RQ-PHX-A1 x'),
    ];
    const { run, cursorFile } = harness(events, { append });
    expect(await run()).toMatchObject({ posted: 1, skipped: 1, reason: 'ok' });
    // The refused row advanced the cursor so it never stalls the mirror.
    expect(JSON.parse(readFileSync(cursorFile, 'utf8'))).toMatchObject({ at: events[1]!.at });
  });

  it('re-reads at the widest limit when the feed reports omitted events, then reports remaining coverage', async () => {
    const cursorFile = join(dir(), 'queue', 'bus-mirror.cursor');
    const seen: number[] = [];
    const narrow = [event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 narrow'),
      event('2026-10-31 23:52:00', 'published', 'RQ-PHX-A1 narrow-two')];
    const wide = [event('2026-10-31 23:50:00', 'inbox', 'RQ-PHX-A1 wide-one'),
      event('2026-10-31 23:50:30', 'incident', 'RQ-PHX-A1 wide-two'),
      ...narrow];
    const read = async (opts: { limit: number }) => {
      seen.push(opts.limit);
      return opts.limit >= 500
        ? { events: wide, eventsOmitted: 0, eventsWindowed: false }
        : { events: narrow, eventsOmitted: 3, eventsWindowed: true };
    };
    const append = posted();
    const result = await mirrorDispatchToBus({ read, append, inspect: () => okInspect, cursorFile });
    // The limit-cut first page triggered exactly one wider read.
    expect(seen).toEqual([50, 500]);
    // The wide page's events all mirrored oldest-first; coverage reports the
    // final page's verdicts, not the discarded narrow page's.
    expect(result).toMatchObject({ scanned: 4, posted: 4, omitted: 0, windowed: false, reason: 'ok' });
    expect(append.mock.calls.map((call) => (call[0] as BusEnvelope).body))
      .toEqual(wide.map((e) => expect.objectContaining({ at: e.at, event: e.kind })));
  });

  it('keeps the widest page and reports still-hidden events and windowing', async () => {
    const cursorFile = join(dir(), 'queue', 'bus-mirror.cursor');
    const evs = [event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 x')];
    const seen: number[] = [];
    const read = async (opts: { limit: number }) => {
      seen.push(opts.limit);
      return { events: evs, eventsOmitted: 12, eventsWindowed: true };
    };
    // Already asking for the widest page there is no second read to try;
    // the remaining gap is reported, never silently skipped.
    const result = await mirrorDispatchToBus({ read, append: posted(), inspect: () => okInspect,
      cursorFile, limit: 500 });
    expect(seen).toEqual([500]);
    expect(result).toMatchObject({ posted: 1, omitted: 12, windowed: true, reason: 'ok' });
  });

  it('reports null coverage for readers that do not report it', async () => {
    const { run } = harness([event('2026-10-31 23:51:00', 'launch', 'RQ-PHX-A1 x')]);
    expect(await run()).toMatchObject({ posted: 1, omitted: null, windowed: null, reason: 'ok' });
  });

  it('never throws: read, inspect and append failures all land in reason', async () => {
    const cursorFile = join(dir(), 'queue', 'bus-mirror.cursor');
    expect(await mirrorDispatchToBus({
      read: async () => { throw new Error('gone'); }, inspect: () => okInspect, cursorFile,
    })).toMatchObject({ scanned: 0, reason: 'unavailable' });
    expect(await mirrorDispatchToBus({
      read: feed([event('2026-10-31 23:51:00', 'launch', 'x')]),
      inspect: () => { throw new Error('denied'); }, cursorFile,
    })).toMatchObject({ reason: 'unavailable' });
    expect(await mirrorDispatchToBus({
      read: feed([event('2026-10-31 23:51:00', 'launch', 'x')]),
      inspect: () => okInspect,
      append: () => { throw new Error('readonly'); },
      cursorFile,
    })).toMatchObject({ reason: 'unavailable' });
    expect(await mirrorDispatchToBus({
      read: feed([event('2026-10-31 23:51:00', 'launch', 'x')]),
      inspect: () => ({ ...okInspect, source: 'unavailable' as const, retainedCount: null, retainedBytes: null }),
      cursorFile,
    })).toMatchObject({ reason: 'unavailable' });
  });
});

describe('readBusMirrorLag', () => {
  const NOW = Date.parse('2026-11-07T12:00:00Z');
  /** dispatch-events.log stamps are local wall time; build them from an
   * epoch so the read is TZ-proof, with `atIso` carrying the absolute
   * instant the staleness check prefers. */
  const stamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const ev = (ms: number, kind: BusFeedEventKind, text: string): BusFeedEvent => ({
    at: stamp(ms), atIso: new Date(ms).toISOString(), kind, text,
  });
  const lagFeed = (events: BusFeedEvent[], over: Partial<BusMirrorLagFeed> = {}): BusMirrorLagFeed => ({
    events, sources: { events: 'healthy' }, eventsOmitted: 0, eventsWindowed: false, ...over,
  });
  const cursorFile = (runs: string): string => join(runs, 'queue', 'bus-mirror.cursor');
  const writeCursor = (runs: string, cursor: { at: string; key: string } | string): void => {
    mkdirSync(join(runs, 'queue'), { recursive: true, mode: 0o700 });
    writeFileSync(cursorFile(runs), typeof cursor === 'string' ? cursor : `${JSON.stringify(cursor)}\n`, { mode: 0o600 });
  };
  const read = (runs: string, feed: BusMirrorLagFeed | (() => Promise<BusMirrorLagFeed>),
    over: Partial<BusMirrorLagOptions> = {}) =>
    readBusMirrorLag({
      runsDir: runs,
      readFeed: typeof feed === 'function' ? feed : async () => feed,
      now: () => NOW, ...over,
    });

  it('reports missing when the feed observed no complete events', async () => {
    const runs = dir();
    expect(await read(runs, lagFeed([], { sources: { events: 'missing' } }))).toEqual({ status: 'missing' });
    expect(await read(runs, lagFeed([]))).toEqual({ status: 'missing' });
  });

  it('reports unavailable on a throwing feed or unobserved degraded coverage, never a guessed count', async () => {
    const runs = dir();
    const events = [ev(NOW - 60_000, 'launch', 'RQ-PHX-A1 x')];
    expect(await read(runs, async () => { throw new Error('gone'); })).toEqual({ status: 'unavailable' });
    expect(await read(runs, lagFeed(events, { sources: { events: 'degraded' }, eventsOmitted: null, eventsWindowed: null })))
      .toEqual({ status: 'unavailable' });
    // An observed degraded read — a torn final row the parser already
    // excluded — still proves its coverage fields, so the verdict is 'ok'.
    expect(await read(runs, lagFeed(events, { sources: { events: 'degraded' }, eventsOmitted: 2 })))
      .toMatchObject({ status: 'ok', pending: 1 });
    // The same observed-degraded read with no complete rows is a proven
    // empty 'ok', not a false 'missing' — the file exists.
    expect(await read(runs, lagFeed([], { sources: { events: 'degraded' }, eventsOmitted: 0 })))
      .toMatchObject({ status: 'ok', pending: 0, stale: 0, newest: null });
  });

  it('counts every feed event pending with no cursor and stamps the debt', async () => {
    const runs = dir();
    const events = [
      ev(NOW - 10 * 60_000, 'launch', 'RQ-PHX-A1 phantom claude frontier'),
      ev(NOW - 60_000, 'published', 'RQ-PHX-A1 pr opened'),
      ev(NOW - 30_000, 'inbox', 'new entry from mason'),
    ];
    const lag = await read(runs, lagFeed(events));
    expect(lag).toMatchObject({
      status: 'ok', pending: 3, stale: 1, cursor: 'missing', cursorAt: null,
      omitted: 0, windowed: false,
      pendingSince: new Date(NOW - 10 * 60_000).toISOString(),
      jobs: ['RQ-PHX-A1'],
      newest: { kind: 'inbox', at: new Date(NOW - 30_000).toISOString(), text: 'new entry from mason' },
    });
  });

  it("skips the rows the cursor already covered, with the pass's own key rule", async () => {
    const runs = dir();
    const [e1, e2, e3, e4] = [
      ev(NOW - 40 * 60_000, 'launch', 'RQ-PHX-A1 one'),
      ev(NOW - 30 * 60_000, 'published', 'RQ-PHX-A1 two'),
      // Same `at` as e2, later in the file: the recorded key marks e2 as the
      // last mirrored row, so e3 still pends — the pass's findIndex rule.
      ev(NOW - 30 * 60_000, 'published', 'RQ-PHX-A1 three'),
      ev(NOW - 20 * 60_000, 'inbox', 'RQ-PHX-A1 four'),
    ];
    writeCursor(runs, { at: e2.at, key: fleetBusEventId('published', e2.at, e2.text) });
    const lag = await read(runs, lagFeed([e4, e2, e1, e3]));
    expect(lag).toMatchObject({
      status: 'ok', pending: 2, stale: 2, cursor: 'present', cursorAt: e2.at,
      pendingSince: new Date(NOW - 30 * 60_000).toISOString(),
      newest: { kind: 'inbox', text: 'RQ-PHX-A1 four' },
    });
  });

  it('counts staleness strictly past the bound and leaves unparseable times out of it', async () => {
    const runs = dir();
    const atBound = ev(NOW - 300_000, 'launch', 'RQ-PHX-A1 bound');
    const pastBound = ev(NOW - 300_001, 'launch', 'RQ-PHX-A1 past');
    const undated = { at: 'not a stamp', kind: 'other' as const, text: 'RQ-PHX-A1 undated' };
    const lag = await read(runs, lagFeed([atBound, pastBound, undated]));
    // Exactly at the 5-minute bound is not yet stale; a millisecond past is.
    // The unparseable row still counts pending but can prove no staleness
    // and no debt start — unknown stays out of both.
    expect(lag).toMatchObject({
      status: 'ok', pending: 3, stale: 1,
      pendingSince: new Date(NOW - 300_001).toISOString(),
    });
  });

  it('keeps the pending count exact under an unreadable cursor and reports the state', async () => {
    const runs = dir();
    writeCursor(runs, '{"at":"2026-11-07 10:00:00","key":');
    const lag = await read(runs, lagFeed([ev(NOW - 60_000, 'launch', 'RQ-PHX-A1 x')]));
    expect(lag).toMatchObject({ status: 'ok', pending: 1, cursor: 'unreadable', cursorAt: null });
  });

  it('leaves nothing pending when the cursor stands ahead of the feed head', async () => {
    const runs = dir();
    writeCursor(runs, { at: stamp(NOW + 60_000), key: 'fleet-launch-deadbeef' });
    const lag = await read(runs, lagFeed([ev(NOW - 60_000, 'launch', 'RQ-PHX-A1 x')]));
    expect(lag).toMatchObject({ status: 'ok', pending: 0, stale: 0, newest: null, pendingSince: null, jobs: [] });
  });

  it('carries the feed coverage fields verbatim, null when unreported', async () => {
    const runs = dir();
    const events = [ev(NOW - 60_000, 'launch', 'RQ-PHX-A1 x')];
    expect(await read(runs, lagFeed(events, { eventsOmitted: 7, eventsWindowed: true })))
      .toMatchObject({ omitted: 7, windowed: true });
    const bare: BusMirrorLagFeed = { events };
    expect(await read(runs, bare)).toMatchObject({ omitted: null, windowed: null });
  });

  it('agrees with a real pass: mirrored events leave nothing pending, new ones count', { timeout: 30_000 }, async () => {
    const runs = dir();
    const eventsFile = join(runs, 'dispatch-events.log');
    const lines = [
      `${stamp(NOW - 10 * 60_000)} LAUNCH RQ-PHX-A1 phantom claude frontier`,
      `${stamp(NOW - 9 * 60_000)} PUBLISHED RQ-PHX-A1 pr opened`,
      `${stamp(NOW - 8 * 60_000)} INBOX new entry from mason`,
    ];
    writeFileSync(eventsFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    const pass = () => mirrorDispatchToBus({
      read: (opts: { limit: number }) => readFleetBusFeed({ runsDir: runs, limit: opts.limit }),
      append: posted(), inspect: () => okInspect, cursorFile: cursorFile(runs),
    });
    expect(await pass()).toMatchObject({ scanned: 3, posted: 3, reason: 'ok' });
    // The durable cursor the pass wrote is exactly what the lag read joins.
    expect(await readBusMirrorLag({ runsDir: runs, now: () => NOW }))
      .toMatchObject({ status: 'ok', pending: 0, stale: 0, cursor: 'present' });
    appendFileSync(eventsFile, `${stamp(NOW - 30_000)} LAUNCH RQ-PHX-B2 phantom devin frontier\n`, { mode: 0o600 });
    const lag = await readBusMirrorLag({ runsDir: runs, now: () => NOW });
    expect(lag).toMatchObject({
      status: 'ok', pending: 1, stale: 0, cursor: 'present',
      pendingSince: new Date(NOW - 30_000).toISOString(), jobs: ['RQ-PHX-B2'],
      // The feed's event text keeps its log token prefix.
      newest: { kind: 'launch', text: 'LAUNCH RQ-PHX-B2 phantom devin frontier' },
    });
  });
});

describe('readBusMirrorLagSync', () => {
  const NOW = Date.parse('2026-11-07T12:00:00Z');
  const stamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };

  it('agrees field-for-field with the async read on the same files', async () => {
    const runs = mkdtempSync(join(tmpdir(), 'bus-mirror-sync-'));
    dirs.push(runs);
    writeFileSync(join(runs, 'dispatch-events.log'), [
      `${stamp(NOW - 10 * 60_000)} LAUNCH RQ-PHX-A1 phantom claude frontier`,
      `${stamp(NOW - 60_000)} PUBLISHED RQ-PHX-A1 pr opened`,
      `${stamp(NOW - 30_000)} INBOX new entry from mason`,
    ].join('\n') + '\n', { mode: 0o600 });
    mkdirSync(join(runs, 'queue'), { recursive: true });
    writeFileSync(join(runs, 'queue', 'bus-mirror.cursor'),
      `${JSON.stringify({ at: stamp(NOW - 60_000), key: 'fleet-published-deadbeef' })}\n`, { mode: 0o600 });
    const sync = readBusMirrorLagSync({ runsDir: runs, now: () => NOW });
    const asyncRead = await readBusMirrorLag({ runsDir: runs, now: () => NOW });
    // The sync probe the bus status section runs and the async read the
    // unified inbox serves share the feed tail, the verdict and the clock —
    // identical inputs can never produce different uncovered sets.
    expect(sync).toEqual(asyncRead);
    expect(sync).toMatchObject({ status: 'ok', pending: 2, cursor: 'present' });
  });

  it('reports the same missing and unavailable states without awaiting', async () => {
    const runs = mkdtempSync(join(tmpdir(), 'bus-mirror-sync-'));
    dirs.push(runs);
    expect(readBusMirrorLagSync({ runsDir: runs, now: () => NOW }))
      .toEqual(await readBusMirrorLag({ runsDir: runs, now: () => NOW }));
    // A directory where the events file belongs is unobserved on both reads.
    mkdirSync(join(runs, 'dispatch-events.log'));
    expect(readBusMirrorLagSync({ runsDir: runs, now: () => NOW }))
      .toEqual(await readBusMirrorLag({ runsDir: runs, now: () => NOW }));
    expect(readBusMirrorLagSync({ runsDir: runs, now: () => NOW }))
      .toEqual({ status: 'unavailable' });
  });
});
