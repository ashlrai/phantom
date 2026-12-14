import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { announceWork } from '../src/core/agents/bus-unified.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { readBusWorkMine } from '../src/core/agents/bus-work-mine.js';
import { readBusWorkMineAgentSessions } from '../src/core/agents/bus-work-mine-agent-sessions.js';
import { readBusWorkMineWithSeats } from '../src/core/agents/bus-work-mine-seats.js';
import type { BusWorkMineOptions } from '../src/core/agents/bus-work-mine.js';
import type { SessionEvent } from '../src/core/agents/session.js';
import type { QueueStatus } from '../src/core/queue/schema.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const T0 = 1_700_000_000_000;

function setup(at = T0): BusWorkMineOptions & { clock: { now: number }; root: string; runsRoot: string } {
  const base = scratch('bus-work-mine-agent-sessions-');
  const clock = { now: at };
  return {
    root: join(base, 'fleet'), runsRoot: join(base, 'runs'),
    agentSessions: { dir: join(base, 'agent-sessions') },
    now: () => clock.now, clock,
  };
}

/** One `agent-session.v1` log's events; `queueDir` defaults to a scratch
 * path whose missing queue.v1.json folds as an empty queue — the last
 * observed turn status stands and no `queueError` is reported. */
function sessionEvents(id: string, opts: {
  agentId?: string; agentVersion?: number; environmentId?: string;
  jobId?: string; queueStatus?: QueueStatus; at?: string; queueDir?: string;
  terminated?: boolean;
} = {}): SessionEvent[] {
  const at = opts.at ?? '2026-11-07T10:00:00.000Z';
  const events: SessionEvent[] = [
    { seq: 1, ts: at, type: 'session.created',
      agent: { id: opts.agentId ?? 'helper', version: opts.agentVersion ?? 2 },
      environmentId: opts.environmentId ?? 'local',
      queueDir: opts.queueDir ?? join(scratch('bus-work-mine-agent-sessions-q-'), `q-${id}`) },
    { seq: 2, ts: at, type: 'turn.queued', turn: 1, jobId: opts.jobId ?? 'J1',
      source: 'create', queueStatus: opts.queueStatus ?? 'BLOCKED' },
  ];
  if (opts.terminated === true) {
    events.push({ seq: 3, ts: at, type: 'session.terminated', reason: 'done' });
  }
  return events;
}

function writeSession(sessionsDir: string, id: string, events: SessionEvent[]): void {
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(sessionsDir, `${id}.jsonl`), `${events.map(event => JSON.stringify(event)).join('\n')}\n`);
}

