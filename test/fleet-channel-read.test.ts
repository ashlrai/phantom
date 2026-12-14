/**
 * `ashlr fleet channel-read <channel>`: the fleet CLI spelling of the
 * registered agent-bus channel transcript page — the same
 * `readAgentChannel` projection `phm agents bus channel read <name>`,
 * `fleet_bus_channel` and `ashlr_agent_bus_channel` serve through the one
 * shared `bus-channel-mcp` adapter, so an agent confined to `ashlr fleet`
 * reads "what did this registered channel say" across every topic under
 * `group:<channel>:*` without shelling out to `phm agents` or reaching
 * for an MCP server. The verb is a thin argv adapter: every flag maps
 * through `parseAgentBusChannelArgs`, the page comes from
 * `readAgentBusChannel` under the fleet reads' `--root` retarget, and
 * the read verdicts map to the fleet exit split — 0 for `ok`, 2 for
 * usage errors and the core `invalid` verdict, 1 for `unknown-channel`,
 * `unavailable` and `retryable`.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed into a mkdtemp root so the fleet
 * `--root` and the MCP surfaces' server-owned root resolve the same
 * store; channels, identities and posts are written through the same
 * `registerAgentIdentity`/`createAgentChannel`/`postChannelMessage`/
 * `postChannelHeartbeat`/`appendBusInbox` mutations the CLI and the
 * channel read's own suite use. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAgentChannel, registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { postChannelHeartbeat, postChannelMessage } from '../src/core/agents/bus-unified.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { callNativeTool } from '../src/core/mcp-native.js';
import { cmdFleetChannelRead } from '../src/cli/fleet-channel-read.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const CHANNEL = 'ashlr_agent_bus_channel';

let home: string, fleetRoot: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-channel-read-'));
  // ASHLR_HOME relocates the data root so the server-owned bus root
  // (<ASHLR_HOME>/fleet) IS the fleet --root the verb retargets to — the
  // same layout the channel read's own suite uses.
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
const ids = (page: Record<string, unknown>) =>
  ((page['messages'] ?? []) as { envelope: { id: string } }[]).map(m => m.envelope.id);

const register = (...handles: string[]) => {
  for (const handle of handles) {
    expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
  }
};

function openChannel(name: string, createdBy: string, members: string[] = []) {
  expect(createAgentChannel({ name, createdBy, members }, { root: fleetRoot }).status).toBe('created');
}

async function post(input: { from: string; channel: string; topic?: string; text: string; id: string }) {
  const result = await postChannelMessage(input, { root: fleetRoot });
  expect(result.status).toBe('posted');
}

async function beat(input: { from: string; channel: string; topic?: string; state: 'online' | 'offline' }) {
  const result = await postChannelHeartbeat(input, { root: fleetRoot });
  expect(result.status).toBe('posted');
}

function postRaw(id: string, to: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `room ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

describe('fleet channel-read', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('channel-read')).toEqual({ module: './fleet-channel-read.js', exportName: 'cmdFleetChannelRead' });
  });

  it('prints usage for --help and -h without touching the store', async () => {
    const log = output();
    expect(await cmdFleetChannelRead(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet channel-read <channel>');
    log.mockClear();
    expect(await cmdFleetChannelRead(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet channel-read <channel>');
  });

  it('answers unknown-channel for a name no registry channel carries — never a guessed match', async () => {
    register('atlas', 'nova', 'ghost');
    openChannel('ops', 'atlas', ['nova']);
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ghost-room'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('unknown-channel');
    // A registered identity in no channel is still not a channel.
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ghost', '--json'])).toBe(1);
    const page = lastJson(log);
    expect(page['status']).toBe('unknown-channel');
    expect(page['messages']).toBeUndefined();
  });

  it('answers an honest empty page for a registered channel nobody posted to', async () => {
    register('atlas');
    openChannel('alerts', 'atlas');
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'alerts', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('alerts');
    expect(page['messages']).toEqual([]);
    expect(typeof page['nextCursor']).toBe('number');
    expect(page['authority']).toBe('none');
  });

  it('pages every group:<channel>:* post across topics and resumes on nextCursor', async () => {
    register('atlas', 'nova');
    openChannel('ops', 'atlas', ['nova']);
    openChannel('alerts', 'atlas');
    await post({ from: 'atlas', channel: 'ops', text: 'first', id: 'ch-1' });
    await post({ from: 'nova', channel: 'ops', topic: 'deploy', text: 'second', id: 'ch-2' });
    await post({ from: 'atlas', channel: 'alerts', text: 'elsewhere', id: 'ch-3' });
    // Noise that must never leak into a channel transcript: another
    // channel's posts, an ad-hoc room that is not a registered channel, a
    // DM and the channel's own presence heartbeat — an observation with
    // its own read, not a transcript row.
    await beat({ from: 'nova', channel: 'ops', state: 'online' });
    postRaw('ch-x1', 'group:ops-old:general', {}, 'agent:outsider');
    postRaw('ch-x2', 'agent:someone', {}, 'agent:outsider');
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('ops');
    expect(ids(page)).toEqual(['ch-1', 'ch-2']);
    const rows = page['messages'] as { topic: string; fromAgent: string | null; envelope: { to: string } }[];
    expect(rows.map(row => `${row.envelope.to}:${row.topic}`)).toEqual(['group:ops:general:general', 'group:ops:deploy:deploy']);
    expect(rows.map(row => row.fromAgent)).toEqual(['atlas', 'nova']);
    // Resuming strictly after nextCursor replays nothing.
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', `--after=${String(page['nextCursor'])}`, '--json'])).toBe(0);
    expect(ids(lastJson(log))).toEqual([]);
    // --limit caps returned rows after filtering; an unmatched page still
    // advances nextCursor so resuming never replays.
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--limit', '1', '--json'])).toBe(0);
    const capped = lastJson(log);
    expect((capped['messages'] as unknown[]).length).toBe(1);
    expect(ids(capped)).toEqual(['ch-1']);
    expect(typeof capped['nextCursor']).toBe('number');
  });

  it('applies the shared filters and counts matched honestly', async () => {
    register('atlas', 'nova');
    openChannel('ops', 'atlas', ['nova']);
    await post({ from: 'atlas', channel: 'ops', text: 'parser fix', id: 'ch-alpha' });
    await post({ from: 'nova', channel: 'ops', topic: 'deploy', text: 'parser fix', id: 'ch-beta' });
    await post({ from: 'atlas', channel: 'ops', text: 'unrelated', id: 'ch-gamma' });
    // Own-field filters see the retained envelope body: a raw addressed
    // envelope carries the work.post fields a wrapped note cannot.
    postRaw('ch-job', 'group:ops:general', {
      from: 'agent:nova', priority: 'P0',
      body: { kind: 'work.post', jobId: 'job-7', title: 'ship', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets'] },
    });
    postRaw('ch-note', 'group:ops:general', {
      from: 'agent:nova',
      body: { kind: 'note', text: 'plain note', thread: 't-9' },
    });
    postRaw('ch-res', 'group:ops:general', {
      from: 'agent:nova',
      body: { kind: 'work.result', jobId: 'job-7', outcome: 'failed' },
    });
    const log = output();
    const read = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', ...args, '--json'])).toBe(0);
      return lastJson(log);
    };
    // Sender filters resolve through the identity registry: atlas's
    // registered labels keep only its posts.
    expect(ids(await read(['--from', 'atlas']))).toEqual(['ch-alpha', 'ch-gamma']);
    expect(ids(await read(['--from', 'agent:atlas']))).toEqual(['ch-alpha', 'ch-gamma']);
    expect(ids(await read(['--exclude-from', 'atlas']))).toEqual(['ch-beta', 'ch-job', 'ch-note', 'ch-res']);
    expect(ids(await read(['--topic', 'deploy']))).toEqual(['ch-beta']);
    expect(ids(await read(['--contains', 'parser']))).toEqual(['ch-alpha', 'ch-beta']);
    // The own-field filters see the raw addressed envelopes' bodies.
    expect(ids(await read(['--id', 'ch-gamma']))).toEqual(['ch-gamma']);
    expect(ids(await read(['--thread', 't-9']))).toEqual(['ch-note']);
    expect(ids(await read(['--job', 'job-7']))).toEqual(['ch-job', 'ch-res']);
    expect(ids(await read(['--body-kind', 'work.post']))).toEqual(['ch-job']);
    expect(ids(await read(['--body-kind', 'note']))).toEqual(['ch-alpha', 'ch-beta', 'ch-gamma', 'ch-note']);
    expect(ids(await read(['--repo', 'acme/widgets']))).toEqual(['ch-job']);
    expect(ids(await read(['--key', 'repo:acme/widgets']))).toEqual(['ch-job']);
    expect(ids(await read(['--result', 'failed']))).toEqual(['ch-res']);
    expect(ids(await read(['--priority', 'P0']))).toEqual(['ch-job']);
    // --matched counts every filter-kept live post without touching the
    // shown page or its resume cursor.
    const counted = await read(['--matched', '--limit', '2']);
    expect(counted['matched']).toBe(6);
    expect(counted['omitted']).toBe(4);
    expect((counted['messages'] as unknown[]).length).toBe(2);
  });

  it('narrows to the peer exchange under --with', async () => {
    register('atlas', 'nova');
    openChannel('ops', 'atlas', ['nova']);
    await post({ from: 'atlas', channel: 'ops', text: 'atlas opens', id: 'ch-1' });
    await post({ from: 'nova', channel: 'ops', text: 'nova aside', id: 'ch-2' });
    // A row whose own body cites a peer-authored envelope through its own
    // inReplyTo field counts as the peer's side wherever it was addressed.
    postRaw('ch-3', 'group:ops:general', {
      body: { kind: 'note', inReplyTo: 'ch-1', text: 'cites atlas' },
    }, 'agent:outsider');
    postRaw('ch-4', 'group:ops:general', {
      body: { kind: 'note', text: 'no citation' },
    }, 'agent:outsider');
    await post({ from: 'atlas', channel: 'ops', text: 'atlas follow-up', id: 'ch-5' });
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--with', 'atlas', '--json'])).toBe(0);
    const page = lastJson(log);
    // The peer's own posts (ch-1, ch-5) plus the row citing ch-1 (ch-3);
    // nova's unrelated post and the uncited outsider note never match.
    expect(ids(page)).toEqual(['ch-1', 'ch-3', 'ch-5']);
  });

  it('prints the human transcript lines and the bounded untrusted frame', async () => {
    register('atlas');
    openChannel('ops', 'atlas');
    await post({ from: 'atlas', channel: 'ops', text: 'hello room', id: 'ch-frame' });
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('#ops:general ch-frame from atlas');
    expect(text).toContain('nextCursor ');
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--matched', '--limit', '1'])).toBe(0);
    const counted = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(counted).toContain('matched 1 shown 1 omitted 0');
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(framed).toContain('ch-frame');
    expect(framed).toContain('#ops:general');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire['status']).toBe('ok');
    expect(String(wire['framed'])).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags, filters and arity as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      [], ['ops', 'extra'], ['--unknown-flag', 'ops'],
      ['ops', '--json', '--json'], ['ops', '--matched', '--matched'],
      ['ops', '--priority', 'P9'], ['ops', '--result', 'bogus'],
      ['ops', '--key', 'not a key'], ['ops', '--repo', 'not a slug'],
      ['ops', '--since', 'not a time'], ['ops', '--before', 'not a time'],
      ['ops', '--after', '-1'], ['ops', '--after', 'abc'], ['ops', '--after', '1.5'],
      ['ops', '--limit', '0'], ['ops', '--limit', '101'], ['ops', '--limit', 'abc'],
      ['ops', '--frame', 'gemini'], ['ops', '--root', 'relative/path'],
      ['ops', '--contains', ''], ['ops', '--id', 'has space'],
      ['Has Space'], ['-lead'], ['x'.repeat(33)],
      ['ops', '--topic', 'Bad Topic'], ['ops', '--to', 'agent:x'],
      ['ops', '--after'], ['ops', '--limit='], ['ops', '--from'],
    ]) {
      expect(await cmdFleetChannelRead(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports an unreadable store as unavailable with exit 1, never an empty ok page', async () => {
    register('atlas');
    openChannel('ops', 'atlas');
    await post({ from: 'atlas', channel: 'ops', text: 'first', id: 'ch-1' });
    // Corrupt the retained snapshot the way a damaged store presents: the
    // tolerant scan cannot read rows, so the page is unavailable — unknown,
    // never an invented empty transcript.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json');
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('unavailable');
    log.mockClear();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--json'])).toBe(1);
    const page = lastJson(log);
    expect(page['status']).toBe('unavailable');
    expect(page['messages']).toBeUndefined();
  });

  it('keeps --root honest: a different root answers its own verdicts', async () => {
    register('atlas');
    openChannel('ops', 'atlas');
    await post({ from: 'atlas', channel: 'ops', text: 'first', id: 'ch-1' });
    const other = mkdtempSync(join(tmpdir(), 'fleet-channel-read-other-'));
    try {
      const log = output();
      // The other root has no registry at all: the channel is unknown
      // there, never the fleet root's transcript.
      expect(await cmdFleetChannelRead(['--root', other, 'ops', '--json'])).toBe(1);
      expect(lastJson(log)['status']).toBe('unknown-channel');
      log.mockClear();
      expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--json'])).toBe(0);
      expect(ids(lastJson(log))).toEqual(['ch-1']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('answers the same page the native ashlr_agent_bus_channel serves', async () => {
    register('atlas', 'nova');
    openChannel('ops', 'atlas', ['nova']);
    await post({ from: 'atlas', channel: 'ops', text: 'parity one', id: 'ch-1' });
    await post({ from: 'nova', channel: 'ops', topic: 'deploy', text: 'parity two', id: 'ch-2' });
    await beat({ from: 'nova', channel: 'ops', state: 'online' });
    postRaw('ch-3', 'group:ops:general', {
      body: { kind: 'work.post', jobId: 'job-7', title: 'ship', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets'] },
    }, 'agent:nova');
    const log = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--from', 'atlas', '--matched', '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    delete fleetWire['generatedAt'];
    log.mockRestore();
    // The native gateway resolves the same store root server-side; the two
    // surfaces can never disagree about the page, its filters or its
    // counts — the fleet verb runs the one shared adapter both MCP tools
    // serve.
    const native = await callNativeTool(CHANNEL, { channel: 'ops', from: 'atlas', matched: true });
    expect(native.isError).not.toBe(true);
    const nativeWire = JSON.parse(native.content[0]!.text) as Record<string, unknown>;
    delete nativeWire['generatedAt'];
    expect(fleetWire).toEqual(nativeWire);
    // A second arg set — the topic window plus the exchange read — proves
    // the flag→arg mapping beyond the happy path.
    const log2 = output();
    expect(await cmdFleetChannelRead(['--root', fleetRoot, 'ops', '--topic', 'deploy',
      '--with', 'nova', '--since', '1', '--before', String(NOW + 1), '--json'])).toBe(0);
    const fleetWire2 = lastJson(log2);
    delete fleetWire2['generatedAt'];
    log2.mockRestore();
    const native2 = await callNativeTool(CHANNEL, { channel: 'ops', topic: 'deploy', with: 'nova', since: '1', before: String(NOW + 1) });
    expect(native2.isError).not.toBe(true);
    const nativeWire2 = JSON.parse(native2.content[0]!.text) as Record<string, unknown>;
    delete nativeWire2['generatedAt'];
    expect(fleetWire2).toEqual(nativeWire2);
  });
});
