import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readUnifiedBusStatus, type UnifiedBusStatus, type UnifiedBusStatusOptions } from '../src/core/agents/bus-status.js';
import { readUnifiedBusStatusWithChannelHealth } from '../src/core/agents/bus-status-channels.js';
import { readAgentBusStatus } from '../src/core/agents/bus-status-mcp.js';
import type { AgentSession, SessionInspection } from '../src/core/agents/session.js';
import type { ChannelHealth, ChannelHealthDeps, ChannelHealthReport, ChannelState } from '../src/core/fleet/channel-health.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(at = 1_000): UnifiedBusStatusOptions & { clock: { now: number }; now: () => number } {
  const base = mkdtempSync(join(tmpdir(), 'agent-bus-status-channels-'));
  dirs.push(base);
  const clock = { now: at };
  return { root: join(base, 'fleet'), runsRoot: join(base, 'runs'), now: () => clock.now, clock };
}

function channelRow(channel: 'slack' | 'imessage', state: ChannelState): ChannelHealth {
  return { channel, configured: true, processAlive: true, runtimeHost: 'test-host',
    lastInboundAt: null, lastReplyAt: null, unansweredCount: 0,
    proof: { requestCoverage: 'idle', futureDatedCount: 0 },
    state, missing: [], asOf: '2026-01-01T00:00:00.000Z' };
}

function report(channels: ChannelHealth[]): ChannelHealthReport {
  return { schemaVersion: 1, asOf: '2026-01-01T00:00:00.000Z', channels };
}

function session(id: string, status: AgentSession['status'], queueError?: string): AgentSession {
  return { schema: 'agent-session.v1', id, status,
    agent: { id: 'agt_test', version: 1 }, environmentId: 'env_test',
    queueDir: '/q', createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', turns: [], skippedLines: 0,
    ...(queueError === undefined ? {} : { queueError }) };
}

function inspection(state: SessionInspection['state'], sessions: AgentSession[] = [],
  errors: SessionInspection['errors'] = []): SessionInspection {
  return { state, sessions, errors };
}

describe('readUnifiedBusStatusWithChannelHealth', () => {
  it('leaves channelHealth absent on the synchronous read it composes', () => {
    const status = readUnifiedBusStatus(setup());
    expect(status.channelHealth).toBeUndefined();
    expect('channelHealth' in status).toBe(false);
  });

  it('attaches the shared health verdicts verbatim beside every sync section', async () => {
    const options = setup();
    const channels = [channelRow('slack', 'LIVE'), channelRow('imessage', 'DEGRADED')];
    const status = await readUnifiedBusStatusWithChannelHealth(options,
      { channelHealth: async () => report(channels) });
    expect(status.channelHealth).toEqual({ source: 'available', channels });
    // The sync probe's own sections ride through untouched.
    expect(status.store.source).toBe('missing');
    expect(status.sendGate.state).toBe('open');
    expect(status.channels.adapters?.map(a => a.id)).toContain('slack');
  });

  it('forwards the probe runs root and clock to the health read', async () => {
    const options = setup();
    let seen: ChannelHealthDeps | undefined;
    await readUnifiedBusStatusWithChannelHealth(options, { channelHealth: async deps => {
      seen = deps;
      return report([]);
    } });
    expect(seen?.runsDir).toBe(options.runsRoot);
    expect(seen?.now?.()).toEqual(new Date(options.now!()));
  });

  it('omits runsDir when the probe has no override so the health read resolves its own default', async () => {
    const options = setup();
    const { runsRoot: _runsRoot, ...rest } = options;
    let seen: ChannelHealthDeps | undefined;
    await readUnifiedBusStatusWithChannelHealth(rest, { channelHealth: async deps => {
      seen = deps;
      return report([]);
    } });
    expect(seen).not.toHaveProperty('runsDir');
    expect(seen?.now?.()).toEqual(new Date(options.now!()));
  });

  it('reports unavailable with null channels when the health read throws — never an invented report', async () => {
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { channelHealth: async () => { throw new Error('health-read-failed'); } });
    expect(status.channelHealth).toEqual({ source: 'unavailable', channels: null });
    // One section's failure cannot hide the other sections' verdicts.
    expect(status.store.source).toBe('missing');
    expect(status.sendGate.state).toBe('open');
  });

  it('reports unavailable when the projection returns a non-list channels field', async () => {
    const malformed = { schemaVersion: 1, asOf: 'x', channels: 'nope' } as unknown as ChannelHealthReport;
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { channelHealth: async () => malformed });
    expect(status.channelHealth).toEqual({ source: 'unavailable', channels: null });
  });
});

