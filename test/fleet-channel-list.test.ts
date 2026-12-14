import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { cmdFleetChannelList } from '../src/cli/fleet-channel-list.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-channel-list-'));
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

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet channel-list', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channel-list')).toEqual({
      module: './fleet-channel-list.js', exportName: 'cmdFleetChannelList' });
  });

  it('answers honest verdicts for a missing registry, unknown agents and bad grammar', async () => {
    const log = output();
    // A missing registry is a verified-empty roster, not an error.
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', source: 'missing', agent: null, channels: [] });
    log.mockClear();
    register('atlas');
    // An agent ref that resolves to no identity is unknown-agent, never a
    // guessed membership — and the human line names the verdict.
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--agent', 'ghost'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unknown-agent: Agent is not a registered identity.');
    log.mockClear();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--agent', 'ghost', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unknown-agent' });
    // A contains needle the shared busReadContains rule rejects is a usage
    // error here — the same invalid verdict the core read reports.
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--contains', '   '])).toBe(2);
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--contains', 'x'.repeat(600)])).toBe(2);
    log.mockRestore();
  });

  it('reports an unreadable registry as unavailable, never an empty roster', async () => {
    register('atlas');
    channel('ops', 'atlas');
    writeFileSync(join(fleetRoot, 'agent-identities', 'registry.json'), '{broken');
    const log = output();
    expect(await cmdFleetChannelList(['--root', fleetRoot])).toBe(1);
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unavailable' });
    log.mockRestore();
  });

  it('lists every channel name-sorted with members, creator and creation time', async () => {
    register('atlas', 'nova', 'orion');
    channel('zeta', 'atlas', ['nova']);
    channel('alpha', 'nova');
    const log = output();
    expect(await cmdFleetChannelList(['--root', fleetRoot])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe([
      `#alpha  members=nova  createdBy=nova  createdAt=${new Date(NOW).toISOString()}`,
      `#zeta  members=atlas,nova  createdBy=atlas  createdAt=${new Date(NOW).toISOString()}`,
      'channels=2 source=available',
    ].join('\n'));
    log.mockClear();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(page).toMatchObject({ status: 'ok', source: 'available', agent: null });
    expect(page['channels']).toEqual([
      { name: 'alpha', createdBy: 'nova', createdAt: NOW, members: ['nova'] },
      { name: 'zeta', createdBy: 'atlas', createdAt: NOW, members: ['atlas', 'nova'] },
    ]);
    log.mockRestore();
  });

  it('narrows through --agent membership and --contains names, composing conjunctively', async () => {
    register('atlas', 'nova', 'orion');
    channel('zeta', 'atlas', ['nova']);
    channel('alpha', 'nova');
    channel('ops-alerts', 'atlas');
    const log = output();
    const ids = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetChannelList(['--root', fleetRoot, ...args, '--json'])).toBe(0);
      return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        agent: string | null; contains?: string; channels: { name: string }[] };
    };
    // --agent resolves through the same identity-label rule: the resolved
    // handle echoes and only member channels list.
    const atlas = await ids(['--agent', 'atlas']);
    expect(atlas.agent).toBe('atlas');
    expect(atlas.channels.map(c => c.name)).toEqual(['ops-alerts', 'zeta']);
    // An identity in no channel lists an honest empty page.
    expect((await ids(['--agent', 'orion'])).channels).toEqual([]);
    // --contains keeps names carrying the needle case-insensitively and the
    // applied needle echoes so a filtered roster never passes as whole.
    const hits = await ids(['--contains', 'ALERT']);
    expect(hits.contains).toBe('alert');
    expect(hits.channels.map(c => c.name)).toEqual(['ops-alerts']);
    // The two narrow conjunctively; a needle nothing carries is empty, not error.
    expect((await ids(['--agent', 'nova', '--contains', 'a'])).channels.map(c => c.name))
      .toEqual(['alpha', 'zeta']);
    expect((await ids(['--contains', 'zzz'])).channels).toEqual([]);
    log.mockRestore();
  });

  it('frames the roster as one bounded untrusted block under the shared markers', async () => {
    register('atlas', 'nova');
    channel('ops', 'atlas', ['nova']);
    const log = output();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CHANNELS');
    expect(framed).toContain('#ops');
    expect(framed).toContain('channels=1 source=available');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CHANNELS');
    log.mockClear();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS CHANNELS');
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--frame', 'gemini'])).toBe(2);
    log.mockRestore();
  });

  it('refuses malformed flags and stray operands as usage errors', async () => {
    const log = output();
    for (const args of [
      ['ops'], ['--agent'], ['--contains'], ['--root'], ['--frame'],
      ['--unknown-flag'], ['--agent', 'atlas', '--agent', 'nova'],
      ['--root', 'relative/path'], ['--root=/x', '--root', '/y'],
      ['--frame', 'gemini'], ['--json', '--json'],
    ]) {
      expect(await cmdFleetChannelList(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    // An empty --agent= value reaches the core read's own verdict —
    // unknown-agent, the same exit the agents spelling reports — never a
    // usage error the flag grammar did not earn.
    register('atlas');
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--agent='])).toBe(1);
    // --help/-h anywhere prints usage and exits 0 without acting.
    expect(await cmdFleetChannelList(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet channel-list');
    expect(await cmdFleetChannelList(['--agent', 'atlas', '-h'])).toBe(0);
    log.mockRestore();
  });

  it('answers the same projection and lines the agents bus read serves', async () => {
    register('atlas', 'nova');
    channel('ops', 'atlas', ['nova']);
    channel('alpha', 'nova');
    const fleet = output();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['channel', 'list', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    // The human lines are the shared renderer's — identical text both spellings.
    const fleetText = output();
    expect(await cmdFleetChannelList(['--root', fleetRoot, '--agent', 'nova'])).toBe(0);
    const fleetLines = String(fleetText.mock.calls.at(-1)?.[0]);
    fleetText.mockRestore();
    const outText: string[] = [];
    const codeText = await runAgentsBusUnified(['channel', 'list', '--agent', 'nova', '--root', fleetRoot],
      t => outText.push(t), () => undefined, { PHM_AGENT_ID: '' });
    expect(codeText).toBe(0);
    expect(outText.join('\n')).toBe(fleetLines);
  });
});