describe('readBusWorkMineAgentSessions', () => {
  it('reports a verified-absent store as missing, never an empty pass-off', async () => {
    const options = setup();
    const result = await readBusWorkMineAgentSessions(options);
    expect(result).toEqual({ status: 'ok', source: 'missing', matched: 0, sessions: [], truncated: false, degraded: 0 });
  });

  it('lists only rescheduling sessions with their own fields', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { agentId: 'helper', agentVersion: 2, jobId: 'J1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));
    writeSession(dir, 'sesn_2222222222222222', sessionEvents('sesn_2222222222222222',
      { agentId: 'runner', queueStatus: 'READY', at: '2026-11-07T11:00:00.000Z' }));
    writeSession(dir, 'sesn_3333333333333333', sessionEvents('sesn_3333333333333333',
      { agentId: 'idlebot', queueStatus: 'DONE', at: '2026-11-07T12:00:00.000Z' }));
    writeSession(dir, 'sesn_4444444444444444', sessionEvents('sesn_4444444444444444',
      { agentId: 'gone', queueStatus: 'DONE', terminated: true, at: '2026-11-07T13:00:00.000Z' }));

    const result = await readBusWorkMineAgentSessions(options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.source).toBe('available');
    expect(result.matched).toBe(1);
    expect(result.degraded).toBe(0);
    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toEqual({
      id: 'sesn_1111111111111111', agentId: 'helper', agentVersion: 2,
      environmentId: 'local', turn: 1, jobId: 'J1', queueStatus: 'BLOCKED',
      at: '2026-11-07T10:00:00.000Z', queueError: false, act: 'session-resume',
    });
  });

  it('orders newest update first and bounds the shown rows', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    for (let i = 0; i < 25; i += 1) {
      const id = `sesn_${String(i).padStart(16, '0')}`;
      writeSession(dir, id, sessionEvents(id, { jobId: `J${i}`, at: `2026-11-07T10:${String(i).padStart(2, '0')}:00.000Z` }));
    }
    const result = await readBusWorkMineAgentSessions(options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.matched).toBe(25);
    expect(result.sessions).toHaveLength(20);
    expect(result.truncated).toBe(true);
    // Newest updatedAt first.
    expect(result.sessions[0]!.at).toBe('2026-11-07T10:24:00.000Z');
    expect(result.sessions[0]!.jobId).toBe('J24');
  });

  it('applies job, id, contains and the since/before window', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { agentId: 'helper', jobId: 'J1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));
    writeSession(dir, 'sesn_2222222222222222', sessionEvents('sesn_2222222222222222',
      { agentId: 'other', environmentId: 'staging', jobId: 'J2', queueStatus: 'BLOCKED', at: '2026-11-08T10:00:00.000Z' }));

    const byJob = await readBusWorkMineAgentSessions({ ...options, job: 'J1' });
    expect(byJob.status).toBe('ok');
    if (byJob.status === 'ok') {
      expect(byJob.matched).toBe(1);
      expect(byJob.sessions[0]!.id).toBe('sesn_1111111111111111');
    }
    const byId = await readBusWorkMineAgentSessions({ ...options, id: 'sesn_2222222222222222' });
    expect(byId.status).toBe('ok');
    if (byId.status === 'ok') expect(byId.sessions.map(s => s.id)).toEqual(['sesn_2222222222222222']);
    const byContains = await readBusWorkMineAgentSessions({ ...options, contains: 'staging' });
    expect(byContains.status).toBe('ok');
    if (byContains.status === 'ok') expect(byContains.sessions.map(s => s.id)).toEqual(['sesn_2222222222222222']);
    // [since, before) on updatedAt: only the Nov-8 session survives a Nov-7 lower bound.
    const since = Date.parse('2026-11-07T12:00:00.000Z');
    const bounded = await readBusWorkMineAgentSessions({ ...options, since });
    expect(bounded.status).toBe('ok');
    if (bounded.status === 'ok') expect(bounded.sessions.map(s => s.id)).toEqual(['sesn_2222222222222222']);
    const before = Date.parse('2026-11-07T12:00:00.000Z');
    const upper = await readBusWorkMineAgentSessions({ ...options, before });
    expect(upper.status).toBe('ok');
    if (upper.status === 'ok') expect(upper.sessions.map(s => s.id)).toEqual(['sesn_1111111111111111']);
  });

  it('counts degraded evidence — torn logs and unreadable queues — as a floor', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { jobId: 'J1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));
    // A log with no session.created event fails to fold — could hide a session.
    writeFileSync(join(dir, 'sesn_9999999999999999.jsonl'), '{"type":"bogus"}\n');
    // A session whose queue.v1.json is corrupt keeps last-observed status and reports queueError.
    const badQueue = join(scratch('bus-work-mine-agent-sessions-badq-'), 'queue');
    mkdirSync(badQueue, { recursive: true });
    writeFileSync(join(badQueue, 'queue.v1.json'), 'not json');
    writeSession(dir, 'sesn_2222222222222222', sessionEvents('sesn_2222222222222222',
      { agentId: 'qerr', jobId: 'J2', queueStatus: 'BLOCKED', at: '2026-11-07T11:00:00.000Z', queueDir: badQueue }));

    const result = await readBusWorkMineAgentSessions(options);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    // Both rescheduling rows still list (last-observed state is honest);
    // degraded counts the torn log plus the queue-error session.
    expect(result.matched).toBe(2);
    expect(result.degraded).toBe(2);
    const qerr = result.sessions.find(s => s.id === 'sesn_2222222222222222')!;
    expect(qerr.queueError).toBe(true);
  });

  it('reports unavailable on an untrustworthy store, never an empty list', async () => {
    const options = setup();
    const base = scratch('bus-work-mine-agent-sessions-bad-');
    // A regular file where the sessions dir should be is untrustworthy.
    const filePath = join(base, 'agent-sessions');
    writeFileSync(filePath, 'not a dir');
    const result = await readBusWorkMineAgentSessions({ ...options, agentSessions: { dir: filePath } });
    expect(result).toEqual({ status: 'unavailable', reason: 'agent-sessions-unreadable' });
  });

  it('keeps only sessions whose last-turn job a feed job the key provably blocks', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { jobId: 'RQ-KEY-1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));
    writeSession(dir, 'sesn_2222222222222222', sessionEvents('sesn_2222222222222222',
      { jobId: 'RQ-OTHER-1', queueStatus: 'BLOCKED', at: '2026-11-07T11:00:00.000Z' }));
    // Announce a feed job whose id is the first session's job and whose
    // claimKeys overlap the query key; the second session's job is
    // unannounced, so it cites no provable scope.
    expect(registerAgentIdentity({ handle: 'atlas',
      runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options).status).toBe('created');
    const announced = await announceWork({ from: 'atlas', jobId: 'RQ-KEY-1', title: 'Keyed job', repo: 'a/b',
      claimKeys: ['queue:RQ-KEY-1'], id: 'post-RQ-KEY-1' }, options);
    expect(announced.status).toBe('posted');

    const keyed = await readBusWorkMineAgentSessions({ ...options, key: 'queue:RQ-KEY-1' });
    expect(keyed.status).toBe('ok');
    if (keyed.status === 'ok') {
      expect(keyed.matched).toBe(1);
      expect(keyed.sessions.map(s => s.id)).toEqual(['sesn_1111111111111111']);
    }
    // A key nothing declares is an honest empty match.
    const none = await readBusWorkMineAgentSessions({ ...options, key: 'queue:RQ-NOPE' });
    expect(none.status).toBe('ok');
    if (none.status === 'ok') expect(none.matched).toBe(0);
  });

  it('keeps only sessions whose last-turn job a feed job in the repo provably is', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { jobId: 'RQ-REPO-1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));
    writeSession(dir, 'sesn_2222222222222222', sessionEvents('sesn_2222222222222222',
      { jobId: 'RQ-REPO-2', queueStatus: 'BLOCKED', at: '2026-11-07T11:00:00.000Z' }));
    // Announce one feed job per session job at a different repo — the
    // repo leg keeps only the session whose job the feed places in the
    // queried owner/name.
    expect(registerAgentIdentity({ handle: 'atlas',
      runtime: { cli: 'claude', provider: 'claude', model: 'opus' } }, options).status).toBe('created');
    expect((await announceWork({ from: 'atlas', jobId: 'RQ-REPO-1', title: 'Repo one job', repo: 'a/b',
      claimKeys: ['queue:RQ-REPO-1'], id: 'post-RQ-REPO-1' }, options)).status).toBe('posted');
    expect((await announceWork({ from: 'atlas', jobId: 'RQ-REPO-2', title: 'Repo two job', repo: 'c/d',
      claimKeys: ['queue:RQ-REPO-2'], id: 'post-RQ-REPO-2' }, options)).status).toBe('posted');

    const repod = await readBusWorkMineAgentSessions({ ...options, repo: 'a/b' });
    expect(repod.status).toBe('ok');
    if (repod.status === 'ok') {
      expect(repod.matched).toBe(1);
      expect(repod.sessions.map(s => s.id)).toEqual(['sesn_1111111111111111']);
    }
    // The other repo keeps the other session — the join is on the feed
    // job's announced repo, never the session's own fields.
    const other = await readBusWorkMineAgentSessions({ ...options, repo: 'c/d' });
    expect(other.status).toBe('ok');
    if (other.status === 'ok') {
      expect(other.matched).toBe(1);
      expect(other.sessions.map(s => s.id)).toEqual(['sesn_2222222222222222']);
    }
    // A repo nothing declares is an honest empty match.
    const none = await readBusWorkMineAgentSessions({ ...options, repo: 'z/z' });
    expect(none.status).toBe('ok');
    if (none.status === 'ok') expect(none.matched).toBe(0);
  });
});

