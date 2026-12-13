import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity, createAgentChannel, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { readAgentChat } from '../src/core/agents/chat.js';
import { runAgentsChat } from '../src/cli/agents-chat.js';
import { cmdFleetAgentChat } from '../src/cli/fleet-agent-chat.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

// The read stamps asOf from the wall clock while every test envelope lands
// at receivedAt 1000 with a 10 s TTL, so the mocked clock must stay inside
// the live window — the same isolation fleet-channel-presence applies.
const NOW = 5_000;

let base: string, fleetRoot: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'fleet-agent-chat-'));
  fleetRoot = join(base, 'fleet');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(base, { recursive: true, force: true });
});

const options = () => ({ root: fleetRoot, now: () => 1_000 });

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle,
      runtime: { cli: 'codex', provider: 'codex-personal', model: 'test-model' } }, options()).status).toBe('created');
  }
};

const channel = (name: string, createdBy: string, members: string[] = []) => {
  expect(createAgentChannel({ name, createdBy, members }, options()).status).toBe('created');
};

const envelope = (id: string, extra: Partial<BusEnvelope> = {}): BusEnvelope => ({
  id, from: 'agent:alice', to: 'group:engineering:general', priority: 'P2', ttl: 10_000,
  channel: 'bus', channel_ref: 'group:engineering:general', external: false, origin_bridge: 'agent-bus',
  sender: { agent_id: stableAgentId('alice'), vendor: 'codex-personal', human: false, team: true },
  body: { kind: 'note', thread: 'run:one', text: 'hello' }, ...extra,
});

const add = (e: BusEnvelope, at = 1_000) => {
  expect(appendBusInbox(e, { root: fleetRoot, now: () => at }).status).toBe('posted');
};

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errOutput = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

const seed = () => {
  register('alice', 'bob', 'outsider');
  channel('engineering', 'alice', ['bob']);
  add(envelope('a'));
  add(envelope('b', { body: { kind: 'context', thread: 'outcome:two', text: 'context' } }));
};

