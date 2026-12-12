import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import {
  postChannelMessage, sendDirectMessage, sendHandoff,
} from '../src/core/agents/bus-unified.js';
import { cmdFleetAgentInbox } from '../src/cli/fleet-agent-inbox.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string, runsRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-agent-inbox-'));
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

const ids = (page: { messages: { envelope: { id: string } }[] }) =>
  page.messages.map(m => m.envelope.id);

describe('fleet agent-inbox', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('agent-inbox')).toEqual({ module: './fleet-agent-inbox.js', exportName: 'cmdFleetAgentInbox' });
  });

  it('answers an honest empty page on a verified-missing store', async () => {
    register('nova');
    const log = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova'])).toBe(0);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toBe('nextCursor 0');
    log.mockClear();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--json'])).toBe(0);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
      status: 'ok', agent: 'nova', messages: [], nextCursor: 0, skipped: 0 });
  });

  it('pages addressed mail by kind with priority band then arrival order', async () => {
    register('atlas', 'nova', 'orion');
    createAgentChannel({ name: 'release', createdBy: 'atlas', members: ['nova', 'orion'] }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm one', id: 'dm-1' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm urgent', id: 'dm-p0', priority: 'P0' }, seed());
    await postChannelMessage({ from: 'orion', channel: 'release', text: 'channel post', id: 'ch-1' }, seed());
    await sendHandoff({ from: 'atlas', to: 'nova', taskId: 'RQ-HO-1', prompt: 'take this', id: 'ho-1' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'not for nova', id: 'dm-out' }, seed());
    const log = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      status: string; agent: string; messages: { envelope: { id: string }; kind: string; priority: string }[];
      nextCursor: number; skipped: number };
    expect(page.status).toBe('ok');
    expect(page.agent).toBe('nova');
    // Priority band first (P0 wake, then the P1 handoff), P2 mail in arrival order.
    expect(ids(page)).toEqual(['dm-p0', 'ho-1', 'dm-1', 'ch-1']);
    expect(page.messages.map(m => m.kind)).toEqual(['dm', 'handoff', 'dm', 'channel']);
    expect(page.messages.map(m => m.priority)).toEqual(['P0', 'P1', 'P2', 'P2']);
    expect(page.nextCursor).toBeGreaterThan(0);
    expect(page.skipped).toBe(0);
  });

  it('falls back to PHM_AGENT_ID when no agent operand is given', async () => {
    register('nova', 'atlas');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'dm-self' }, seed());
    vi.stubEnv('PHM_AGENT_ID', 'nova');
    const log = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { agent: string; messages: { envelope: { id: string } }[] };
    expect(page.agent).toBe('nova');
    expect(ids(page)).toEqual(['dm-self']);
  });

  it('resolves agent:, id and alias refs to the same inbox', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'dm-ref' }, seed());
    const log = output();
    for (const ref of ['agent:nova', stableAgentId('nova'), 'nova']) {
      log.mockClear();
      expect(await cmdFleetAgentInbox(['--root', fleetRoot, ref, '--json'])).toBe(0);
      const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { agent: string; messages: { envelope: { id: string } }[] };
      expect(page.agent).toBe('nova');
      expect(ids(page)).toEqual(['dm-ref']);
    }
  });

  it('narrows through the shared inbox filters and resumes on nextCursor', async () => {
    register('atlas', 'nova', 'orion');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'alpha note', thread: 'rq-1', id: 'dm-a' }, seed());
    await sendDirectMessage({ from: 'orion', to: 'nova', text: 'beta note', id: 'dm-b' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'gamma', id: 'dm-c', priority: 'P0' }, seed());
    const log = output();
    const read = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', ...args, '--json'])).toBe(0);
      return JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        messages: { envelope: { id: string }; kind: string }[]; matched?: number; omitted?: number; nextCursor: number };
    };
    // Priority band first: P0 gamma leads, then P2 arrivals in cursor order.
    expect(ids(await read([]))).toEqual(['dm-c', 'dm-a', 'dm-b']);
    expect(ids(await read(['--kind', 'dm']))).toEqual(['dm-c', 'dm-a', 'dm-b']);
    expect(ids(await read(['--from', 'agent:atlas']))).toEqual(['dm-c', 'dm-a']);
    expect(ids(await read(['--exclude-from', 'agent:atlas']))).toEqual(['dm-b']);
    expect(ids(await read(['--with', 'agent:atlas']))).toEqual(['dm-c', 'dm-a']);
    expect(ids(await read(['--contains', 'alpha']))).toEqual(['dm-a']);
    expect(ids(await read(['--id', 'dm-b']))).toEqual(['dm-b']);
    expect(ids(await read(['--thread', 'rq-1']))).toEqual(['dm-a']);
    expect(ids(await read(['--priority', 'P0']))).toEqual(['dm-c']);
    // --matched counts every accepted row across the scan; the shown page
    // still caps at --limit and omitted carries the honest remainder.
    const counted = await read(['--matched', '--limit', '2']);
    expect(counted.matched).toBe(3);
    expect(counted.omitted).toBe(1);
    expect(counted.messages).toHaveLength(2);
    // Paging collects in cursor order up to --limit, then sorts priority
    // band first: the first page holds the earliest arrival, the resume
    // page re-sorts so the P0 row still leads what remains.
    const first = await read(['--limit', '1']);
    expect(ids(first)).toEqual(['dm-a']);
    const rest = await read(['--after', String(first.nextCursor)]);
    expect(ids(rest)).toEqual(['dm-c', 'dm-b']);
  });

  it('prints the shared human lines and the bounded untrusted frame', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'hello inbox', id: 'dm-frame' }, seed());
    const log = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('dm-frame');
    expect(text).toContain('from atlas');
    expect(text).toContain('nextCursor');
    log.mockClear();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(framed).toContain('dm-frame');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    log.mockClear();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags and missing addressees as usage errors', async () => {
    register('nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'dm', id: 'dm-1' }, seed());
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['nova', 'extra'], ['--priority', 'P9'], ['--kind', 'bogus'], ['--result', 'bogus'],
      ['--key', 'not a key'], ['--repo', 'not a slug'], ['--since', 'not a time'],
      ['--before', 'not a time'], ['--after', '-1'], ['--limit', 'abc'],
      ['--frame', 'gemini'], ['--unknown-flag'], ['--root', 'relative/path'],
      ['--matched', '--matched'], ['--json', '--json'],
    ]) {
      expect(await cmdFleetAgentInbox(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    // No operand and no PHM_AGENT_ID: the read has no addressee.
    expect(await cmdFleetAgentInbox(['--root', fleetRoot])).toBe(2);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports core-invalid filters as exit 2 and unknown agents as exit 1', async () => {
    register('nova');
    const log = output();
    // --limit 0 passes the CLI integer check; the core read's own range
    // verdict is 'invalid' — the fleet spelling maps it to exit 2.
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--limit', '0'])).toBe(2);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('invalid:');
    log.mockClear();
    // A ref that resolves to no registered identity is unknown-agent, never
    // an invented empty page — exit 1 like every other non-ok page.
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'agent:ghost'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('unknown-agent:');
    log.mockClear();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'agent:ghost', '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({ status: 'unknown-agent' });
  });

  it('answers the same page the agents bus read serves', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'parity dm', id: 'dm-parity' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'parity out', id: 'dm-parity-out' }, seed());
    const fleet = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(fleet.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified(['inbox', 'nova', '--json', '--root', fleetRoot],
      t => out.push(t), t => err.push(t), { PHM_AGENT_ID: '' });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    const fleetFiltered = output();
    expect(await cmdFleetAgentInbox(['--root', fleetRoot, 'nova', '--kind', 'dm', '--matched', '--json'])).toBe(0);
    const fleetFilteredWire = JSON.parse(String(fleetFiltered.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    fleetFiltered.mockRestore();
    const outFiltered: string[] = [];
    const codeFiltered = await runAgentsBusUnified(['inbox', 'nova', '--kind', 'dm', '--matched', '--json', '--root', fleetRoot],
      t => outFiltered.push(t), () => undefined, { PHM_AGENT_ID: '' });
    expect(codeFiltered).toBe(0);
    expect(JSON.parse(outFiltered.join('\n'))).toEqual(fleetFilteredWire);
  });
});
