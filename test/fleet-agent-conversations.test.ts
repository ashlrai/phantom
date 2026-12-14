import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { sendDirectMessage } from '../src/core/agents/bus-unified.js';
import { cmdFleetAgentConversations } from '../src/cli/fleet-agent-conversations.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsConversationsCli } from '../src/cli/agents-conversations.js';

const NOW = 1_800_000_000_000;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-agent-conversations-'));
  fleetRoot = join(base, 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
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

interface Wire {
  schema: string; source: string;
  conversations: { id: string; state: string; stateText: string; messageCount: number;
    participants: { name: string }[]; waiting: { on: string } | null }[] | null;
  matched: number | null; omitted: number | null; waiting: number | null; skipped: number;
}

const read = async (log: ReturnType<typeof output>, args: string[]) => {
  log.mockClear();
  const code = await cmdFleetAgentConversations(['--root', fleetRoot, ...args, '--json']);
  return { code, wire: JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Wire };
};

describe('fleet agent-conversations', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('agent-conversations')).toEqual({ module: './fleet-agent-conversations.js', exportName: 'cmdFleetAgentConversations' });
  });

  it('answers an honest empty list on a verified-missing store', async () => {
    const log = output();
    const { code, wire } = await read(log, []);
    expect(code).toBe(0);
    expect(wire).toMatchObject({ schema: 'agents.conversations.v1', source: 'missing',
      conversations: [], matched: 0, omitted: 0, waiting: 0, skipped: 0 });
  });

  it('groups agent-to-agent mail into threads with honest states and counts', async () => {
    register('atlas', 'nova', 'orion', 'grok', 'zai');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'build ok?', id: 'dm-ask' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'yes, shipping', id: 'dm-reply', replyTo: 'dm-ask' }, seed());
    await sendDirectMessage({ from: 'grok', to: 'zai', text: 'can you review?', id: 'dm-wait' }, seed());
    await sendDirectMessage({ from: 'atlas', to: 'atlas', text: 'note to self', id: 'dm-self' }, seed());
    const log = output();
    const { code, wire } = await read(log, []);
    expect(code).toBe(0);
    expect(wire.source).toBe('available');
    // The self-note never enters the agent-to-agent projection.
    const threads = wire.conversations!;
    expect(threads).toHaveLength(2);
    const answered = threads.find(c => c.id === 'dm-ask')!;
    expect(answered).toMatchObject({ state: 'answered', messageCount: 2, waiting: null });
    expect(answered.participants.map(p => p.name).sort()).toEqual(['atlas', 'nova']);
    const waiting = threads.find(c => c.id === 'dm-wait')!;
    expect(waiting).toMatchObject({ state: 'waiting', waiting: { on: 'zai' } });
    expect(wire.waiting).toBe(1);
    expect(wire.matched).toBe(2);
    expect(wire.omitted).toBe(0);
    expect(wire.skipped).toBe(0);
  });

  it('narrows through the shared filters and pages with matched/omitted', async () => {
    register('atlas', 'nova', 'grok', 'zai');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'alpha ask?', id: 't-a1' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'alpha reply', id: 't-a2', replyTo: 't-a1' }, seed());
    await sendDirectMessage({ from: 'grok', to: 'zai', text: 'beta ask?', id: 't-b1' }, seed());
    const log = output();
    const ids = (wire: Wire) => (wire.conversations ?? []).map(c => c.id);
    // --agent keeps threads the identity is in, either direction.
    expect(ids((await read(log, ['--agent', 'agent:nova'])).wire)).toEqual(['t-a1']);
    expect(ids((await read(log, ['--agent', 'atlas'])).wire)).toEqual(['t-a1']);
    // --waiting keeps only unanswered asks; --state answered the complement.
    expect(ids((await read(log, ['--waiting'])).wire)).toEqual(['t-b1']);
    expect(ids((await read(log, ['--state', 'answered'])).wire)).toEqual(['t-a1']);
    // --contains matches a member's scrubbed subject.
    expect(ids((await read(log, ['--contains', 'ALPHA'])).wire)).toEqual(['t-a1']);
    // --with narrows --agent to the two-way exchange; without --agent it is a usage error.
    expect(ids((await read(log, ['--agent', 'atlas', '--with', 'nova'])).wire)).toEqual(['t-a1']);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await cmdFleetAgentConversations(['--root', fleetRoot, '--with', 'nova'])).toBe(2);
    err.mockRestore();
    // --limit caps the page while matched still reports the filtered total.
    const paged = await read(log, ['--limit', '1']);
    expect(paged.wire.conversations).toHaveLength(1);
    expect(paged.wire.matched).toBe(2);
    expect(paged.wire.omitted).toBe(1);
  });

  it('prints the shared human lines and the bounded untrusted frame', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'frame me?', id: 'dm-frame' }, seed());
    const log = output();
    expect(await cmdFleetAgentConversations(['--root', fleetRoot])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('frame me?');
    expect(text).toContain('waiting');
    log.mockClear();
    expect(await cmdFleetAgentConversations(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CONVERSATIONS');
    expect(framed).toContain('frame me?');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CONVERSATIONS');
    log.mockClear();
    expect(await cmdFleetAgentConversations(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Wire & { framed?: string };
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS CONVERSATIONS');
  });

  it('refuses malformed flags as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['--state', 'bogus'], ['--kind', 'bogus'], ['--result', 'bogus'],
      ['--priority', 'P9'], ['--key', 'not a key'], ['--repo', 'not a slug'],
      ['--channel', 'Bad Channel'], ['--since', 'not a time'], ['--before', 'not a time'],
      ['--limit', '0'], ['--limit', '1025'], ['--limit', 'abc'],
      ['--frame', 'gemini'], ['--unknown-flag'],
      ['--json', '--json'], ['--waiting', '--waiting'],
      ['--job', 'has space'], ['--contains', '   '],
      ['positional'],
    ]) {
      expect(await cmdFleetAgentConversations(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(await cmdFleetAgentConversations(['--root', 'relative/path'])).toBe(2);
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports an unreadable store as unavailable with null counts, exit 1', async () => {
    const dir = join(fleetRoot, 'bus-inbox');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'messages.json'), '{not json', { mode: 0o600 });
    const log = output();
    const { code, wire } = await read(log, []);
    expect(code).toBe(1);
    expect(wire.source).toBe('unavailable');
    expect(wire.conversations).toBeNull();
    expect(wire.matched).toBeNull();
    expect(wire.waiting).toBeNull();
  });

  it('answers the same projection the agents conversations spelling serves', async () => {
    register('atlas', 'nova');
    await sendDirectMessage({ from: 'atlas', to: 'nova', text: 'parity ask?', id: 'dm-parity' }, seed());
    await sendDirectMessage({ from: 'nova', to: 'atlas', text: 'parity reply', id: 'dm-parity-r', replyTo: 'dm-parity' }, seed());
    const fleet = output();
    const { wire: fleetWire } = await read(fleet, ['--contains', 'parity']);
    fleet.mockRestore();
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsConversationsCli(['--contains', 'parity', '--json'],
      t => out.push(t), t => err.push(t), { root: fleetRoot });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
  });
});