describe('fleet agent-chat', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('agent-chat')).toEqual({
      module: './fleet-agent-chat.js', exportName: 'cmdFleetAgentChat' });
  });

  it('answers honest verdicts for unknown channels and refused reads', async () => {
    seed();
    const log = output();
    expect(await cmdFleetAgentChat(['list', '--channel', 'ops', '--root', fleetRoot])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toBe('Agent chat: unknown channel.');
    log.mockClear();
    expect(await cmdFleetAgentChat(['list', '--channel', 'ops', '--root', fleetRoot, '--json'])).toBe(1);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({ status: 'unknown-channel' });
    log.mockClear();
    // A malformed channel, thread or cursor is the read's own invalid verdict.
    for (const args of [
      ['list', '--channel', 'bad name'],
      ['read', 'other', '--channel', 'engineering'],
      ['read', 'run:one', '--channel', 'engineering', '--after', '99'],
    ]) {
      expect(await cmdFleetAgentChat([...args, '--root', fleetRoot]), args.join(' ')).toBe(2);
      expect(String(log.mock.calls.at(-1)?.[0])).toBe('Agent chat: invalid query.');
      log.mockClear();
    }
    log.mockRestore();
  });

  it('lists the participant roster and thread index with honest empty messages', async () => {
    seed();
    const log = output();
    expect(await cmdFleetAgentChat(['list', '--channel', 'engineering', '--root', fleetRoot])).toBe(0);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('Agent chat engineering: 2 threads, 0 messages this page, live retained only');
    expect(text).toContain('participant ');
    expect(text).toContain('engine=test-model');
    expect(text).toContain('thread outcome:two · 1 message · last cursor');
    expect(text).toContain('thread run:one · 1 message · last cursor');
    expect(text).not.toContain('  messages:');
    log.mockClear();
    expect(await cmdFleetAgentChat(['list', '--channel', 'engineering', '--root', fleetRoot, '--json'])).toBe(0);
    const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(page).toMatchObject({ status: 'ok', schema: 'agent-chat.v1', channel: 'engineering',
      asOf: NOW, skipped: 0, retention: 'live-retained-only' });
    expect(page['messages']).toEqual([]);
    expect((page['threads'] as { id: string }[]).map(t => t.id)).toEqual(['outcome:two', 'run:one']);
    expect((page['participants'] as unknown[]).length).toBe(2);
    log.mockRestore();
  });

  it('pages one thread by cursor with matched/omitted honesty', async () => {
    register('alice', 'bob');
    channel('engineering', 'alice', ['bob']);
    add(envelope('a'));
    add(envelope('b'));
    add(envelope('c'));
    const log = output();
    expect(await cmdFleetAgentChat(['read', 'run:one', '--channel', 'engineering',
      '--limit', '2', '--root', fleetRoot, '--json'])).toBe(0);
    const first = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      messages: { id: string }[]; hasMore: boolean; nextCursor: number; matched: number; omitted: number };
    expect(first.messages.map(m => m.id)).toEqual(['a', 'b']);
    expect(first).toMatchObject({ hasMore: true, matched: 3, omitted: 1 });
    log.mockClear();
    expect(await cmdFleetAgentChat(['read', 'run:one', '--channel', 'engineering',
      '--after', String(first.nextCursor), '--root', fleetRoot, '--json'])).toBe(0);
    const second = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      messages: { id: string; text: string }[]; hasMore: boolean };
    expect(second.messages.map(m => m.id)).toEqual(['c']);
    expect(second.hasMore).toBe(false);
    log.mockRestore();
  });

  it('scopes the index and the page through the shared filter grammar', async () => {
    register('alice', 'bob');
    channel('engineering', 'alice', ['bob']);
    const bob = { from: 'agent:bob',
      sender: { agent_id: stableAgentId('bob'), vendor: 'codex-personal', human: false, team: true } };
    const room = (topic: string) => ({ to: `group:engineering:${topic}`, channel_ref: `group:engineering:${topic}` });
    add(envelope('a1', { body: { kind: 'note', thread: 'run:one', text: 'alpha deploy' } }));
    add(envelope('b1', { ...bob, priority: 'P0',
      body: { kind: 'note', thread: 'run:two', text: 'beta fix', inReplyTo: 'a1' } }));
    add(envelope('s1', { ...room('standup'), body: { kind: 'note', thread: 'run:three', text: 'sync' } }));
    // g1 cites bob's retained b1, so --with bob keeps it as the peer's side
    // of the exchange even though alice authored the reply.
    add(envelope('g1', { body: { kind: 'note', thread: 'run:three', text: 'answer', inReplyTo: 'b1' } }), 2_000);
    const ids = async (args: string[]) => {
      const log = output();
      expect(await cmdFleetAgentChat([...args, '--root', fleetRoot, '--json'])).toBe(0);
      const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        threads: { id: string; messageCount: number }[];
        messages: { id: string }[] };
      log.mockRestore();
      return page;
    };
    // --topic keeps one room: run:three's standup row drops, the general answer stays.
    const topic = await ids(['list', '--channel', 'engineering', '--topic', 'general']);
    expect(topic.threads.map(t => t.id).sort()).toEqual(['run:one', 'run:three', 'run:two']);
    const standup = await ids(['list', '--channel', 'engineering', '--topic', 'standup']);
    expect(standup.threads.map(t => t.id)).toEqual(['run:three']);
    // --from matches sender labels; the thread index scopes the same way.
    const from = await ids(['list', '--channel', 'engineering', '--from', 'bob']);
    expect(from.threads.map(t => t.id)).toEqual(['run:two']);
    // --priority keeps one band; --contains the scrubbed summary.
    const urgent = await ids(['read', 'run:two', '--channel', 'engineering', '--priority', 'P0']);
    expect(urgent.messages.map(m => m.id)).toEqual(['b1']);
    const quiet = await ids(['read', 'run:one', '--channel', 'engineering', '--priority', 'P0']);
    expect(quiet.messages).toEqual([]);
    const found = await ids(['read', 'run:one', '--channel', 'engineering', '--contains', 'ALPHA DEPLOY']);
    expect(found.messages.map(m => m.id)).toEqual(['a1']);
    // --with keeps the peer's side of the exchange across topics.
    const exchange = await ids(['read', 'run:three', '--channel', 'engineering', '--with', 'bob']);
    expect(exchange.messages.map(m => m.id)).toEqual(['g1']);
    // --id and --in-reply-to cite exact envelopes.
    const cited = await ids(['read', 'run:two', '--channel', 'engineering', '--in-reply-to', 'a1']);
    expect(cited.messages.map(m => m.id)).toEqual(['b1']);
    // --since/--before bound the [since,before) receivedAt window.
    const recent = await ids(['read', 'run:three', '--channel', 'engineering', '--since', '1500']);
    expect(recent.messages.map(m => m.id)).toEqual(['g1']);
    const old = await ids(['read', 'run:three', '--channel', 'engineering', '--before', '1500']);
    expect(old.messages.map(m => m.id)).toEqual(['s1']);
  });

  it('frames the transcript as one bounded untrusted block under the shared markers', async () => {
    seed();
    const log = output();
    expect(await cmdFleetAgentChat(['read', 'run:one', '--channel', 'engineering',
      '--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CHAT');
    expect(framed).toContain('Agent chat engineering:');
    expect(framed).toContain('hello');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CHAT');
    log.mockClear();
    expect(await cmdFleetAgentChat(['list', '--channel', 'engineering',
      '--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { status: string; framed?: string };
    expect(wire.status).toBe('ok');
    expect(wire.framed).toContain('BEGIN UNTRUSTED AGENT BUS CHAT');
    // A refused read frames its own state line, never an invented page.
    log.mockClear();
    expect(await cmdFleetAgentChat(['list', '--channel', 'ops',
      '--root', fleetRoot, '--frame', 'claude'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Agent chat: unknown channel.');
    log.mockRestore();
  });

  it('prints the same page the phm agents chat spelling serves', async () => {
    seed();
    const log = output();
    expect(await cmdFleetAgentChat(['read', 'run:one', '--channel', 'engineering', '--root', fleetRoot, '--json'])).toBe(0);
    const fleetWire = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    log.mockRestore();
    const out: string[] = [];
    const code = runAgentsChat(['read', 'run:one', '--channel', 'engineering', '--json'],
      s => out.push(s), () => {}, q => readAgentChat(q, { root: fleetRoot }));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual(fleetWire);
  });

  it('refuses malformed flags and missing operands as usage errors', async () => {
    seed();
    const log = output();
    const err = errOutput();
    for (const args of [
      [], ['bogus', '--channel', 'engineering'],
      ['list', 'run:one', '--channel', 'engineering'],
      ['read', '--channel', 'engineering'],
      ['read', 'run:one', 'run:two', '--channel', 'engineering'],
      ['list'], ['list', '--channel'], ['list', '--channel', '--json'],
      ['list', '--channel', 'engineering', '--channel', 'ops'],
      ['list', '--channel', 'engineering', '--bogus', 'x'],
      ['list', '--channel', 'engineering', '--priority', 'P9'],
      ['list', '--channel', 'engineering', '--since', 'bogus'],
      ['list', '--channel', 'engineering', '--before', 'not-a-date'],
      ['list', '--channel', 'engineering', '--after', 'x'],
      ['list', '--channel', 'engineering', '--limit', '1.5'],
      ['list', '--channel', 'engineering', '--root', 'relative/path'],
      ['list', '--channel', 'engineering', '--frame', 'gemini'],
      ['list', '--channel', 'engineering', '--json', '--json'],
      ['list', '--channel', 'engineering', '--topic'],
      ['read', '--channel', 'engineering', 'run:one', '--contains'],
    ]) {
      expect(await cmdFleetAgentChat([...args, '--root', fleetRoot]), args.join(' ')).toBe(2);
    }
    // --help/-h anywhere prints usage and exits 0 without acting.
    expect(await cmdFleetAgentChat(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet agent-chat');
    expect(await cmdFleetAgentChat(['list', '--help'])).toBe(0);
    log.mockRestore();
    err.mockRestore();
  });
});
