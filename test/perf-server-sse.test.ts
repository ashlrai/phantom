/**
 * 3.10 server performance (unit A3) — /api/events push path.
 *
 *  - `verse-sessions` is pushed OUTSIDE the in-flight guard: a slow (or hung)
 *    dashboard projection can no longer hold the Verse sidebar back (12–14 s
 *    gaps were measured).
 *  - notifyVerseSessionsChanged() pushes immediately (coalesced per turn), and
 *    handleApi fires it after every mutating /api/verse request.
 *  - `?topics=` narrows a stream to the groups a client uses; a Verse-only
 *    stream triggers no runs/swarms/inbox/snapshot/daemon reads at all.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReadProjectionReader } from '../src/core/web/read-projections.js';

const verse = vi.hoisted(() => ({ digest: 'a:idle:1', sessions: [{ id: 'a' }] as unknown[], posts: 0, readings: null as string | null }));

vi.mock('../src/core/verse/verse-api.js', () => ({
  isVerseApiPath: (path: string) => path.startsWith('/api/verse/'),
  handleVerseApi: vi.fn(async (_ctx: unknown, _req: unknown, res: ServerResponse) => {
    verse.posts += 1;
    verse.digest = `changed-${verse.posts}`;
    verse.sessions = [{ id: `s${verse.posts}` }];
    res.writeHead(200);
    res.end('{}');
    return true;
  }),
  verseSessionsDigest: () => verse.digest,
  verseAccountReadingsDigest: () => verse.readings,
  verseSessionsSnapshot: () => verse.sessions,
  resetVerseEngine: vi.fn(),
  peekVerseEngine: () => null,
  expandHomePrefix: (p: string) => p,
}));

const fleetBoard = vi.hoisted(() => ({ digest: null as string | null }));
vi.mock('../src/core/fleet/leader-journal.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/core/fleet/leader-journal.js')>();
  return { ...mod, fleetBoardDigest: async () => fleetBoard.digest };
});

const reads = vi.hoisted(() => ({ runs: 0, swarms: 0, proposals: 0 }));
vi.mock('../src/core/run/orchestrator.js', () => ({
  listRuns: vi.fn(() => { reads.runs += 1; return []; }),
  loadRun: vi.fn(() => null),
  runGoal: vi.fn(),
}));
vi.mock('../src/core/swarm/store.js', () => ({
  listSwarms: vi.fn(() => { reads.swarms += 1; return []; }),
  loadSwarm: vi.fn(() => null),
}));

const api = await import('../src/core/web/api.js');

function makeReq(url: string, method = 'GET'): IncomingMessage {
  return {
    url,
    method,
    headers: { host: '127.0.0.1', 'content-type': 'application/json' },
    on() { return this; },
    once() { return this; },
  } as unknown as IncomingMessage;
}

function makeSseRes() {
  const chunks: string[] = [];
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead() { (this as { headersSent: boolean }).headersSent = true; return this; },
    setHeader() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end(chunk?: string) { if (chunk) chunks.push(chunk); (this as { writableEnded: boolean }).writableEnded = true; },
    on() { return this; },
    once() { return this; },
  };
  return {
    res: res as unknown as ServerResponse,
    chunks,
    events: (): string[] => chunks.join('').split('\n').filter((l) => l.startsWith('event: ')).map((l) => l.slice(7)),
  };
}

const session = { id: 'a3-sse', expiresAt: Date.now() + 3_600_000 };
const cfg = { version: 1, roots: [], telemetry: {}, tools: {}, models: { providerChain: [] } } as never;

/** A read-projection worker that never answers — the worst-case slow snapshot. */
const hungProjections: ReadProjectionReader = {
  read: () => new Promise(() => {}),
  invalidate: async () => {},
  close: async () => {},
} as unknown as ReadProjectionReader;

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));

beforeEach(() => {
  verse.digest = 'a:idle:1';
  verse.sessions = [{ id: 'a' }];
  verse.posts = 0;
  verse.readings = null;
  fleetBoard.digest = null;
  reads.runs = 0;
  reads.swarms = 0;
  reads.proposals = 0;
});

afterEach(() => {
  api.drainSseConnections();
});

describe('parseSseTopics', () => {
  it('defaults to every topic and ignores unknown names', () => {
    expect([...api.parseSseTopics(undefined)].sort()).toEqual([...api.SSE_TOPICS].sort());
    expect([...api.parseSseTopics('verse-sessions')]).toEqual(['verse-sessions']);
    expect([...api.parseSseTopics(' runs , bogus,swarms')].sort()).toEqual(['runs', 'swarms']);
    expect(api.parseSseTopics('bogus').size).toBe(api.SSE_TOPICS.length);
    expect(api.parseSseTopics('x'.repeat(300)).size).toBe(api.SSE_TOPICS.length);
  });
});

