import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { enqueueBusWake } from '../src/core/fleet/bus-wake-queue.js';
import { cmdFleetWakes } from '../src/cli/fleet-wakes.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-wakes-'));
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

const register = (handle: string) => {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
};

const wake = (id: string, to: string, from = 'agent:atlas', at = NOW) => {
  expect(enqueueBusWake({ kind: 'bus.send', id, from, to }, { root: runsRoot, now: () => at })).toBe('queued');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);

describe('fleet wakes', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('wakes')).toEqual({ module: './fleet-wakes.js', exportName: 'cmdFleetWakes' });
  });

  it('answers an honest empty page on a verified-missing queue', async () => {
    const log = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'agent:nova'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toBe('No wakes.');
    log.mockClear();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'agent:nova', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'ok', agent: 'agent:nova', scope: 'label', wakes: [], matched: 0,
      truncated: false, skipped: 0 });
  });

  it('reads one agent under identity scope and the whole tail under --all', async () => {
    register('nova');
    wake('wk-a', 'agent:nova');
    wake('wk-b', 'agent:nova', 'agent:orion', NOW - 1_000);
    wake('wk-c', 'agent:orion');
    wake('wk-room', 'group:ops:deploy');
    const log = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'nova', '--json'])).toBe(0);
    const addressed = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(addressed).toMatchObject({ status: 'ok', agent: 'nova', scope: 'identity', matched: 2 });
    expect((addressed['wakes'] as { id: string }[]).map(row => row.id).sort()).toEqual(['wk-a', 'wk-b']);
    log.mockClear();
    expect(await cmdFleetWakes(['--root', fleetRoot, '--all'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('wk-a');
    expect(text).toContain('wk-room');
    expect(text).not.toContain('No wakes.');
    log.mockClear();
    expect(await cmdFleetWakes(['--root', fleetRoot, '--all', '--json'])).toBe(0);
    const fleet = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(fleet).toMatchObject({ status: 'ok', scope: 'fleet', matched: 4, truncated: false });
    expect((fleet['wakes'] as { id: string }[]).map(row => row.id).sort())
      .toEqual(['wk-a', 'wk-b', 'wk-c', 'wk-room']);
  });

  it('falls back to PHM_AGENT_ID when no agent operand is given', async () => {
    register('nova');
    wake('wk-self', 'agent:nova');
    wake('wk-other', 'agent:orion');
    vi.stubEnv('PHM_AGENT_ID', 'nova');
    const log = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: 'ok', agent: 'nova', scope: 'identity', matched: 1 });
  });

  it('narrows through the shared queue-row filters', async () => {
    register('nova');
    wake('wk-a', 'agent:nova', 'agent:atlas', NOW - 3_000);
    wake('wk-b', 'agent:nova', 'agent:orion', NOW - 2_000);
    wake('wk-c', 'group:ops:deploy', 'agent:atlas', NOW - 1_000);
    const log = output();
    const ids = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetWakes(['--root', fleetRoot, ...args, '--json'])).toBe(0);
      const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        wakes: { id: string }[]; matched: number };
      return { ids: page.wakes.map(row => row.id), matched: page.matched };
    };
    expect(await ids(['--all', '--id', 'wk-b'])).toEqual({ ids: ['wk-b'], matched: 1 });
    expect((await ids(['--all', '--from', 'agent:atlas'])).ids.sort()).toEqual(['wk-a', 'wk-c']);
    expect((await ids(['--all', '--exclude-from', 'agent:atlas'])).ids).toEqual(['wk-b']);
    expect((await ids(['--all', '--to', 'agent:nova'])).ids.sort()).toEqual(['wk-a', 'wk-b']);
    expect((await ids(['--all', '--channel', 'ops'])).ids).toEqual(['wk-c']);
    expect((await ids(['--all', '--topic', 'deploy'])).ids).toEqual(['wk-c']);
    expect((await ids(['nova', '--since', String(NOW - 2_500)])).ids).toEqual(['wk-b']);
    expect((await ids(['nova', '--before', String(NOW - 2_500)])).ids).toEqual(['wk-a']);
    // --with pairs the addressed agent with one peer; fleet-wide it is an
    // honest empty match, never a widened page.
    expect(await ids(['nova', '--with', 'agent:atlas'])).toEqual({ ids: ['wk-a'], matched: 1 });
    expect(await ids(['--all', '--with', 'agent:atlas'])).toEqual({ ids: [], matched: 0 });
    // Resolved-referent filters see no live bus store here, so every hint
    // reports unresolved — --referent unresolved matches all, resolved none.
    expect((await ids(['--all', '--referent', 'unresolved'])).matched).toBe(3);
    expect(await ids(['--all', '--referent', 'resolved'])).toEqual({ ids: [], matched: 0 });
  });

  it('frames the page as one bounded untrusted block under the shared markers', async () => {
    wake('wk-frame', 'agent:nova');
    const log = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'agent:nova', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(framed).toContain('wk-frame');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    log.mockClear();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'agent:nova', '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(await cmdFleetWakes(['--root', fleetRoot, 'agent:nova', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and missing addressees as usage errors', async () => {
    wake('wk-1', 'agent:nova');
    const log = output();
    for (const args of [
      ['--all', 'nova'], ['nova', 'extra'], ['--since', 'not a time'], ['--before', 'not a time'],
      ['--before', String(-1)], ['--priority', 'P9'], ['--result', 'bogus'],
      ['--referent', 'unknown'], ['--key', 'not a key'], ['--repo', 'not a slug'],
      ['--channel', 'Bad Channel'], ['--job', 'has space'], ['--contains', '   '],
      ['--frame', 'gemini'], ['--unknown-flag'], ['--root', 'relative/path'],
    ]) {
      expect(await cmdFleetWakes(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    // No operand, no --all and no PHM_AGENT_ID: the read has no addressee.
    expect(await cmdFleetWakes(['--root', fleetRoot])).toBe(2);
    expect(log.mock.calls).toHaveLength(0);
  });

  it('reports an unresolvable non-label ref as unknown-agent, never an empty page', async () => {
    const log = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'has space'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('unknown-agent:');
    log.mockClear();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'has space', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unknown-agent' });
  });

  it('answers the same projection the agents bus read serves', async () => {
    register('nova');
    wake('wk-parity', 'agent:nova');
    wake('wk-parity-2', 'agent:orion', 'agent:nova', NOW - 500);
    wake('wk-parity-room', 'group:ops:deploy');
    const fleet = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, 'nova', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['wakes', 'nova', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    const fleetAll = output();
    expect(await cmdFleetWakes(['--root', fleetRoot, '--all', '--json'])).toBe(0);
    const fleetAllWire = JSON.parse(String(fleetAll.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetAll.mockRestore();
    const outAll: string[] = [];
    const codeAll = await runAgentsBusUnified(['wakes', '--all', '--json', '--root', fleetRoot],
      t => outAll.push(t), () => undefined, { PHM_AGENT_ID: '' });
    expect(codeAll).toBe(0);
    expect(JSON.parse(outAll.join('\n'))).toEqual(fleetAllWire);
  });
});
