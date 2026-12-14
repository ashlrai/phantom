/**
 * `ashlr fleet chat list|read`: the fleet CLI spelling of `phm agents
 * chat list|read` — the same `readAgentChat` projection the
 * `fleet_agent_chat` and `ashlr_agent_bus_chat` MCP tools serve through
 * the one shared `bus-chat-mcp` adapter, so an agent confined to
 * `ashlr fleet` answers "what did this channel's run:/outcome: chat
 * threads say" without shelling out to `phm agents` or reaching for an
 * MCP server. The verb is a thin argv adapter: `list` takes the channel
 * filters, `read <thread>` pages one run:/outcome: thread, every flag
 * maps through `parseAgentBusChatArgs`, the page comes from
 * `readAgentBusChat` under the fleet reads' `--root` retarget, and the
 * read verdicts map to the fleet exit split — 0 for `ok`, 2 for usage
 * errors and the core `invalid` verdict, 1 for `unknown-channel`,
 * `unavailable` and `retryable`.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed into a mkdtemp root so the
 * fleet `--root` and the MCP surfaces' server-owned root resolve the
 * same store; channels, identities and posts are written through the
 * same `registerAgentIdentity`/`createAgentChannel`/`appendBusInbox`
 * mutations the chat read's own suite uses. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { cmdFleetChat } from '../src/cli/fleet-chat.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;

let home: string, fleetRoot: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-chat-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.spyOn(Date, 'now').mockImplementation(() => NOW);
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>;

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle,
      runtime: { cli: 'codex', provider: 'codex-personal', model: 'test-model' } },
      { root: fleetRoot }).status).toBe('created');
  }
};

function openChannel(name: string, createdBy: string, members: string[] = []) {
  expect(createAgentChannel({ name, createdBy, members }, { root: fleetRoot }).status).toBe('created');
}

function envelope(id: string, from: string, extra: Partial<BusEnvelope> = {}): BusEnvelope {
  return { id, from: `agent:${from}`, to: 'group:engineering:general', priority: 'P2', ttl: 10000,
    channel: 'bus', channel_ref: 'group:engineering:general', external: false, origin_bridge: 'agent-bus',
    sender: { agent_id: stableAgentId(from), vendor: 'codex-personal', human: false, team: true },
    body: { kind: 'note', thread: 'run:one', text: 'hello' }, ...extra };
}

function add(e: BusEnvelope) {
  expect(appendBusInbox(e, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

function setup() {
  register('alice', 'bob');
  openChannel('engineering', 'alice', ['bob']);
  add(envelope('a1', 'alice', { body: { kind: 'note', thread: 'run:one', text: 'alpha' } }));
  add(envelope('b1', 'bob', { body: { kind: 'note', thread: 'run:two', text: 'beta' } }));
  add(envelope('a2', 'alice', { body: { kind: 'note', thread: 'run:two', text: 'gamma' } }));
}

describe('fleet chat', () => {
  it('is registered under the fleet naming convention and --help exits 0', async () => {
    expect(resolveFleetSubcommand('chat')).toBeDefined();
    const log = output();
    expect(await cmdFleetChat(['--help'])).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain('Usage: ashlr fleet chat list');
  });

  it('list answers the thread index and participant roster', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['list', '--channel', 'engineering', '--root', fleetRoot])).toBe(0);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('Agent chat engineering:');
    expect(text).toContain('thread run:one');
    expect(text).toContain('thread run:two');
    expect(text).toContain('alice');
    expect(text).toContain('bob');
  });

  it('read <thread> pages one run:/outcome: thread', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--root', fleetRoot])).toBe(0);
    const text = String(log.mock.calls.at(-1)?.[0]);
    expect(text).toContain('beta');
    expect(text).toContain('gamma');
    expect(text).not.toContain('alpha');
  });

  it('unknown channel answers unknown-channel with exit 1', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['list', '--channel', 'nowhere', '--json', '--root', fleetRoot])).toBe(1);
    expect(lastJson(log)['status']).toBe('unknown-channel');
    expect(lastJson(log)['channel']).toBe('nowhere');
  });

  it.each([
    ['missing sub-verb', ['--channel', 'engineering']],
    ['missing thread', ['read', '--channel', 'engineering']],
    ['missing channel', ['list', '--root', fleetRoot]],
    ['flag as thread', ['read', '--channel', 'engineering', '--root', fleetRoot]],
    ['extra positional', ['list', 'stray', '--channel', 'engineering', '--root', fleetRoot]],
    ['unknown flag', ['list', '--channel', 'engineering', '--bogus', 'x', '--root', fleetRoot]],
    ['duplicate flag', ['list', '--channel', 'engineering', '--channel', 'engineering', '--root', fleetRoot]],
    ['bad limit', ['read', 'run:two', '--channel', 'engineering', '--limit', '0', '--root', fleetRoot]],
    ['bad thread grammar', ['read', 'bogus', '--channel', 'engineering', '--root', fleetRoot]],
    ['bad frame', ['list', '--channel', 'engineering', '--frame', 'not-a-cli', '--root', fleetRoot]],
    ['relative root', ['list', '--channel', 'engineering', '--root', 'relative/path']],
  ])('usage errors exit 2: %s', async (_name, argv) => {
    setup();
    output();
    expect(await cmdFleetChat([...argv])).toBe(2);
  });

  it('--json prints the agent-chat.v1 page doc', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--json', '--root', fleetRoot])).toBe(0);
    const page = lastJson(log);
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('engineering');
    expect(page['schema']).toBe('agent-chat.v1');
    const messages = page['messages'] as { id: string }[];
    expect(messages.map(m => m.id)).toEqual(['b1', 'a2']);
  });

  it('--frame prints one bounded untrusted block; --json carries it as framed', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--frame', 'claude', '--root', fleetRoot])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS CHAT');
    expect(framed).toContain('END UNTRUSTED AGENT BUS CHAT');
    expect(framed).toContain('beta');
    const log2 = output();
    expect(await cmdFleetChat(['list', '--channel', 'engineering', '--frame', 'codex', '--json', '--root', fleetRoot])).toBe(0);
    const page = lastJson(log2);
    expect(typeof page['framed']).toBe('string');
    expect(String(page['framed'])).toContain('BEGIN UNTRUSTED AGENT BUS CHAT');
  });

  it('paging reports matched/omitted and resumes at nextCursor', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--limit', '1', '--json', '--root', fleetRoot])).toBe(0);
    const first = lastJson(log);
    expect((first['messages'] as unknown[]).length).toBe(1);
    expect(first['hasMore']).toBe(true);
    expect(first['matched']).toBe(2);
    expect(first['omitted']).toBe(1);
    const log2 = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--limit', '1',
      '--after', String(first['nextCursor']), '--json', '--root', fleetRoot])).toBe(0);
    const second = lastJson(log2);
    expect((second['messages'] as { id: string }[]).map(m => m.id)).toEqual(['a2']);
    expect(second['hasMore']).toBe(false);
  });

  it('shared filters narrow the page identically to the agents spelling', async () => {
    setup();
    const log = output();
    expect(await cmdFleetChat(['read', 'run:two', '--channel', 'engineering', '--from', 'bob',
      '--contains', 'beta', '--json', '--root', fleetRoot])).toBe(0);
    const page = lastJson(log);
    expect((page['messages'] as { id: string }[]).map(m => m.id)).toEqual(['b1']);
    expect(page['matched']).toBe(1);
    const log2 = output();
    expect(await cmdFleetChat(['list', '--channel', 'engineering', '--from', 'bob', '--json', '--root', fleetRoot])).toBe(0);
    const list = lastJson(log2);
    expect((list['threads'] as { id: string }[]).map(t => t.id)).toEqual(['run:two']);
  });

  it('--root retargets the store the read answers from', async () => {
    setup();
    const empty = mkdtempSync(join(tmpdir(), 'fleet-chat-empty-'));
    try {
      const log = output();
      expect(await cmdFleetChat(['list', '--channel', 'engineering', '--json', '--root', join(empty, 'fleet')])).toBe(1);
      // The retargeted root holds no registry channel, so the read answers
      // unknown-channel — proof it did not fall back to the populated store.
      expect(lastJson(log)['status']).toBe('unknown-channel');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