describe('verse-sessions push', () => {
  it('is sent immediately even while every other projection hangs', async () => {
    const { res, events } = makeSseRes();
    await api.handleApi(makeReq('/api/events'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session, readProjections: hungProjections,
    });
    expect(events()).toEqual(['verse-sessions']);
    verse.digest = 'a:running:1';
    const started = performance.now();
    api.notifyVerseSessionsChanged();
    await turn();
    expect(events()).toEqual(['verse-sessions', 'verse-sessions']);
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('pushes only when the digest changed, and coalesces bursts', async () => {
    const { res, events } = makeSseRes();
    await api.handleApi(makeReq('/api/events'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session, readProjections: hungProjections,
    });
    api.notifyVerseSessionsChanged();
    await turn();
    expect(events()).toHaveLength(1);
    verse.digest = 'b';
    api.notifyVerseSessionsChanged();
    api.notifyVerseSessionsChanged();
    api.notifyVerseSessionsChanged();
    await turn();
    expect(events()).toHaveLength(2);
  });

  it('a mutating /api/verse request pushes the sidebar without waiting for a poll', async () => {
    const { res, events } = makeSseRes();
    await api.handleApi(makeReq('/api/events?topics=verse-sessions'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session,
    });
    expect(events()).toEqual(['verse-sessions']);
    const post = makeSseRes();
    await api.handleApi(makeReq('/api/verse/sessions', 'POST'), post.res, cfg, {
      token: 't', allowDispatch: true, readSession: session,
    });
    await turn();
    expect(events()).toEqual(['verse-sessions', 'verse-sessions']);
    expect(verse.posts).toBe(1);
  });
});

describe('topics', () => {
  it('a Verse-only stream reads no runs, swarms, inbox, snapshot, or daemon state', async () => {
    const reader = { read: vi.fn(() => new Promise(() => {})), invalidate: async () => {}, close: async () => {} };
    const { res, events } = makeSseRes();
    await api.handleApi(makeReq('/api/events?topics=verse-sessions'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session,
      readProjections: reader as unknown as ReadProjectionReader,
    });
    await turn();
    expect(events()).toEqual(['verse-sessions']);
    expect(reader.read).not.toHaveBeenCalled();
    expect(reads.runs + reads.swarms).toBe(0);
  });

  it('a stream without topics still asks for the full set', async () => {
    const reader = { read: vi.fn(() => new Promise(() => {})), invalidate: async () => {}, close: async () => {} };
    const { res } = makeSseRes();
    await api.handleApi(makeReq('/api/events'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session,
      readProjections: reader as unknown as ReadProjectionReader,
    });
    await turn();
    expect(reader.read).toHaveBeenCalled();
  });
});


describe('account reading invalidations', () => {
  it('publishes only memory changes outside a hung dashboard, without sending private state', async () => {
    vi.useFakeTimers();
    try {
      const { res, events, chunks } = makeSseRes();
      await api.handleApi(makeReq('/api/events?topics=verse-account-readings'), res, cfg, {
        token: 't', allowDispatch: false, readSession: session, readProjections: hungProjections,
      });
      expect(events()).toEqual([]);
      verse.readings = 'first-account-private-digest';
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toEqual(['verse-account-readings']);
      await vi.advanceTimersByTimeAsync(3000);
      expect(events()).toHaveLength(1);
      verse.readings = 'second-account-private-digest';
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toHaveLength(2);
      verse.readings = null;
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toHaveLength(2);
      expect(reads.runs + reads.swarms).toBe(0);
      expect(chunks.join('')).not.toContain('private-digest');
      expect(chunks.join('').split('data: ').slice(1).map(row => JSON.parse(row.split('\n')[0]!))).toEqual([{ changed: true }, { changed: true }]);
    } finally { api.drainSseConnections(); vi.useRealTimers(); }
  });
});

describe('fleet-board push', () => {
  it('publishes an invalidation only when the board digest moves, carrying no board content', async () => {
    vi.useFakeTimers();
    try {
      const { res, events, chunks } = makeSseRes();
      await api.handleApi(makeReq('/api/events?topics=fleet-board'), res, cfg, {
        token: 't', allowDispatch: false, readSession: session, readProjections: hungProjections,
      });
      expect(events()).toEqual([]);
      // The first sample is the silent baseline: the pane's mount fetch already
      // holds the current board, so it must not force a duplicate read.
      fleetBoard.digest = '12:1700000000000';
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toEqual([]);
      // A rewritten board is a change: one invalidation, then quiet again.
      fleetBoard.digest = '34:1700000001000';
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toEqual(['fleet-board']);
      await vi.advanceTimersByTimeAsync(4500);
      expect(events()).toHaveLength(1);
      // The board disappearing is a change too — the pane must learn 'missing'.
      fleetBoard.digest = null;
      await vi.advanceTimersByTimeAsync(1500);
      expect(events()).toEqual(['fleet-board', 'fleet-board']);
      // Payloads are invalidation-only: {changed:true}, never board fields.
      const payloads = chunks.join('').split('data: ').slice(1).map(row => JSON.parse(row.split('\n')[0]!));
      expect(payloads).toEqual([{ changed: true }, { changed: true }]);
      expect(reads.runs + reads.swarms).toBe(0);
    } finally { api.drainSseConnections(); vi.useRealTimers(); }
  });

  it('a fleet-board-only stream reads no runs, swarms, inbox, snapshot, or daemon state', async () => {
    const reader = { read: vi.fn(() => new Promise(() => {})), invalidate: async () => {}, close: async () => {} };
    const { res, events } = makeSseRes();
    await api.handleApi(makeReq('/api/events?topics=fleet-board'), res, cfg, {
      token: 't', allowDispatch: false, readSession: session,
      readProjections: reader as unknown as ReadProjectionReader,
    });
    await turn();
    expect(events()).toEqual([]);
    expect(reader.read).not.toHaveBeenCalled();
    expect(reads.runs + reads.swarms).toBe(0);
  });
});

describe('shared /api/events poll (sse-poll-hub)', () => {
  function countingReader() {
    const counts: Record<string, number> = {};
    let daemonTick = 0;
    const reader = {
      read: vi.fn(async (kind: string) => {
        counts[kind] = (counts[kind] ?? 0) + 1;
        switch (kind) {
          case 'runs': case 'swarms': case 'proposals': return [];
          case 'snapshot': return { generatedAt: '2026-12-16T00:00:00.000Z', inbox: { pending: 0 } };
          case 'daemon-observation': return { running: true, lastTickAt: `tick-${daemonTick}`, ticks: [], observedAt: new Date().toISOString() };
          default: return null;
        }
      }),
      invalidate: async () => {},
      close: async () => {},
    };
    return { reader: reader as unknown as ReadProjectionReader, counts, bumpDaemon: () => { daemonTick++; } };
  }

  async function openClients(n: number, reader: ReadProjectionReader) {
    const clients = Array.from({ length: n }, () => makeSseRes());
    for (const c of clients) {
      await api.handleApi(makeReq('/api/events'), c.res, cfg, {
        token: 't', allowDispatch: false, readSession: session, readProjections: reader,
      });
    }
    return clients;
  }

  it('five clients cost the same upstream reads as one, and an idle server stops reading', async () => {
    vi.useFakeTimers();
    try {
      const one = countingReader();
      await openClients(1, one.reader);
      await vi.advanceTimersByTimeAsync(60_000);
      api.drainSseConnections();
      const oneClientReads = one.counts['daemon-observation']!;

      const five = countingReader();
      const clients = await openClients(5, five.reader);
      await vi.advanceTimersByTimeAsync(60_000);
      // At most one extra poll: clients that join mid-poll coalesce into one rerun.
      expect(five.counts['daemon-observation']).toBeLessThanOrEqual(oneClientReads + 1);
      // Nothing changed for a minute: the poll backed off far below 1.5 s ticks (40).
      expect(five.counts['daemon-observation']).toBeLessThan(12);
      for (const c of clients) expect(c.events().filter((e) => e === 'snapshot')).not.toHaveLength(0);

      api.drainSseConnections();
      const atDrain = { ...five.counts };
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(five.counts).toEqual(atDrain);
    } finally { api.drainSseConnections(); vi.useRealTimers(); }
  });

  it('sends a changed frame to every client and does not repeat unchanged ones every tick', async () => {
    vi.useFakeTimers();
    try {
      const r = countingReader();
      const clients = await openClients(3, r.reader);
      await vi.advanceTimersByTimeAsync(0);
      const daemonFrames = () => clients.map((c) => c.events().filter((e) => e === 'daemon').length);
      expect(daemonFrames()).toEqual([1, 1, 1]);
      // observedAt moves on every read; that alone is not a change.
      await vi.advanceTimersByTimeAsync(9_000);
      expect(daemonFrames()).toEqual([1, 1, 1]);
      // A real daemon tick reaches every client within one backed-off poll.
      r.bumpDaemon();
      await vi.advanceTimersByTimeAsync(12_000);
      expect(daemonFrames()).toEqual([2, 2, 2]);
    } finally { api.drainSseConnections(); vi.useRealTimers(); }
  });

  it('an authenticated mutation drops the idle backoff for open streams', async () => {
    vi.useFakeTimers();
    try {
      const r = countingReader();
      await openClients(2, r.reader);
      await vi.advanceTimersByTimeAsync(60_000); // backed off to the 12 s ceiling
      const before = r.counts['daemon-observation']!;
      api.invalidateWebReadCaches(cfg);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(r.counts['daemon-observation']).toBe(before + 1);
    } finally { api.drainSseConnections(); vi.useRealTimers(); }
  });
});
