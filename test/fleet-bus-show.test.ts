import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { sendDirectMessage } from '../src/core/agents/bus-unified.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { cmdFleetBusShow } from '../src/cli/fleet-bus-show.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-bus-show-'));
  fleetRoot = join(base, 'fleet');
  runsRoot = join(base, 'runs');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
  vi.stubEnv('ASHLR_RUNS_DIR', runsRoot);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const seed = () => ({ root: fleetRoot, now: () => NOW });

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, seed()).status).toBe('created');
  }
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;

describe('fleet bus-show', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-show')).toEqual({ module: './fleet-bus-show.js', exportName: 'cmdFleetBusShow' });
  });

  it('prints usage for --help and -h without touching the store', async () => {
    const log = output();
    expect(await cmdFleetBusShow(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-show <id>');
    log.mockClear();
    expect(await cmdFleetBusShow(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-show <id>');
  });

  it('resolves one retained envelope by id without needing an identity', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'find me', id: 'show-1' }, seed());
    const log = output();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'show-1', '--json'])).toBe(0);
    const found = lastJson(log);
    expect(found).toMatchObject({ status: 'ok', id: 'show-1',
      message: { fromAgent: 'atlas', envelope: { id: 'show-1', from: 'agent:atlas', to: 'agent:nova' } } });
    // The human render prints cursor, priority, id, resolved sender,
    // recipient and the scrubbed body summary — the same lines agents bus
    // show prints through the shared renderer.
    log.mockClear();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'show-1'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('show-1');
    expect(text).toContain('agent:nova');
    expect(text).toContain('find me');
  });

  it('reports the claim keys a resolved body declares', async () => {
    register('atlas', 'nova');
    expect(appendBusInbox({ id: 'ck-post', from: 'agent:atlas', to: 'agent:nova', priority: 'P2', ttl: 60_000,
      body: { kind: 'work.post', jobId: 'RQ-CK-1', title: 'Scoped', repo: 'ashlrai/phantom',
        claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**'] } as BusEnvelope['body'] },
      { root: fleetRoot }).status).toBe('posted');
    const log = output();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'ck-post', '--json'])).toBe(0);
    expect(lastJson(log)).toMatchObject({ status: 'ok', claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/**'] });
    log.mockClear();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'ck-post'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n'))
      .toContain('keys=repo:ashlrai/phantom,path:ashlrai/phantom:src/**');
  });

  it('answers a proven miss, an invalid id and usage errors with their own exits', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'show-live' }, seed());
    const log = output();
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A never-posted id is a proven miss over the live store — exit 1, the
    // same not-found verdict agents bus show reports.
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'show-404', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'not-found', id: 'show-404' });
    log.mockClear();
    // A malformed id never reaches the store scan — the core 'invalid'
    // verdict maps to a usage-error exit on the fleet surface.
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'bad id'])).toBe(2);
    // Argv shape errors are usage errors too.
    for (const args of [
      [], ['show-live', 'extra'], ['--frame', 'gemini', 'show-live'],
      ['--root', 'relative/path', 'show-live'], ['--json', '--json', 'show-live'],
      ['--unknown-flag', 'show-live'],
    ]) {
      expect(await cmdFleetBusShow(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('frames one resolved envelope as untrusted data', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'frame this receipt', id: 'sf-1' }, seed());
    const log = output();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'sf-1', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS ENVELOPE');
    expect(framed).toContain('sf-1');
    expect(framed).toContain('frame this receipt');
    expect(framed).toContain('agent:nova');
    expect(framed).toContain('END UNTRUSTED AGENT BUS ENVELOPE');
    // --json carries the frame as `framed` beside the full lookup; a proven
    // miss answers its own status rather than an invented envelope frame.
    log.mockClear();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'sf-1', '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire.status).toBe('ok');
    expect(String(wire.framed)).toContain('BEGIN UNTRUSTED AGENT BUS ENVELOPE');
    log.mockClear();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'sf-404', '--frame', 'claude', '--json'])).toBe(1);
    expect(lastJson(log)).toMatchObject({ status: 'not-found', id: 'sf-404' });
    expect(lastJson(log)).not.toHaveProperty('framed');
  });

  it('answers the same lookup the agents bus read serves', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'parity dm', id: 'dm-parity' }, seed());
    const log = output();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'dm-parity', '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    log.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['show', 'dm-parity', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    // The human renders are the same shared lines too.
    const fleetText = output();
    expect(await cmdFleetBusShow(['--root', fleetRoot, 'dm-parity'])).toBe(0);
    const fleetLines = fleetText.mock.calls.map(call => String(call[0])).join('\n');
    fleetText.mockRestore();
    const agentsText: string[] = [];
    const agentsCode = await runAgentsBusUnified(['show', 'dm-parity', '--root', fleetRoot],
      t => agentsText.push(t), () => undefined, { PHM_AGENT_ID: '' });
    expect(agentsCode).toBe(0);
    expect(fleetLines).toBe(agentsText.join('\n'));
  });
});
