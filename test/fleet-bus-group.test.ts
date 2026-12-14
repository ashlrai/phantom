/**
 * `ashlr fleet bus-group <room> <topic>`: the fleet CLI spelling of the
 * ad-hoc `group:<room>:<topic>` subscription page — the same
 * `readAgentBusGroup`/`subscribeGroup`/`subscribeGroupExchange` projection
 * `phm comms bus group read <room> <topic>` and the `fleet_bus_group` /
 * `ashlr_agent_bus_group` MCP tools serve. The verb is a thin argv
 * adapter: every flag maps through `parseAgentBusGroupArgs`, the page
 * comes from `readAgentBusGroup` under the fleet reads' `--root`
 * retarget, and the read verdicts map to the fleet exit split — 0 for
 * `ok`, 2 for usage errors and the core `invalid` verdict, 1 for the
 * store's own `unavailable`/`retryable`/`full`/`conflict`.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed into a mkdtemp root so the fleet
 * `--root` and the MCP surfaces' server-owned root resolve the same
 * store; envelopes append through `publishGroupMessage`/`appendBusInbox`
 * and identities through `registerAgentIdentity`, exactly as the group
 * read's own suite seeds. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { publishGroupMessage, publishGroupPresence } from '../src/core/fleet/bus-group.js';
import type { BusEnvelope, BusJsonValue } from '../src/core/fleet/bus-envelope.js';
import { callNativeTool } from '../src/core/mcp-native.js';
import { cmdFleetBusGroup } from '../src/cli/fleet-bus-group.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const GROUP = 'ashlr_agent_bus_group';

let home: string, fleetRoot: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-bus-group-'));
  // ASHLR_HOME relocates the data root so the server-owned bus root
  // (<ASHLR_HOME>/fleet) IS the fleet --root the verb retargets to — the
  // same layout the group read's own suite uses.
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

function postRoom(room: string, topic: string, id: string, from: string, body: BusJsonValue = { text: `body ${id}` }) {
  expect(publishGroupMessage({ id, room, topic, from, ttl: 10 ** 15, body }, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

function postPresence(room: string, topic: string, id: string, member: string, state: 'online' | 'offline') {
  expect(publishGroupPresence({ id, room, topic, member, state }, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

function postRaw(id: string, to: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `mail ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

describe('fleet bus-group', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-group')).toEqual({ module: './fleet-bus-group.js', exportName: 'cmdFleetBusGroup' });
  });

  it('prints usage for --help and -h without touching the store', async () => {
    const log = output();
    expect(await cmdFleetBusGroup(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-group <room> <topic>');
    log.mockClear();
    expect(await cmdFleetBusGroup(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-group <room> <topic>');
  });

  it('answers a verified-empty room honestly — never an unknown-room error', async () => {
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'ghost', 'general', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['status']).toBe('ok');
    expect(page['room']).toBe('ghost');
    expect(page['topic']).toBe('general');
    expect(page['messages']).toEqual([]);
    expect(page['returnedMessages']).toBe(0);
    expect(page['authority']).toBe('none');
    // Rooms are created implicitly by publishing: a different topic of the
    // same room is just as honestly empty.
    log.mockClear();
    postRoom('team', 'work', 'm-1', 'codex');
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'other', '--json'])).toBe(0);
    expect(lastJson(log)['returnedMessages']).toBe(0);
  });

  it('pages the room+topic subscription oldest-first and resumes on nextCursor', async () => {
    postRoom('team', 'work', 'm-1', 'codex', { text: 'first' });
    postRoom('team', 'work', 'm-2', 'devin', { text: 'second' });
    // Rows outside the address never reach the page: another topic of the
    // same room, another room entirely, and mail addressed elsewhere — a
    // raw envelope only enters when its own `to` is the subscription.
    postRoom('team', 'other', 'm-x1', 'codex');
    postRoom('ops', 'work', 'm-x2', 'codex');
    postRaw('m-x3', 'agent:someone', {}, 'agent:outsider');
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['status']).toBe('ok');
    expect(page['after']).toBe(0);
    expect(page['limit']).toBe(50);
    expect(page['returnedMessages']).toBe(2);
    expect(ids(page)).toEqual(['m-1', 'm-2']);
    expect(page['skipped']).toBe(0);
    const rows = page['messages'] as { envelope: { body: unknown; to: string } }[];
    expect(rows[0]!.envelope.body).toEqual({ kind: 'group.message', value: { text: 'first' } });
    expect(rows[0]!.envelope.to).toBe('group:team:work');
    // Resuming strictly after nextCursor replays nothing.
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', `--after=${String(page['nextCursor'])}`, '--json'])).toBe(0);
    expect(ids(lastJson(log))).toEqual([]);
    // --limit caps scanned live records before filtering; an unmatched page
    // still advances nextCursor so resuming never replays.
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--limit', '1', '--json'])).toBe(0);
    const capped = lastJson(log);
    expect(capped['returnedMessages']).toBe(1);
    expect(ids(capped)).toEqual(['m-1']);
    expect(typeof capped['nextCursor']).toBe('number');
  });

  it('keeps group.presence heartbeats as rows and drops them under --body-kind group.message', async () => {
    postRoom('team', 'work', 'm-1', 'codex');
    postPresence('team', 'work', 'p-1', 'devin', 'online');
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--json'])).toBe(0);
    expect(ids(lastJson(log))).toEqual(['m-1', 'p-1']);
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--body-kind', 'group.message', '--json'])).toBe(0);
    expect(ids(lastJson(log))).toEqual(['m-1']);
  });

  it('applies the shared page filters and counts matched honestly', async () => {
    register('codex', 'devin');
    // publishGroupMessage wraps its payload as { kind: 'group.message',
    // value } — the own-field filters (--thread/--job/--key/--repo/
    // --body-kind work.*) read the retained envelope body, so they see a
    // raw addressed envelope's fields, never the wrapped value. Raw
    // envelopes addressed to the same group:<room>:<topic> label are
    // ordinary retained rows here exactly as the MCP read's own suite
    // posts them.
    postRoom('team', 'work', 'm-1', 'codex', { text: 'parser fix' });
    postRoom('team', 'work', 'm-2', 'devin', { text: 'parser fix' });
    postRoom('team', 'work', 'm-3', 'agent:outsider', { text: 'unrelated' });
    postRaw('m-4', 'group:team:work', { from: 'agent:nova', priority: 'P0',
      body: { kind: 'work.post', jobId: 'job-7', title: 'ship', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets'] } });
    postRaw('m-5', 'group:team:work', { from: 'agent:nova',
      body: { kind: 'note', text: 'plain note', thread: 't-9' } });
    postRaw('m-6', 'group:team:work', { from: 'agent:nova',
      body: { kind: 'work.result', jobId: 'job-7', outcome: 'failed' } });
    postPresence('team', 'work', 'p-1', 'devin', 'online');
    const log = output();
    const read = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', ...args, '--json'])).toBe(0);
      return lastJson(log);
    };
    // Sender filters resolve through the identity registry: codex's
    // registered labels keep its posts under every spelling, and the
    // presence heartbeat from=devin follows devin's labels too.
    expect(ids(await read(['--from', 'codex']))).toEqual(['m-1']);
    expect(ids(await read(['--from', 'agent:codex']))).toEqual(['m-1']);
    expect(ids(await read(['--from', 'devin']))).toEqual(['m-2', 'p-1']);
    expect(ids(await read(['--exclude-from', 'codex']))).toEqual(['m-2', 'm-3', 'm-4', 'm-5', 'm-6', 'p-1']);
    expect(ids(await read(['--contains', 'parser']))).toEqual(['m-1', 'm-2']);
    // The own-field filters see the raw addressed envelopes' bodies —
    // the group.message wrapper's nested value stays opaque to them.
    expect(ids(await read(['--id', 'm-2']))).toEqual(['m-2']);
    expect(ids(await read(['--thread', 't-9']))).toEqual(['m-5']);
    expect(ids(await read(['--job', 'job-7']))).toEqual(['m-4', 'm-6']);
    expect(ids(await read(['--body-kind', 'work.post']))).toEqual(['m-4']);
    expect(ids(await read(['--body-kind', 'group.message']))).toEqual(['m-1', 'm-2', 'm-3']);
    expect(ids(await read(['--body-kind', 'note']))).toEqual(['m-5']);
    expect(ids(await read(['--repo', 'acme/widgets']))).toEqual(['m-4']);
    expect(ids(await read(['--key', 'repo:acme/widgets']))).toEqual(['m-4']);
    expect(ids(await read(['--result', 'failed']))).toEqual(['m-6']);
    expect(ids(await read(['--priority', 'P0']))).toEqual(['m-4']);
    expect(ids(await read(['--priority', 'P3']))).toEqual(['p-1']);
    // --matched counts every filter-kept live receipt after --after without
    // touching the shown page or its resume cursor: all seven rows are live.
    const counted = await read(['--matched', '--limit', '2']);
    expect(counted['matched']).toBe(7);
    expect(counted['matchedSkipped']).toBe(0);
    expect(counted['returnedMessages']).toBe(2);
  });

  it('narrows to the peer exchange under --with', async () => {
    register('codex', 'devin');
    postRoom('team', 'work', 'm-1', 'codex', { text: 'codex opens' });
    postRoom('team', 'work', 'm-2', 'devin', { text: 'devin aside' });
    // A row whose own body cites a peer-authored envelope through its own
    // inReplyTo field counts as the peer's side wherever it was addressed —
    // the citation sits on the retained body, so it posts raw (the
    // publishGroupMessage wrapper carries no inReplyTo of its own).
    postRaw('m-3', 'group:team:work', {
      body: { kind: 'group.message', inReplyTo: 'm-1', value: { text: 'cites codex' } },
    }, 'agent:outsider');
    postRaw('m-4', 'group:team:work', {
      body: { kind: 'note', text: 'no citation' },
    }, 'agent:outsider');
    postRoom('team', 'work', 'm-5', 'codex', { text: 'codex follow-up' });
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--with', 'codex', '--json'])).toBe(0);
    const page = lastJson(log);
    // The peer's own posts (m-1, m-5) plus the row citing m-1 (m-3); devin's
    // unrelated post and the uncited outsider note never match.
    expect(ids(page)).toEqual(['m-1', 'm-3', 'm-5']);
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--with', 'codex', '--matched', '--json'])).toBe(0);
    const counted = lastJson(log);
    expect(counted['matched']).toBe(3);
  });

  it('prints the human page lines and the bounded untrusted frame', async () => {
    postRoom('team', 'work', 'm-frame', 'codex', { text: 'hello room' });
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work'])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('group team:work after=0 limit=50 returned=1');
    expect(text).toContain('m-frame');
    expect(text).toContain('from codex -> group:team:work');
    expect(text).toContain('hello room');
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(framed).toContain('m-frame');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire['status']).toBe('ok');
    expect(String(wire['framed'])).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags, filters and arity as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      [], ['team'], ['team', 'work', 'extra'], ['--unknown-flag', 'team', 'work'],
      ['team', 'work', '--json', '--json'], ['team', 'work', '--matched', '--matched'],
      ['team', 'work', '--priority', 'P9'], ['team', 'work', '--kind', 'bogus'],
      ['team', 'work', '--result', 'bogus'], ['team', 'work', '--key', 'not a key'],
      ['team', 'work', '--repo', 'not a slug'], ['team', 'work', '--since', 'not a time'],
      ['team', 'work', '--after', '-1'], ['team', 'work', '--after', 'abc'],
      ['team', 'work', '--limit', '0'], ['team', 'work', '--limit', '101'], ['team', 'work', '--limit', 'abc'],
      ['team', 'work', '--frame', 'gemini'], ['team', 'work', '--root', 'relative/path'],
      ['team', 'work', '--contains', ''], ['team', 'work', '--id', 'has space'],
      ['Bad Room', 'work'], ['team', 'Bad-Topic'], ['team', 'work', '--to', 'agent:x'],
      ['team', 'work', '--after'], ['team', 'work', '--limit='],
    ]) {
      expect(await cmdFleetBusGroup(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports an unreadable store as unavailable with exit 1, never an empty ok page', async () => {
    postRoom('team', 'work', 'm-1', 'codex');
    // Corrupt the retained snapshot the way a damaged store presents: the
    // tolerant scan cannot read rows, so the page is unavailable — unknown,
    // never an invented empty transcript.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json');
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work'])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('status=unavailable');
    log.mockClear();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--json'])).toBe(1);
    const page = lastJson(log);
    expect(page['status']).toBe('unavailable');
    expect(page['messages']).toBeUndefined();
  });

  it('keeps --root honest: a different root answers its own verified-empty page', async () => {
    postRoom('team', 'work', 'm-1', 'codex');
    const other = mkdtempSync(join(tmpdir(), 'fleet-bus-group-other-'));
    try {
      const log = output();
      expect(await cmdFleetBusGroup(['--root', other, 'team', 'work', '--json'])).toBe(0);
      expect(lastJson(log)['returnedMessages']).toBe(0);
      expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--json'])).toBe(0);
      expect(ids(lastJson(log))).toEqual(['m-1']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('answers the same page the native ashlr_agent_bus_group serves', async () => {
    register('codex');
    postRoom('team', 'work', 'm-1', 'codex', { text: 'parity one', thread: 't-1' });
    postRoom('team', 'work', 'm-2', 'devin', { text: 'parity two' });
    postPresence('team', 'work', 'p-1', 'devin', 'online');
    postRoom('team', 'other', 'm-x', 'codex');
    const log = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--from', 'codex', '--matched', '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    delete fleetWire['generatedAt'];
    log.mockRestore();
    // The native gateway resolves the same store root server-side; the two
    // surfaces can never disagree about the page, its filters or its counts.
    const native = await callNativeTool(GROUP, { room: 'team', topic: 'work', from: 'codex', matched: true });
    expect(native.isError).not.toBe(true);
    const nativeWire = JSON.parse(native.content[0]!.text) as Record<string, unknown>;
    delete nativeWire['generatedAt'];
    expect(fleetWire).toEqual(nativeWire);
    // A second arg set — the exchange read plus the receipt window — proves
    // the flag→arg mapping beyond the happy path.
    const log2 = output();
    expect(await cmdFleetBusGroup(['--root', fleetRoot, 'team', 'work', '--with', 'codex',
      '--since', '1', '--before', String(NOW + 1), '--json'])).toBe(0);
    const fleetWire2 = lastJson(log2);
    delete fleetWire2['generatedAt'];
    log2.mockRestore();
    const native2 = await callNativeTool(GROUP, { room: 'team', topic: 'work', with: 'codex', since: '1', before: String(NOW + 1) });
    expect(native2.isError).not.toBe(true);
    const nativeWire2 = JSON.parse(native2.content[0]!.text) as Record<string, unknown>;
    delete nativeWire2['generatedAt'];
    expect(fleetWire2).toEqual(nativeWire2);
  });
});
