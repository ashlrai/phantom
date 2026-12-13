/**
 * Comms request expiry — one unanswered question must not block the queue.
 *
 * Live incident: a question sent 2026-06-28 was never answered. Because only
 * one request may be outstanding, every later digest and Leader briefing (585
 * of them) sat pending for three months and `ashlr comms digest|ask-vision`
 * exited 1, which failed the daily ai.ashlr.oversight job.
 *
 * Invariants:
 *   - an outstanding question/approval older than the TTL is expired
 *   - pending requests older than the TTL are expired (no stale flood on unblock)
 *   - fresh requests and unparseable timestamps are untouched
 *   - expiry is never an answer: a late reply resolves nothing
 *   - runCommsCycle expires first, then sends the next fresh request
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sendCalls: string[] = [];
vi.mock('../src/core/integrations/imessage.js', () => ({
  sendIMessage: async (text: string) => {
    sendCalls.push(text);
    return { ok: true };
  },
  pollInboundReplies: async () => [],
}));

import {
  DEFAULT_REQUEST_TTL_HOURS,
  expireStaleRequests,
  listRequests,
  markSent,
  outstanding,
  readCommsQueue,
  readCommsRequests,
  type CommsRequest,
} from '../src/core/comms/requests.js';
import { commsRequestTtlMs, runCommsCycle } from '../src/core/comms/dispatch.js';
import { makeCfg } from './helpers/h1-fixture.js';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-09-25T12:00:00.000Z');

let tmpHome: string;
let prevHome: string | undefined;

beforeEach(() => {
  sendCalls.length = 0;
  prevHome = process.env.HOME;
  tmpHome = mkdtempSync(join(tmpdir(), 'ashlr-comms-expiry-'));
  process.env.HOME = tmpHome;
});

afterEach(() => {
  vi.useRealTimers();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function seed(records: Array<Partial<CommsRequest> & Pick<CommsRequest, 'id' | 'status'>>): void {
  const dir = join(tmpHome, '.ashlr', 'comms');
  mkdirSync(dir, { recursive: true });
  const lines = records.map((r) =>
    JSON.stringify({
      kind: 'test',
      type: 'question',
      text: `text ${r.id}`,
      options: ['yes', 'no'],
      createdAt: iso(NOW),
      ...r,
    }),
  );
  writeFileSync(join(dir, 'requests.jsonl'), lines.join('\n') + '\n', 'utf8');
}

function statusOf(id: string): string | undefined {
  return listRequests().find((r) => r.id === id)?.status;
}

describe('expireStaleRequests', () => {
  it('expires an outstanding question older than the TTL and unblocks the queue', () => {
    seed([
      { id: 'old-q', status: 'sent', createdAt: iso(NOW - 90 * 24 * HOUR), sentAt: iso(NOW - 89 * 24 * HOUR) },
      { id: 'fresh-report', status: 'pending', type: 'report', options: [], createdAt: iso(NOW - HOUR) },
    ]);
    expect(outstanding()?.id).toBe('old-q');

    const result = expireStaleRequests(NOW, 48 * HOUR);

    expect(result).toEqual({ expiredSent: 1, expiredPending: 0 });
    expect(statusOf('old-q')).toBe('expired');
    expect(listRequests().find((r) => r.id === 'old-q')?.expiredAt).toBe(iso(NOW));
    expect(outstanding()).toBeUndefined();
    expect(statusOf('fresh-report')).toBe('pending');
  });

  it('ages a sent question from sentAt, not createdAt', () => {
    seed([{ id: 'q', status: 'sent', createdAt: iso(NOW - 100 * HOUR), sentAt: iso(NOW - HOUR) }]);
    expect(expireStaleRequests(NOW, 48 * HOUR)).toEqual({ expiredSent: 0, expiredPending: 0 });
    expect(statusOf('q')).toBe('sent');
  });

  it('expires stale pending requests so unblocking does not flood stale digests', () => {
    seed([
      { id: 'stale-1', status: 'pending', type: 'report', createdAt: iso(NOW - 72 * HOUR) },
      { id: 'stale-2', status: 'pending', type: 'question', createdAt: iso(NOW - 49 * HOUR) },
      { id: 'fresh', status: 'pending', type: 'report', createdAt: iso(NOW - 47 * HOUR) },
    ]);
    expect(expireStaleRequests(NOW, 48 * HOUR)).toEqual({ expiredSent: 0, expiredPending: 2 });
    expect(statusOf('stale-1')).toBe('expired');
    expect(statusOf('stale-2')).toBe('expired');
    expect(statusOf('fresh')).toBe('pending');
  });

  it('never touches answered/expired records or unparseable timestamps', () => {
    seed([
      { id: 'answered', status: 'answered', createdAt: iso(NOW - 500 * HOUR), answerIndex: 0 },
      { id: 'bad-ts', status: 'pending', createdAt: 'not-a-date' },
    ]);
    const before = readFileSync(join(tmpHome, '.ashlr', 'comms', 'requests.jsonl'), 'utf8');
    expect(expireStaleRequests(NOW, 48 * HOUR)).toEqual({ expiredSent: 0, expiredPending: 0 });
    expect(readFileSync(join(tmpHome, '.ashlr', 'comms', 'requests.jsonl'), 'utf8')).toBe(before);
  });

  it('is a no-op for a non-positive or non-finite TTL', () => {
    seed([{ id: 'old', status: 'pending', createdAt: iso(NOW - 500 * HOUR) }]);
    expect(expireStaleRequests(NOW, 0)).toEqual({ expiredSent: 0, expiredPending: 0 });
    expect(expireStaleRequests(NOW, Number.NaN)).toEqual({ expiredSent: 0, expiredPending: 0 });
    expect(statusOf('old')).toBe('pending');
  });

  it('never throws when the store is absent', () => {
    expect(expireStaleRequests(NOW, HOUR)).toEqual({ expiredSent: 0, expiredPending: 0 });
  });

  it('bounds the store read: live requests at the tail survive a file grown past the cap', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    // Historical rows past the 8×1024×1024-byte tail cap, then the live request at the tail.
    const junk = `{"id":"hist","kind":"test","type":"report","text":"${'h'.repeat(1024)}","options":[],"status":"answered","createdAt":"${iso(NOW - 999 * HOUR)}"}\n`.repeat(9000);
    seed([]);
    writeFileSync(join(dir, 'requests.jsonl'), junk, 'utf8');
    seed([{ id: 'live-q', status: 'pending', createdAt: iso(NOW - HOUR) }]);
    // live-q is appended to the junk-filled file.
    const merged = `${junk}${JSON.stringify({ id: 'live-q', kind: 'test', type: 'question', text: 'live', options: ['y', 'n'], status: 'pending', createdAt: iso(NOW - HOUR) })}\n`;
    writeFileSync(join(dir, 'requests.jsonl'), merged, 'utf8');

    const all = listRequests();
    // The tail window is bounded: it cannot hold all 9000 history rows.
    expect(all.length).toBeLessThan(9000);
    expect(all.at(-1)?.id).toBe('live-q');
    expect(expireStaleRequests(NOW, 48 * HOUR)).toEqual({ expiredSent: 0, expiredPending: 0 });
    expect(statusOf('live-q')).toBe('pending');
    // A rewrite compacts resolved history to the read window — the journal
    // stays bounded while live rows are kept wherever they sit.
    markSent('live-q');
    const after = readFileSync(join(dir, 'requests.jsonl'), 'utf8');
    expect(Buffer.byteLength(after)).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(after).toContain('"status":"sent"');
    expect(statusOf('live-q')).toBe('sent');
  });

  it('preserves a live request older than the read window when a mutation rewrites the store', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    const ancientPending = { id: 'ancient-pending', kind: 'test', type: 'question', text: 'still waiting', options: ['y', 'n'], status: 'pending', createdAt: iso(NOW - 999 * HOUR) };
    const junk = `{"id":"hist","kind":"test","type":"report","text":"${'h'.repeat(1024)}","options":[],"status":"answered","createdAt":"${iso(NOW - 999 * HOUR)}"}\n`.repeat(9000);
    const fresh = { id: 'live-q', kind: 'test', type: 'question', text: 'live', options: ['y', 'n'], status: 'pending', createdAt: iso(NOW - HOUR) };
    writeFileSync(join(dir, 'requests.jsonl'), `${JSON.stringify(ancientPending)}\n${junk}${JSON.stringify(fresh)}\n`, 'utf8');

    // The ancient pending row sits before the 8 MiB tail window: reads
    // cannot see it, but it is live queue state — a rewrite must keep it.
    expect(listRequests().some((r) => r.id === 'ancient-pending')).toBe(false);

    markSent('live-q');

    const after = readFileSync(join(dir, 'requests.jsonl'), 'utf8');
    const kept = after.split('\n').filter((l) => l.includes('"id":"ancient-pending"'));
    expect(kept).toHaveLength(1);
    expect((JSON.parse(kept[0]!) as CommsRequest).status).toBe('pending');
    expect(after).toContain('"id":"live-q"');
    // Resolved history still compacts to the read window; kept live rows may
    // push the file a few hundred bytes past the cap, never the history.
    expect(Buffer.byteLength(after)).toBeLessThanOrEqual(8 * 1024 * 1024 + 4096);
  });

  it('expires a pending request older than the window instead of losing it to a rewrite', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    const ancientStale = { id: 'ancient-stale', kind: 'test', type: 'question', text: 'ancient ask', options: ['y'], status: 'pending', createdAt: iso(NOW - 999 * HOUR) };
    const junk = `{"id":"hist","kind":"test","type":"report","text":"${'h'.repeat(1024)}","options":[],"status":"answered","createdAt":"${iso(NOW - 999 * HOUR)}"}\n`.repeat(9000);
    const fresh = { id: 'live-q', kind: 'test', type: 'question', text: 'live', options: ['y', 'n'], status: 'pending', createdAt: iso(NOW - HOUR) };
    writeFileSync(join(dir, 'requests.jsonl'), `${JSON.stringify(ancientStale)}\n${junk}${JSON.stringify(fresh)}\n`, 'utf8');

    // Windowed reads cannot see the stale row; before the fix the next
    // mutation rewrote the file from the window and destroyed it unexpired.
    expect(expireStaleRequests(NOW, 48 * HOUR)).toEqual({ expiredSent: 0, expiredPending: 1 });
    expect(statusOf('live-q')).toBe('pending');
  });
});

describe('readCommsRequests', () => {
  it('reports missing when no store file exists', () => {
    expect(readCommsRequests()).toEqual({ status: 'missing', requests: [] });
  });

  it('parses the store as available', () => {
    seed([
      { id: 'q1', status: 'sent', sentAt: iso(NOW - HOUR) },
      { id: 'r1', status: 'pending', type: 'report', options: [] },
    ]);
    const read = readCommsRequests();
    expect(read.status).toBe('available');
    expect(read.requests.map((r) => r.id)).toEqual(['q1', 'r1']);
    // A complete read carries no windowed flag — absent means the returned
    // requests are the store's whole contents at read time.
    expect(read.windowed).toBeUndefined();
  });

  it('flags windowed when the file is larger than the bounded tail read', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live', options: ['y'], status: 'pending', createdAt: iso(NOW) };
    // Older history past the 8 MiB tail cap — whitespace padding plus a torn
    // boundary — then the live request at the tail.
    writeFileSync(join(dir, 'requests.jsonl'), `${' '.repeat(8 * 1024 * 1024)}\n${JSON.stringify(live)}\n`, 'utf8');
    const read = readCommsRequests();
    expect(read.status).toBe('available');
    expect(read.windowed).toBe(true);
    // The torn padding line is dropped; the retained tail still parses.
    expect(read.requests.map((r) => r.id)).toEqual(['live']);
  });

  it('counts damaged rows it skips — unparseable lines and non-object values', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live', options: ['y'], status: 'pending', createdAt: iso(NOW) };
    writeFileSync(join(dir, 'requests.jsonl'), [
      JSON.stringify(live),
      '{not json',
      'null',
      '42',
      '[1,2,3]',
      JSON.stringify({ ...live, id: 'live-2' }),
    ].join('\n') + '\n', 'utf8');
    const read = readCommsRequests();
    expect(read.status).toBe('available');
    // Only the two object records are admitted; the torn line, the scalar,
    // the null and the array each count as a damaged row skipped.
    expect(read.requests.map((r) => r.id)).toEqual(['live', 'live-2']);
    expect(read.skipped).toBe(4);
    expect(read.windowed).toBeUndefined();
  });

  it('omits skipped on a clean parse so a complete read stays flag-free', () => {
    seed([{ id: 'q', status: 'sent', sentAt: iso(NOW - HOUR) }]);
    const read = readCommsRequests();
    expect(read.status).toBe('available');
    expect(read.skipped).toBeUndefined();
  });

  it('reports unavailable when the store path is not a readable file', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, 'requests.jsonl'));
    expect(readCommsRequests()).toEqual({ status: 'unavailable', requests: [] });
  });
});

describe('readCommsQueue', () => {
  it('reports honest zeros on a verified-absent store', () => {
    expect(readCommsQueue()).toEqual({ status: 'missing', pending: 0, sent: 0, outstanding: null });
  });

  it('counts pending and sent rows and picks the outstanding request on an available store', () => {
    seed([
      { id: 'q1', status: 'sent', sentAt: iso(NOW - 2 * HOUR), createdAt: iso(NOW - 3 * HOUR) },
      { id: 'q2', status: 'sent', type: 'approval', sentAt: iso(NOW - HOUR), createdAt: iso(NOW - HOUR) },
      { id: 'p1', status: 'pending', type: 'report', options: [], createdAt: iso(NOW - HOUR) },
      { id: 'p2', status: 'pending', createdAt: iso(NOW - HOUR) },
      { id: 'a1', status: 'answered', createdAt: iso(NOW - HOUR) },
    ]);
    const queue = readCommsQueue();
    expect(queue.status).toBe('available');
    expect(queue.pending).toBe(2);
    expect(queue.sent).toBe(2);
    // The most recently sent question/approval wins — the same pick outstanding() makes.
    expect(queue.outstanding?.id).toBe('q2');
    expect(outstanding()?.id).toBe('q2');
  });

  it('reports null counts — never a fabricated zero — when the store is unreadable', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(dir, 'requests.jsonl'));
    // listRequests' silent degrade would report an empty queue here; the
    // honest read keeps every count unknown.
    expect(listRequests()).toEqual([]);
    expect(readCommsQueue()).toEqual({ status: 'unavailable', pending: null, sent: null, outstanding: null });
  });

  it('propagates windowed so counts read as a floor over the newest tail', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    const live = { id: 'live', kind: 'test', type: 'question', text: 'live', options: ['y'], status: 'pending', createdAt: iso(NOW) };
    writeFileSync(join(dir, 'requests.jsonl'), `${' '.repeat(8 * 1024 * 1024)}\n${JSON.stringify(live)}\n`, 'utf8');
    const queue = readCommsQueue();
    expect(queue.status).toBe('available');
    expect(queue.windowed).toBe(true);
    expect(queue.pending).toBe(1);
    expect(queue.sent).toBe(0);
    // A complete read carries no flag — absent means the counts cover the
    // store's whole contents.
    seed([{ id: 'q', status: 'sent', sentAt: iso(NOW - HOUR) }]);
    expect(readCommsQueue().windowed).toBeUndefined();
  });

  it('propagates skipped so queue counts read as a floor over damaged rows', () => {
    const dir = join(tmpHome, '.ashlr', 'comms');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'requests.jsonl'), [
      JSON.stringify({ id: 'q', kind: 'test', type: 'question', text: 'q', options: ['y'], status: 'sent', sentAt: iso(NOW - HOUR), createdAt: iso(NOW - HOUR) }),
      'not json at all',
      'null',
    ].join('\n') + '\n', 'utf8');
    const queue = readCommsQueue();
    expect(queue.status).toBe('available');
    expect(queue.sent).toBe(1);
    expect(queue.skipped).toBe(2);
    expect(queue.windowed).toBeUndefined();
  });
});

describe('commsRequestTtlMs', () => {
  it('defaults to 48h and honours a positive cfg.comms.requestTtlHours', () => {
    expect(DEFAULT_REQUEST_TTL_HOURS).toBe(48);
    expect(commsRequestTtlMs(makeCfg({}))).toBe(48 * HOUR);
    expect(commsRequestTtlMs(makeCfg({ comms: { requestTtlHours: 6 } }))).toBe(6 * HOUR);
    expect(commsRequestTtlMs(makeCfg({ comms: { requestTtlHours: -1 } }))).toBe(48 * HOUR);
  });
});

describe('runCommsCycle with a stale outstanding question', () => {
  it('expires the dead question and stale backlog, then sends the fresh request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    seed([
      { id: 'dead-q', status: 'sent', createdAt: iso(NOW - 2000 * HOUR), sentAt: iso(NOW - 2000 * HOUR) },
      { id: 'stale-digest', status: 'pending', type: 'report', options: [], createdAt: iso(NOW - 1000 * HOUR) },
      { id: 'fresh-digest', status: 'pending', type: 'report', options: [], text: 'fresh digest', createdAt: iso(NOW - HOUR) },
    ]);
    const cfg = makeCfg({ comms: { enabled: true, imessageHandle: '+15555550100', service: 'iMessage' } });

    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      const result = await runCommsCycle(cfg);
      expect(result.sent).toBe(1);
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
    }

    expect(sendCalls).toEqual(['fresh digest']);
    expect(statusOf('dead-q')).toBe('expired');
    expect(statusOf('stale-digest')).toBe('expired');
    expect(statusOf('fresh-digest')).toBe('answered');
  });
});
