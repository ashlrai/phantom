import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readUnifiedBusStatus, type UnifiedBusStatus, type UnifiedBusStatusOptions } from '../src/core/agents/bus-status.js';
import { readUnifiedBusStatusWithChannelHealth } from '../src/core/agents/bus-status-channels.js';
import { readAgentBusStatus } from '../src/core/agents/bus-status-mcp.js';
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

    const text: string[] = [];
    expect(await runAgentsBusUnified(['status', '--root', options.root!],
      t => text.push(t), () => {}, {})).toBe(0);
    const line = text.join('\n').split('\n').find(l => l.startsWith('channelHealth '));
    expect(line).toBeDefined();
    expect(line).toContain('slack=');
    expect(line).toContain('imessage=');
  });
});
