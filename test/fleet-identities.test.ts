/**
 * ashlr fleet identities / ashlr fleet identity: the fleet-CLI spellings of
 * the agent-bus identity reads — `phm agents bus id list` and
 * `phm agents bus id show [<ref>]` — served by the same
 * `readAgentRegistry` + `seatParticipants` join and `busAgentView`
 * projection, so an agent confined to `phm fleet` answers "which identities
 * are registered on this bus" and "what is this one ref" without shelling
 * out to `phm agents` and the surfaces can never disagree.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities and channels are written through the same
 * `registerAgentIdentity`/`createAgentChannel` mutations the CLI runs and
 * seat participants through a seats.json fixture under
 * `<home>/.phantom/bots`. No real ~/.ashlr or ~/.phantom is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAgentChannel, registerAgentIdentity, stableAgentId,
} from '../src/core/agents/bus-identity.js';
import { cmdFleetIdentities } from '../src/cli/fleet-identities.js';
import { cmdFleetIdentity } from '../src/cli/fleet-identity.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

let home: string;
let fleetRoot: string;
let botsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-identities-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
  botsDir = join(home, '.phantom', 'bots');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errOutput = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

function seedRegistry() {
  expect(registerAgentIdentity({
    handle: 'devin', displayName: 'Devin', aliases: ['devin-cli'],
    runtime: { cli: 'devin', provider: 'devin', model: null },
  }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'comms' }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'ops', createdBy: 'devin', members: ['comms'] }, { root: fleetRoot }).status).toBe('created');
}

function writeSeats() {
  mkdirSync(botsDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(botsDir, 'seats.json'), JSON.stringify({ schema: 'phantom-bot-seats.v1', seats: [{
    id: 'helper', kind: 'local', displayName: 'Helper', participantId: 'helper',
    capabilities: ['code'], quota: { source: 'none' },
  }] }), { mode: 0o600 });
}

const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;

describe('fleet identities registration', () => {
  it('resolves both verbs under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('identities')).toEqual({
      module: './fleet-identities.js', exportName: 'cmdFleetIdentities' });
    expect(resolveFleetSubcommand('identity')).toEqual({
      module: './fleet-identity.js', exportName: 'cmdFleetIdentity' });
  });
});

describe('fleet identities read', () => {
  it('reports a missing registry as a verified-empty roster — never unavailable, never invented', async () => {
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('No identities registered.');
    log.mockClear();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'ok', identities: [], channels: [], participants: [] });
    log.mockRestore();
  });

  it('lists every registered identity, channel and seat participant', async () => {
    seedRegistry();
    writeSeats();
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page).toMatchObject({ status: 'ok' });
    const identities = page['identities'] as Record<string, unknown>[];
    expect(identities.map(identity => identity['handle'])).toEqual(['devin', 'comms']);
    expect(identities[0]).toMatchObject({
      id: stableAgentId('devin'), handle: 'devin', displayName: 'Devin',
      aliases: ['devin-cli'], createdAt: expect.any(Number),
    });
    expect(identities[0]!['runtimes']).toEqual([
      { cli: 'devin', provider: 'devin', model: null, lastSeenAt: expect.any(Number) },
    ]);
    expect(page['channels']).toEqual([{
      name: 'ops', members: ['devin', 'comms'], createdBy: 'devin',
      createdAt: expect.any(Number),
    }]);
    const participants = page['participants'] as Record<string, unknown>[];
    expect(participants).toHaveLength(1);
    expect(participants[0]).toMatchObject({ participantId: 'helper', provider: 'local', status: 'active' });
    log.mockClear();
    const text = String((await cmdFleetIdentities(['--root', fleetRoot]), log.mock.calls.at(-1)?.[0]));
    expect(text).toContain('devin');
    expect(text).toContain('agt_');
    expect(text).toContain('helper');
    log.mockRestore();
  });

  it('narrows the roster by provider, cli and contains — the id list filter parity', async () => {
    seedRegistry();
    writeSeats();
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--provider', 'devin', '--json'])).toBe(0);
    const byProvider = lastJson(log);
    expect(byProvider['provider']).toBe('devin');
    expect((byProvider['identities'] as Record<string, unknown>[]).map(i => i['handle'])).toEqual(['devin']);
    // Channels carry no provider and the local seat reports provider 'local'
    // — neither matches 'devin', so participants drop while channels stay.
    expect(byProvider['participants']).toEqual([]);
    expect((byProvider['channels'] as unknown[]).length).toBe(1);
    log.mockClear();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--cli', 'devin', '--json'])).toBe(0);
    const byCli = lastJson(log);
    expect(byCli['cli']).toBe('devin');
    expect((byCli['identities'] as Record<string, unknown>[]).map(i => i['handle'])).toEqual(['devin']);
    // Seat participants carry no cli — they stay whole context like channels.
    expect((byCli['participants'] as unknown[]).length).toBe(1);
    log.mockClear();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--contains', ' DEV ', '--json'])).toBe(0);
    const byNeedle = lastJson(log);
    expect(byNeedle['contains']).toBe('dev');
    expect((byNeedle['identities'] as Record<string, unknown>[]).map(i => i['handle'])).toEqual(['devin']);
    expect(byNeedle['channels']).toEqual([]);
    expect(byNeedle['participants']).toEqual([]);
    log.mockClear();
    // 'help' hits the seat participant's participantId/displayName only.
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--contains', 'help', '--json'])).toBe(0);
    const seatOnly = lastJson(log);
    expect(seatOnly['identities']).toEqual([]);
    expect((seatOnly['participants'] as Record<string, unknown>[]).map(p => p['participantId'])).toEqual(['helper']);
    log.mockClear();
    // A filter nothing matches is an honest empty roster, never an error.
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--provider', 'claude', '--json'])).toBe(0);
    const empty = lastJson(log);
    expect(empty['status']).toBe('ok');
    expect(empty['identities']).toEqual([]);
    expect(empty['participants']).toEqual([]);
    expect((empty['channels'] as unknown[]).length).toBe(1);
    log.mockRestore();
  });

  it('keeps unavailable honest — an unreadable registry or seat read never reads as an empty roster', async () => {
    seedRegistry();
    const registryFile = join(fleetRoot, 'agent-identities', 'registry.json');
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable' });
    log.mockRestore();
    // A throwing seat-participant read is the same verdict the identities
    // MCP tools report — unavailable, never an invented empty list.
    const throwing = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot], {
      registry: () => ({ status: 'ok', source: 'missing', registry: { version: 1, identities: [], channels: [] } }),
      participants: async () => { throw new Error('seat store unreadable'); },
    })).toBe(1);
    expect(String(throwing.mock.calls.at(-1)?.[0])).toContain('unavailable:');
    throwing.mockRestore();
  });

  it('answers invalid — never a silently empty roster — on a rejected contains needle', async () => {
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--contains', '   ', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'invalid', reason: 'Invalid contains filter.' });
    log.mockRestore();
  });

  it('frames the roster as one bounded untrusted block under the shared markers', async () => {
    seedRegistry();
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS IDENTITIES');
    expect(framed).toContain('devin');
    expect(framed).toContain('END UNTRUSTED AGENT BUS IDENTITIES');
    log.mockClear();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire['status']).toBe('ok');
    expect(String(wire['framed'])).toContain('BEGIN UNTRUSTED AGENT BUS IDENTITIES');
    log.mockRestore();
  });

  it('refuses malformed flags and bad grammar as usage errors', async () => {
    const log = output(); errOutput();
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--provider'], ['--provider', 'bogus'],
      ['--cli', 'bogus'], ['--contains'], ['--root', 'relative/path'],
      ['--frame', 'gemini'], ['--json', '--json'], ['--provider', 'devin', '--provider', 'devin'],
      ['--root=/x', '--root', '/y'],
    ]) {
      expect(await cmdFleetIdentities(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(await cmdFleetIdentities(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet identities');
    log.mockRestore();
  });

  it('answers the same projection the agents bus id list read serves', async () => {
    seedRegistry();
    writeSeats();
    const log = output();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    log.mockClear();
    expect(await cmdFleetIdentities(['--root', fleetRoot, '--provider', 'devin', '--contains', 'dev', '--json'])).toBe(0);
    const fleetFiltered = lastJson(log);
    log.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['id', 'list', '--root', fleetRoot, '--json'],
      t => out.push(t), t => err.push(t));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    const outFiltered: string[] = [];
    const codeFiltered = await runAgentsBusUnified(
      ['id', 'list', '--root', fleetRoot, '--provider', 'devin', '--contains', 'dev', '--json'],
      t => outFiltered.push(t), () => undefined);
    expect(codeFiltered).toBe(0);
    expect(JSON.parse(outFiltered.join('\n'))).toEqual(fleetFiltered);
  });
});

describe('fleet identity read', () => {
  it('resolves a ref to the same card phm agents bus id show serves', async () => {
    seedRegistry();
    const log = output();
    for (const ref of ['devin', 'agent:devin', 'devin-cli', stableAgentId('devin')]) {
      log.mockClear();
      expect(await cmdFleetIdentity([ref, '--root', fleetRoot, '--json'])).toBe(0);
      const card = lastJson(log);
      expect(card).toMatchObject({
        status: 'ok', ref, self: false, address: 'agent:devin',
        channels: ['ops'],
      });
      expect(card['identity']).toMatchObject({
        id: stableAgentId('devin'), handle: 'devin', displayName: 'Devin',
        aliases: ['devin-cli'],
      });
    }
    log.mockRestore();
  });

  it('answers the self view from PHM_AGENT_ID — the who-am-I read', async () => {
    seedRegistry();
    const log = output();
    expect(await cmdFleetIdentity(['--root', fleetRoot, '--json'], {
      env: { PHM_AGENT_ID: 'comms' },
    })).toBe(0);
    const card = lastJson(log);
    expect(card).toMatchObject({ status: 'ok', ref: 'comms', self: true, address: 'agent:comms' });
    expect(card['identity']).toMatchObject({ handle: 'comms' });
    expect(card['cli']).toBeNull();
    log.mockRestore();
  });

  it('keeps unknown, unset and unavailable honest — never a guessed card', async () => {
    seedRegistry();
    const log = output();
    expect(await cmdFleetIdentity(['nobody', '--root', fleetRoot, '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unknown', ref: 'nobody' });
    log.mockClear();
    // No ref and no PHM_AGENT_ID is the unset verdict, not a guess.
    expect(await cmdFleetIdentity(['--root', fleetRoot, '--json'], { env: {} })).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unset' });
    log.mockClear();
    const registryFile = join(fleetRoot, 'agent-identities', 'registry.json');
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });
    expect(await cmdFleetIdentity(['devin', '--root', fleetRoot, '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'unavailable' });
    log.mockRestore();
  });

  it('frames the card as one bounded untrusted block under the shared markers', async () => {
    seedRegistry();
    const log = output();
    expect(await cmdFleetIdentity(['devin', '--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS IDENTITIES');
    expect(framed).toContain('agent:devin');
    expect(framed).toContain('END UNTRUSTED AGENT BUS IDENTITIES');
    log.mockRestore();
  });

  it('refuses malformed flags and a non-label ref as usage errors', async () => {
    const log = output(); errOutput();
    for (const args of [
      ['a', 'b'], ['--unknown-flag'], ['--root', 'relative/path'],
      ['--frame', 'gemini'], ['--json', '--json'], ['has space'],
      ['--root=/x', '--root', '/y'],
    ]) {
      expect(await cmdFleetIdentity([...args, '--root', fleetRoot]), args.join(' ')).toBe(2);
    }
    expect(await cmdFleetIdentity(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet identity');
    log.mockRestore();
  });

  it('answers the same card the agents bus id show read serves', async () => {
    seedRegistry();
    const log = output();
    expect(await cmdFleetIdentity(['devin', '--root', fleetRoot, '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    log.mockClear();
    expect(await cmdFleetIdentity(['nobody', '--root', fleetRoot, '--json'])).toBe(1);
    const fleetUnknown = lastJson(log);
    log.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['id', 'show', 'devin', '--root', fleetRoot, '--json'],
      t => out.push(t), t => err.push(t));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    const outUnknown: string[] = [];
    const codeUnknown = await runAgentsBusUnified(['id', 'show', 'nobody', '--root', fleetRoot, '--json'],
      t => outUnknown.push(t), () => undefined);
    expect(codeUnknown).toBe(1);
    expect(JSON.parse(outUnknown.join('\n'))).toEqual(fleetUnknown);
    // The self path agrees too — same env in, same card out.
    const env = { PHM_AGENT_ID: 'comms' };
    const fleetSelf = output();
    expect(await cmdFleetIdentity(['--root', fleetRoot, '--json'], { env })).toBe(0);
    const fleetSelfWire = lastJson(fleetSelf);
    fleetSelf.mockRestore();
    const outSelf: string[] = [];
    const codeSelf = await runAgentsBusUnified(['id', 'show', '--root', fleetRoot, '--json'],
      t => outSelf.push(t), () => undefined, env);
    expect(codeSelf).toBe(0);
    expect(JSON.parse(outSelf.join('\n'))).toEqual(fleetSelfWire);
  });
});
