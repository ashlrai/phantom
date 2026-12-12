import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { cmdFleetConversations } from '../src/cli/fleet-conversations.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { runAgentsConversationsCli } from '../src/cli/agents-conversations.js';

const T0 = Date.UTC(2026, 10, 18, 12, 0, 0), MIN = 60_000, NOW = T0 + 30 * MIN;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-conversations-'));
  fleetRoot = join(base, 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const post = (at: number, id: string, from: string, to: string, body: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  expect(appendBusInbox({ id, from, to, priority: 'P2', ttl: 86_400_000, body, ...extra },
    { root: fleetRoot, now: () => at }).status).toBe('posted');
};

/** Two reply-chained threads: m1/m2 answered between leader and claude, m3 waiting on zai. */
const seed = () => {
  post(T0, 'm1', 'leader', 'claude', { text: 'can you look at the build?' });
  post(T0 + MIN, 'm2', 'claude', 'leader', { text: 'yes', replyTo: 'm1' });
  post(T0 + 2 * MIN, 'm3', 'grok', 'zai', { text: 'need the docs?' });
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errOutput = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

describe('fleet conversations', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('conversations')).toEqual({
      module: './fleet-conversations.js', exportName: 'cmdFleetConversations' });
  });

  it('reads an honest empty page on a missing store', async () => {
    const log = output();
    expect(await cmdFleetConversations(['--root', fleetRoot])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('No agent conversations.');
    log.mockClear();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(page).toMatchObject({ schema: 'agents.conversations.v1', source: 'missing',
      conversations: [], matched: 0, omitted: 0, waiting: 0, skipped: 0 });
    log.mockRestore();
  });

  it('answers unavailable with null counts when the store cannot be read', async () => {
    // A regular file where the fleet root should be is no directory the bus
    // can scan — the read reports unavailable, never an invented empty list.
    const fileRoot = join(base, 'not-a-dir');
    writeFileSync(fileRoot, 'x');
    const log = output();
    expect(await cmdFleetConversations(['--root', fileRoot, '--json'])).toBe(1);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(page).toMatchObject({ schema: 'agents.conversations.v1', source: 'unavailable',
      conversations: null, matched: null, omitted: null, waiting: null });
    log.mockRestore();
  });

  it('rolls the bus up into threads with states, filters and honest counts', async () => {
    seed();
    const log = output();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      source: string; conversations: { id: string; state: string; messageCount: number }[];
      matched: number; omitted: number; waiting: number; skipped: number;
    };
    expect(page.source).toBe('available');
    expect(page.matched).toBe(2);
    expect(page.omitted).toBe(0);
    expect(page.waiting).toBe(1);
    expect(page.skipped).toBe(0);
    const threads = Object.fromEntries(page.conversations.map(c => [c.id, c]));
    expect(threads['m1']).toMatchObject({ state: 'answered', messageCount: 2 });
    expect(threads['m3']).toMatchObject({ state: 'waiting', messageCount: 1 });
    log.mockClear();
    // --waiting keeps only the unanswered ask; --agent narrows by identity.
    expect(await cmdFleetConversations(['--root', fleetRoot, '--waiting', '--json'])).toBe(0);
    const waiting = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { conversations: { id: string }[] };
    expect(waiting.conversations.map(c => c.id)).toEqual(['m3']);
    log.mockClear();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--agent', 'claude', '--json'])).toBe(0);
    const mine = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { conversations: { id: string }[] };
    expect(mine.conversations.map(c => c.id)).toEqual(['m1']);
    log.mockClear();
    // --limit pages with matched/omitted still reporting the filtered total.
    expect(await cmdFleetConversations(['--root', fleetRoot, '--limit', '1', '--json'])).toBe(0);
    const paged = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as
      { conversations: unknown[]; matched: number; omitted: number };
    expect(paged.conversations).toHaveLength(1);
    expect(paged.matched).toBe(2);
    expect(paged.omitted).toBe(1);
    log.mockRestore();
  });

  it('prints the same thread lines the agents conversations read renders', async () => {
    seed();
    const log = output();
    expect(await cmdFleetConversations(['--root', fleetRoot])).toBe(0);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('2 conversations, 1 waiting for a reply.');
    expect(text).toContain('answered');
    expect(text).toContain('waiting for reply');
    log.mockRestore();
  });

  it('frames the rollup as one bounded untrusted block under the shared markers', async () => {
    seed();
    const log = output();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CONVERSATIONS');
    expect(framed).toContain('need the docs?');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CONVERSATIONS');
    log.mockClear();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { source: string; framed?: string };
    expect(wire.source).toBe('available');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS CONVERSATIONS');
    log.mockRestore();
  });

  it('refuses malformed flags and bad grammar as usage errors', async () => {
    const log = output(); errOutput();
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--agent'], ['--state', 'bogus'],
      ['--kind', 'bogus'], ['--priority', 'P9'], ['--result', 'bogus'],
      ['--key', 'not-a-key'], ['--repo', 'not a repo'], ['--channel', 'Bad Name'],
      ['--topic', 'Bad Name'], ['--limit', '0'], ['--limit', '1025'], ['--limit', 'x'],
      ['--since', 'never'], ['--before', 'never'], ['--with', 'peer'],
      ['--job', 'has space'], ['--id', 'has space'], ['--contains', '   '],
      ['--frame', 'gemini'], ['--json', '--json'],
      ['--waiting', '--waiting'], ['--agent', 'a', '--agent', 'b'],
      ['--root=/x', '--root', '/y'],
    ]) {
      expect(await cmdFleetConversations(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    // --root retargets but must be absolute — a relative path is a usage error.
    expect(await cmdFleetConversations(['--root', 'relative/path'])).toBe(2);
    // --help/-h anywhere prints usage and exits 0 without acting.
    expect(await cmdFleetConversations(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet conversations');
    log.mockRestore();
  });

  it('answers the same projection the agents conversations read serves', async () => {
    seed();
    const log = output();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    log.mockClear();
    expect(await cmdFleetConversations(['--root', fleetRoot, '--waiting', '--agent', 'zai', '--json'])).toBe(0);
    const fleetFiltered = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    log.mockRestore();
    const out: string[] = [], err: string[] = [];
    // The agents spelling takes the fleet root through its options bag, not
    // argv — the same read either way, so the wires must be byte-identical.
    const code = await runAgentsConversationsCli(['--json'],
      t => out.push(t), t => err.push(t), { root: fleetRoot, now: () => NOW });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
    const outFiltered: string[] = [];
    const codeFiltered = await runAgentsConversationsCli(['--waiting', '--agent', 'zai', '--json'],
      t => outFiltered.push(t), () => undefined, { root: fleetRoot, now: () => NOW });
    expect(codeFiltered).toBe(0);
    expect(JSON.parse(outFiltered.join('\n'))).toEqual(fleetFiltered);
  });
});