describe('readUnifiedBusStatusWithChannelHealth agentSessions section', () => {
  it('leaves agentSessions absent on the synchronous read it composes', () => {
    const status = readUnifiedBusStatus(setup());
    expect(status.agentSessions).toBeUndefined();
    expect('agentSessions' in status).toBe(false);
  });

  it('reports a verified-missing session store with real zeros', async () => {
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { agentSessions: async () => inspection('missing') });
    expect(status.agentSessions).toEqual({
      source: 'missing', sessions: 0, rescheduling: 0, degraded: 0 });
  });

  it('counts retained sessions, the rescheduling subset and degraded evidence', async () => {
    const sessions = [
      session('sesn_0000000000000001', 'idle'),
      session('sesn_0000000000000002', 'rescheduling'),
      session('sesn_0000000000000003', 'rescheduling', 'queue read failed'),
      session('sesn_0000000000000004', 'terminated'),
    ];
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { agentSessions: async () => inspection('available', sessions,
        [{ id: 'sesn_0000000000000005', error: 'log parse failed' }]) });
    expect(status.agentSessions).toEqual({
      source: 'available', sessions: 4, rescheduling: 2, degraded: 2 });
  });

  it('forwards the probe agentSessions.dir override to the census', async () => {
    const options = setup();
    const dir = join(options.root!, '..', 'sessions');
    let seen: string | undefined;
    await readUnifiedBusStatusWithChannelHealth(
      { ...options, agentSessions: { dir } },
      { agentSessions: async deps => {
        seen = deps?.dir;
        return inspection('missing');
      } });
    expect(seen).toBe(dir);
  });

  it('reports unavailable with null counts when the census throws — never an invented report', async () => {
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { agentSessions: async () => { throw new Error('census-failed'); } });
    expect(status.agentSessions).toEqual({
      source: 'unavailable', sessions: null, rescheduling: null, degraded: null });
    // One section's failure cannot hide the other's verdicts.
    expect(status.channelHealth).toBeDefined();
    expect(status.store.source).toBe('missing');
  });

  it('reports unavailable when the census returns a non-list sessions field', async () => {
    const malformed = { state: 'available', sessions: 'nope', errors: [] } as unknown as SessionInspection;
    const status = await readUnifiedBusStatusWithChannelHealth(setup(),
      { agentSessions: async () => malformed });
    expect(status.agentSessions).toEqual({
      source: 'unavailable', sessions: null, rescheduling: null, degraded: null });
  });

  it('keeps channelHealth available when only the session census fails', async () => {
    const channels = [channelRow('slack', 'LIVE')];
    const status = await readUnifiedBusStatusWithChannelHealth(setup(), {
      channelHealth: async () => report(channels),
      agentSessions: async () => inspection('unavailable'),
    });
    expect(status.channelHealth).toEqual({ source: 'available', channels });
    expect(status.agentSessions?.source).toBe('unavailable');
  });
});

describe('bus status surfaces', () => {
  it('serves channelHealth through the MCP probe read with the real projection', async () => {
    // No injected dep: the isolated worker home has no agent-network.toml
    // and comms disabled, so both owner channels read BLOCKED — a real
    // verdict, never a guessed one.
    const result = await readAgentBusStatus();
    const probe = result as UnifiedBusStatus;
    expect(probe.channelHealth?.source).toBe('available');
    expect(probe.channelHealth?.channels?.map(c => c.channel)).toEqual(['slack', 'imessage']);
    for (const c of probe.channelHealth?.channels ?? []) {
      expect(c.configured).toBe(false);
      expect(['LIVE', 'DEGRADED', 'BLOCKED', 'UNKNOWN']).toContain(c.state);
    }
    // The isolated worker home has no agent-sessions store — a verified
    // missing read with real zeros, never an invented count.
    expect(probe.agentSessions).toEqual({
      source: 'missing', sessions: 0, rescheduling: 0, degraded: 0 });
  });

  it('prints the channelHealth line in human mode and carries it in --json', async () => {
    const options = setup();
    const out: string[] = [];
    const code = await runAgentsBusUnified(['status', '--root', options.root!, '--json'],
      t => out.push(t), () => {}, {});
    expect(code).toBe(0);
    const json = JSON.parse(out.join('\n'));
    expect(json.channelHealth?.source).toBe('available');
    expect(json.channelHealth?.channels?.map((c: ChannelHealth) => c.channel)).toEqual(['slack', 'imessage']);
    expect(json.agentSessions).toEqual({
      source: 'missing', sessions: 0, rescheduling: 0, degraded: 0 });

    const text: string[] = [];
    expect(await runAgentsBusUnified(['status', '--root', options.root!],
      t => text.push(t), () => {}, {})).toBe(0);
    const line = text.join('\n').split('\n').find(l => l.startsWith('channelHealth '));
    expect(line).toBeDefined();
    expect(line).toContain('slack=');
    expect(line).toContain('imessage=');
    const sessionsLine = text.join('\n').split('\n').find(l => l.startsWith('agentSessions '));
    expect(sessionsLine).toBe('agentSessions missing sessions=0 rescheduling=0 degraded=0');
  });
});