describe('readBusWorkMineWithSeats agentSessions', () => {
  it('carries the section on the async digest — including --no-seats — and leaves it off the sync read', async () => {
    const options = setup();
    const dir = options.agentSessions!.dir!;
    writeSession(dir, 'sesn_1111111111111111', sessionEvents('sesn_1111111111111111',
      { jobId: 'J1', queueStatus: 'BLOCKED', at: '2026-11-07T10:00:00.000Z' }));

    // The synchronous read never reads agent sessions.
    const sync = readBusWorkMine('atlas', options);
    expect(sync.status).toBe('ok');
    if (sync.status === 'ok') expect(sync.agentSessions).toBeUndefined();

    const full = await readBusWorkMineWithSeats('atlas', options);
    expect(full.status).toBe('ok');
    if (full.status !== 'ok') return;
    expect(full.agentSessions).toBeDefined();
    expect(full.agentSessions!.status).toBe('ok');
    if (full.agentSessions!.status === 'ok') {
      expect(full.agentSessions!.matched).toBe(1);
      expect(full.agentSessions!.sessions[0]!.id).toBe('sesn_1111111111111111');
    }

    // --no-seats skips only the seat plan's quota reads; the fleet-wide
    // session census still runs.
    const noSeats = await readBusWorkMineWithSeats('atlas', { ...options, includeSeats: false });
    expect(noSeats.status).toBe('ok');
    if (noSeats.status !== 'ok') return;
    expect(noSeats.seats).toBeUndefined();
    expect(noSeats.agentSessions).toBeDefined();
    if (noSeats.agentSessions!.status === 'ok') expect(noSeats.agentSessions!.matched).toBe(1);
  });
});
