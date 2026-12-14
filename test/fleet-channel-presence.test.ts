import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { postChannelHeartbeat } from '../src/core/agents/bus-unified.js';
import { publishGroupPresence } from '../src/core/fleet/bus-group.js';
import { cmdFleetChannelPresence } from '../src/cli/fleet-channel-presence.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-channel-presence-'));
  fleetRoot = join(base, 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
  }
};

const channel = (name: string, createdBy: string, members: string[] = []) => {
  expect(createAgentChannel({ name, createdBy, members }, { root: fleetRoot }).status).toBe('created');
};

const beat = async (from: string, name: string, state: 'online' | 'offline', id: string, topic?: string) => {
  const result = await postChannelHeartbeat({ from, channel: name, topic, state, id },
    { root: fleetRoot, now: () => NOW });
  expect(result.status).toBe('posted');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet channel-presence', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channel-presence')).toEqual({
      module: './fleet-channel-presence.js', exportName: 'cmdFleetChannelPresence' });
  });

  it('answers honest verdicts for unknown channels and bad grammar', async () => {
    const log = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unknown-channel: Channel does not exist.');
    log.mockClear();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unknown-channel' });
    log.mockClear();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'bad name'])).toBe(2);
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--topic', 'bad topic'])).toBe(2);
    log.mockRestore();
  });

  it('reads the live per-topic snapshot with resolved handles', async () => {
    register('atlas', 'nova', 'orion');
    channel('ops', 'atlas', ['nova', 'orion']);
    await beat('atlas', 'ops', 'online', 'hb-1');
    await beat('nova', 'ops', 'online', 'hb-2', 'deploy');
    await beat('orion', 'ops', 'offline', 'hb-3', 'deploy');
    // A legacy comms-bus heartbeat on the same room folds in under its raw label.
    expect(publishGroupPresence({ room: 'ops', topic: 'deploy', id: 'hb-4', member: 'codex', state: 'online' },
      { root: fleetRoot, now: () => NOW }).status).toBe('posted');
    const log = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toBe([
      '#ops:deploy  online=agent:nova(nova),codex',
      '#ops:general  online=agent:atlas(atlas)',
      'topics=2',
    ].join('\n'));
    log.mockClear();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(page).toMatchObject({ status: 'ok', channel: 'ops', skipped: 0 });
    expect(page['asOf']).toBe(new Date(NOW).toISOString());
    expect(page['topics']).toEqual([
      { topic: 'deploy', members: [
        { member: 'agent:nova', receivedAt: NOW, memberAgent: 'nova' },
        { member: 'codex', receivedAt: NOW, memberAgent: null },
      ] },
      { topic: 'general', members: [
        { member: 'agent:atlas', receivedAt: NOW, memberAgent: 'atlas' },
      ] },
    ]);
  });

  it('narrows through --topic and --member with honest empty topics', async () => {
    register('atlas', 'nova', 'orion');
    channel('ops', 'atlas', ['nova', 'orion']);
    await beat('atlas', 'ops', 'online', 'hb-1');
    await beat('nova', 'ops', 'online', 'hb-2', 'deploy');
    await beat('orion', 'ops', 'online', 'hb-3', 'deploy');
    const log = output();
    const ids = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetChannelPresence(['--root', fleetRoot, ...args, '--json'])).toBe(0);
      return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        topics: { topic: string; members: { member: string }[] }[] };
    };
    // --topic keeps one room address.
    expect((await ids(['ops', '--topic', 'deploy'])).topics.map(t => t.topic)).toEqual(['deploy']);
    // A registered ref resolves through identity labels; general drops out
    // rather than reporting an empty roster.
    const nova = await ids(['ops', '--member', 'nova']);
    expect(nova.topics).toEqual([
      { topic: 'deploy', members: [{ member: 'agent:nova', receivedAt: NOW, memberAgent: 'nova' }] },
    ]);
    // An unregistered ref keeps exact-label matching; nothing carries it.
    expect((await ids(['ops', '--member', 'ghost'])).topics).toEqual([]);
    // The member narrow composes with --topic.
    expect((await ids(['ops', '--topic', 'general', '--member', 'nova'])).topics).toEqual([]);
    log.mockRestore();
  });

  it('expires observations past the five-minute TTL instead of showing stale online', async () => {
    register('atlas');
    channel('ops', 'atlas');
    await beat('atlas', 'ops', 'online', 'hb-1');
    vi.spyOn(Date, 'now').mockImplementation(() => NOW + 301_000);
    const log = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('topics=0');
    log.mockRestore();
  });

  it('frames the snapshot as one bounded untrusted block under the shared markers', async () => {
    register('atlas');
    channel('ops', 'atlas');
    await beat('atlas', 'ops', 'online', 'hb-1');
    const log = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS PRESENCE');
    expect(framed).toContain('agent:atlas(atlas)');
    expect(framed).toContain('END UNTRUSTED AGENT BUS PRESENCE');
    log.mockClear();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS PRESENCE');
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and missing channels as usage errors', async () => {
    const log = output();
    for (const args of [
      [], ['ops', 'extra'], ['--unknown-flag'], ['--topic'], ['--member'], ['--frame'],
      ['--root', 'relative/path'], ['--frame', 'gemini'], ['--json', '--json'],
      ['ops', '--topic', 'a', '--topic', 'b'], ['--root=/x', 'ops', '--root', '/y'],
    ]) {
      expect(await cmdFleetChannelPresence(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    // --help/-h anywhere prints usage and exits 0 without acting.
    expect(await cmdFleetChannelPresence(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet channel-presence');
    log.mockRestore();
  });

  it('answers the same projection the agents bus read serves', async () => {
    register('atlas', 'nova');
    channel('ops', 'atlas', ['nova']);
    await beat('atlas', 'ops', 'online', 'hb-1');
    await beat('nova', 'ops', 'online', 'hb-2', 'deploy');
    const fleet = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['channel', 'presence', 'ops', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    // The member-filtered page is the same projection too.
    const fleetMember = output();
    expect(await cmdFleetChannelPresence(['--root', fleetRoot, 'ops', '--member', 'nova', '--json'])).toBe(0);
    const fleetMemberWire = JSON.parse(String(fleetMember.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetMember.mockRestore();
    const outMember: string[] = [];
    const codeMember = await runAgentsBusUnified(['channel', 'presence', 'ops', '--member', 'nova', '--json', '--root', fleetRoot],
      t => outMember.push(t), () => undefined, { PHM_AGENT_ID: '' });
    expect(codeMember).toBe(0);
    expect(JSON.parse(outMember.join('\n'))).toEqual(fleetMemberWire);
  });
});
