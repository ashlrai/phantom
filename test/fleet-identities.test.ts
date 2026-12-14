import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentChannel, registerAgentIdentity,
  type AgentRegistryOptions, type BusCli, type BusProvider,
} from '../src/core/agents/bus-identity.js';
import * as seats from '../src/core/bots/seats.js';
import { cmdFleetIdentities } from '../src/cli/fleet-identities.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import type { Participant } from '../src/core/agents/bus-v2-schema.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-identities-'));
  fleetRoot = join(base, 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const opts = (): AgentRegistryOptions => ({ root: fleetRoot });

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, opts()).status).toBe('created');
  }
};

const registerRuntime = (handle: string, runtime: { cli: BusCli; provider: BusProvider; model?: string },
  displayName?: string) => {
  const result = registerAgentIdentity({ handle, runtime, displayName }, opts());
  expect(['created', 'updated']).toContain(result.status);
};

const channel = (name: string, createdBy: string, members: string[] = []) => {
  expect(createAgentChannel({ name, createdBy, members }, opts()).status).toBe('created');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const seat = (participantId: string, provider: BusProvider, displayName = participantId): Participant =>
  ({ participantId, provider, displayName, capabilities: ['code'], status: 'idle',
    wake: { kind: 'poll', target: participantId } });

describe('fleet identities', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('identities')).toEqual({
      module: './fleet-identities.js', exportName: 'cmdFleetIdentities' });
  });

  it('answers an honest empty roster on a missing registry and honest verdicts on bad refs', async () => {
    const log = output();
    // A missing registry is a verified-empty roster, not an error.
    expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', identities: [], channels: [], participants: [] });
    log.mockClear();
    register('atlas');
    // An unresolvable ref is unknown, a missing PHM_AGENT_ID on the self
    // path unset — never a guessed card.
    expect(await cmdFleetIdentities(['show', 'ghost', '--root', fleetRoot])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('unknown: Agent is not a registered identity.');
    log.mockClear();
    expect(await cmdFleetIdentities(['show', '--root', fleetRoot, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unset' });
    log.mockRestore();
  });

  it('reports an unreadable registry and an unreadable seat store as unavailable', async () => {
    register('atlas');
    const log = output();
    // A throwing seat-participant read is unavailable, never an empty
    // participant list passed off as fact — the MCP verdict, not the
    // agents bus crash.
    const read = vi.spyOn(seats, 'seatParticipants').mockRejectedValueOnce(new Error('Unsafe seat file.'));
    try {
      expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--json'])).toBe(1);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        status: 'unavailable', reason: 'Bot seat participant roster is unreadable.' });
    } finally { read.mockRestore(); }
    log.mockClear();
    writeFileSync(join(fleetRoot, 'agent-identities', 'registry.json'), '{broken');
    expect(await cmdFleetIdentities(['list', '--root', fleetRoot])).toBe(1);
    expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unavailable' });
    log.mockRestore();
  });

  it('lists the roster with runtimes, channels and seat participants', async () => {
    registerRuntime('atlas', { cli: 'claude', provider: 'claude' });
    register('nova', 'orion');
    channel('ops', 'atlas', ['nova']);
    const read = vi.spyOn(seats, 'seatParticipants').mockResolvedValue([seat('review-seat', 'devin', 'Review seat')]);
    try {
      const log = output();
      expect(await cmdFleetIdentities(['list', '--root', fleetRoot])).toBe(0);
      const text = String(log.mock.calls.at(-1)?.[0]);
      expect(text).toContain('atlas');
      expect(text).toContain('review-seat');
      expect(text).toContain('runtimes=claude/claude');
      log.mockClear();
      expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--json'])).toBe(0);
      const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      expect(page).toMatchObject({ status: 'ok' });
      expect((page['identities'] as { handle: string }[]).map(i => i.handle)).toEqual(['atlas', 'nova', 'orion']);
      expect(page['channels']).toEqual([
        { name: 'ops', createdBy: 'atlas', createdAt: NOW, members: ['atlas', 'nova'] }]);
      expect(page['participants']).toEqual([seat('review-seat', 'devin', 'Review seat')]);
      expect(page).not.toHaveProperty('provider');
      log.mockRestore();
    } finally { read.mockRestore(); }
  });

  it('narrows list through --provider, --cli and --contains with echoed filters', async () => {
    registerRuntime('atlas', { cli: 'claude', provider: 'claude' }, 'Alert Bot');
    registerRuntime('atlas', { cli: 'devin', provider: 'devin' });
    registerRuntime('nova', { cli: 'codex', provider: 'codex-personal' });
    register('orion');
    channel('ops-alerts', 'atlas');
    channel('zeta', 'nova');
    const read = vi.spyOn(seats, 'seatParticipants').mockResolvedValue([
      seat('devin-seat', 'devin'), seat('claude-seat', 'claude')]);
    try {
      const log = output();
      const ids = async (args: string[]) => {
        log.mockClear();
        expect(await cmdFleetIdentities(['list', '--root', fleetRoot, ...args, '--json'])).toBe(0);
        return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          provider?: string; cli?: string; contains?: string;
          identities: { handle: string }[]; channels: { name: string }[];
          participants: { participantId: string }[] };
      };
      const devin = await ids(['--provider', 'devin']);
      expect(devin.provider).toBe('devin');
      expect(devin.identities.map(i => i.handle)).toEqual(['atlas']);
      expect(devin.participants.map(p => p.participantId)).toEqual(['devin-seat']);
      // Channels carry no provider — they stay the full registry context.
      expect(devin.channels.map(c => c.name)).toEqual(['ops-alerts', 'zeta']);
      const cli = await ids(['--cli', 'codex']);
      expect(cli.cli).toBe('codex');
      expect(cli.identities.map(i => i.handle)).toEqual(['nova']);
      // Participants carry no cli — unfiltered context rows.
      expect(cli.participants.map(p => p.participantId)).toEqual(['devin-seat', 'claude-seat']);
      const both = await ids(['--cli', 'claude', '--provider', 'devin']);
      expect(both.identities.map(i => i.handle)).toEqual(['atlas']);
      expect(both.participants.map(p => p.participantId)).toEqual(['devin-seat']);
      // --contains narrows every section by the names it carries and echoes
      // the normalized needle so a filtered roster never passes as whole.
      const hits = await ids(['--contains', 'ALERT']);
      expect(hits.contains).toBe('alert');
      expect(hits.identities.map(i => i.handle)).toEqual(['atlas']);
      expect(hits.channels.map(c => c.name)).toEqual(['ops-alerts']);
      expect(hits.participants).toEqual([]);
      expect((await ids(['--contains', 'zzz'])).identities).toEqual([]);
      log.mockRestore();
    } finally { read.mockRestore(); }
  });

  it('resolves show refs to the identity card with channels and address', async () => {
    register('atlas');
    registerRuntime('nova', { cli: 'devin', provider: 'devin', model: 'swe-2' });
    channel('ops', 'atlas', ['nova']);
    const log = output();
    expect(await cmdFleetIdentities(['show', 'agent:atlas', '--root', fleetRoot])).toBe(0);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('atlas');
    expect(text).toContain('agent:atlas');
    expect(text).toContain('channels=ops');
    log.mockClear();
    expect(await cmdFleetIdentities(['show', 'nova', '--root', fleetRoot, '--json'])).toBe(0);
    const card = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(card).toMatchObject({ status: 'ok', self: false, ref: 'nova', address: 'agent:nova',
      channels: ['ops'], identity: { handle: 'nova' } });
    // The self path answers PHM_AGENT_ID with the detected cli field.
    vi.stubEnv('PHM_AGENT_ID', 'atlas');
    expect(await cmdFleetIdentities(['show', '--root', fleetRoot, '--json'])).toBe(0);
    const self = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(self).toMatchObject({ status: 'ok', self: true, ref: 'atlas' });
    expect(self).toHaveProperty('cli');
    log.mockRestore();
  });

  it('frames list and show as one bounded untrusted block under the shared markers', async () => {
    register('atlas');
    const log = output();
    expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS IDENTITIES');
    expect(framed).toContain('atlas');
    expect(framed).toContain('END UNTRUSTED AGENT BUS IDENTITIES');
    log.mockClear();
    expect(await cmdFleetIdentities(['show', 'atlas', '--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { framed?: string };
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS IDENTITIES');
    expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--frame', 'gemini'])).toBe(2);
    log.mockRestore();
  });

  it('refuses malformed flags, stray operands and bad enum values as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = output();
    for (const args of [
      [], ['bogus'], ['list', 'extra'], ['show', 'a', 'b'],
      ['list', '--provider'], ['list', '--unknown-flag'], ['list', '--provider', 'gpt'],
      ['list', '--cli', 'gemini'], ['list', '--provider', 'devin', '--provider', 'claude'],
      ['show', '--provider', 'devin'], ['show', '--contains', 'x'],
      ['list', '--root', 'relative/path'], ['list', '--frame', 'gemini'],
      ['list', '--json', '--json'], ['list', '--contains', '   '],
    ]) {
      expect(await cmdFleetIdentities([...args, '--root', fleetRoot]), args.join(' ')).toBe(2);
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
    expect(await cmdFleetIdentities(['--help'])).toBe(0);
    log.mockRestore();
    err.mockRestore();
  });

  it('answers the same projection, payload and lines the agents bus id reads serve', async () => {
    registerRuntime('atlas', { cli: 'claude', provider: 'claude' });
    register('nova');
    channel('ops', 'atlas', ['nova']);
    const read = vi.spyOn(seats, 'seatParticipants').mockResolvedValue([seat('review-seat', 'devin')]);
    try {
      const fleet = output();
      expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--contains', 'ops', '--json'])).toBe(0);
      const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      fleet.mockRestore();
      const out: string[] = [], err: string[] = [];
      const code = await runAgentsBusUnified(['id', 'list', '--contains', 'ops', '--json', '--root', fleetRoot],
        t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
      expect(code).toBe(0);
      expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
      // The human lines are the shared renderer's — identical text both spellings.
      const fleetText = output();
      expect(await cmdFleetIdentities(['list', '--root', fleetRoot, '--provider', 'claude'])).toBe(0);
      const fleetLines = String(fleetText.mock.calls.at(-1)?.[0]);
      fleetText.mockRestore();
      const outText: string[] = [];
      const codeText = await runAgentsBusUnified(['id', 'list', '--provider', 'claude', '--root', fleetRoot],
        t => outText.push(t), () => undefined, { PHM_AGENT_ID: '' });
      expect(codeText).toBe(0);
      expect(outText.join('\n')).toBe(fleetLines);
      // show answers the same card JSON both spellings.
      const fleetShow = output();
      expect(await cmdFleetIdentities(['show', 'atlas', '--root', fleetRoot, '--json'])).toBe(0);
      const fleetCard = JSON.parse(String(fleetShow.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
      fleetShow.mockRestore();
      const outShow: string[] = [];
      const codeShow = await runAgentsBusUnified(['id', 'show', 'atlas', '--json', '--root', fleetRoot],
        t => outShow.push(t), () => undefined, { PHM_AGENT_ID: '' });
      expect(codeShow).toBe(0);
      expect(JSON.parse(outShow.join('\n'))).toEqual(fleetCard);
    } finally { read.mockRestore(); }
  });
});
