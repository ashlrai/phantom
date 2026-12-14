/**
 * `ashlr fleet bus-read`: the fleet CLI spelling of the raw durable
 * agent-bus page — the same `readAgentBusPage` projection the
 * `fleet_bus_inbox` and `ashlr_agent_bus_page` MCP tools serve through
 * the one shared `bus-page-mcp` adapter, so an agent confined to
 * `ashlr fleet` reads the retained envelopes themselves — opaque bodies,
 * protocol-v1 fields, claim keys, thread labels — without shelling out
 * to `phm comms bus read` or reaching for an MCP server. The verb is a
 * thin argv adapter: every flag maps through `parseAgentBusPageArgs`,
 * the page comes from `readAgentBusPage` under the fleet reads' `--root`
 * retarget, and the source verdicts map to the fleet exit split — 0 for
 * `ok` and the verified-absent `missing` store, 2 for usage errors and
 * the core `invalid` verdict, 1 for `unavailable`/`retryable`/`full`/
 * `conflict`.
 *
 * Hermetic: ASHLR_HOME/HOME are stubbed into a mkdtemp root so the fleet
 * `--root` and the MCP surfaces' server-owned root resolve the same
 * store; identities and envelopes are written through the same
 * `registerAgentIdentity`/`appendBusInbox` mutations the bus page's own
 * suite uses. No real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { callNativeTool } from '../src/core/mcp-native.js';
import { cmdFleetBusRead } from '../src/cli/fleet-bus-read.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';

const NOW = 1_800_000_000_000;
const PAGE = 'ashlr_agent_bus_page';

let home: string, fleetRoot: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'fleet-bus-read-'));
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

function postRaw(id: string, to: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `raw ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => NOW }).status).toBe('posted');
}

/** The diverse fixture every filter assertion reads: two addressed notes,
 * one protocol task on a fleet topic, one channel post carrying work
 * fields, one work.result, one threaded reply and one unrelated DM. */
function seed() {
  register('atlas', 'nova');
  postRaw('br-1', 'agent:nova', { from: 'agent:atlas', priority: 'P1',
    body: { kind: 'note', text: 'parser fix' } });
  postRaw('br-2', 'agent:atlas', { from: 'agent:nova',
    body: { kind: 'note', text: 'parser fix reply' } });
  postRaw('br-3', 'fleet.deploy', { from: 'agent:outsider', priority: 'P0',
    body: { protocol: { version: 1, kind: 'task', topic: 'fleet.deploy' }, ref: 'job-3' } });
  postRaw('br-4', 'group:ops:deploy', { from: 'agent:nova',
    body: { kind: 'work.post', jobId: 'job-7', title: 'ship', repo: 'acme/widgets',
      claimKeys: ['repo:acme/widgets'] } });
  postRaw('br-5', 'agent:atlas', { from: 'agent:outsider',
    body: { kind: 'work.result', jobId: 'job-7', outcome: 'failed' } });
  postRaw('br-6', 'agent:nova', { from: 'agent:outsider',
    body: { kind: 'note', text: 'threaded', thread: 't-9', inReplyTo: 'br-1' } });
  postRaw('br-7', 'agent:ghost', { from: 'agent:outsider',
    body: { kind: 'note', text: 'unrelated' } });
}

describe('fleet bus-read', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('bus-read')).toEqual({ module: './fleet-bus-read.js', exportName: 'cmdFleetBusRead' });
  });

  it('prints usage for --help and -h without touching the store', async () => {
    const log = output();
    expect(await cmdFleetBusRead(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-read');
    log.mockClear();
    expect(await cmdFleetBusRead(['-h'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet bus-read');
  });

  it('answers an honest missing verdict for a store that was never written', async () => {
    const log = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['sourceState']).toBe('missing');
    expect(page['messages']).toBeNull();
    expect(page['authority']).toBe('none');
  });

  it('pages every retained envelope oldest-first and resumes strictly on nextCursor', async () => {
    seed();
    const log = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--json'])).toBe(0);
    const page = lastJson(log);
    expect(page['sourceState']).toBe('ok');
    expect(page['schemaVersion']).toBe(1);
    expect(page['authority']).toBe('none');
    expect(page['returnedMessages']).toBe(7);
    expect(ids(page)).toEqual(['br-1', 'br-2', 'br-3', 'br-4', 'br-5', 'br-6', 'br-7']);
    const rows = page['messages'] as { cursor: number; receivedAt: number; envelope: BusEnvelope }[];
    expect(rows.map(row => row.cursor)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(rows.every(row => row.receivedAt === NOW)).toBe(true);
    expect(rows[0]!.envelope.id).toBe('br-1');
    expect(rows[0]!.envelope.body).toEqual({ kind: 'note', text: 'parser fix' });
    // Resuming strictly after nextCursor replays nothing.
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, `--after=${String(page['nextCursor'])}`, '--json'])).toBe(0);
    expect(ids(lastJson(log))).toEqual([]);
    // --limit caps scanned live records before every filter; an unmatched
    // page still advances nextCursor so resuming never replays.
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--limit', '3', '--json'])).toBe(0);
    const capped = lastJson(log);
    expect(ids(capped)).toEqual(['br-1', 'br-2', 'br-3']);
    expect(typeof capped['nextCursor']).toBe('number');
  });

  it('applies the shared filter grammar and counts matched honestly', async () => {
    seed();
    const log = output();
    const read = async (args: string[]) => {
      log.mockClear();
      expect(await cmdFleetBusRead(['--root', fleetRoot, ...args, '--json'])).toBe(0);
      return lastJson(log);
    };
    // Routing refs resolve through the identity registry: atlas's
    // registered labels keep only its sends and nova's only its addressed mail.
    expect(ids(await read(['--to', 'agent:nova']))).toEqual(['br-1', 'br-6']);
    expect(ids(await read(['--to', 'nova']))).toEqual(['br-1', 'br-6']);
    expect(ids(await read(['--from', 'atlas']))).toEqual(['br-1']);
    expect(ids(await read(['--exclude-from', 'atlas']))).toEqual(['br-2', 'br-3', 'br-4', 'br-5', 'br-6', 'br-7']);
    // The pairwise exchange --with requires --to: only the atlas→nova leg.
    expect(ids(await read(['--to', 'agent:nova', '--with', 'atlas']))).toEqual(['br-1']);
    // Own-field filters see the retained envelope body.
    expect(ids(await read(['--id', 'br-3']))).toEqual(['br-3']);
    expect(ids(await read(['--in-reply-to', 'br-1']))).toEqual(['br-6']);
    expect(ids(await read(['--priority', 'P0']))).toEqual(['br-3']);
    expect(ids(await read(['--kind', 'task']))).toEqual(['br-3']);
    expect(ids(await read(['--topic', 'fleet.*']))).toEqual(['br-3']);
    expect(ids(await read(['--topic', 'fleet.deploy']))).toEqual(['br-3']);
    expect(ids(await read(['--channel', 'ops']))).toEqual(['br-4']);
    expect(ids(await read(['--group-topic', 'deploy']))).toEqual(['br-4']);
    expect(ids(await read(['--group-topic', 'deploy', '--channel', 'ops']))).toEqual(['br-4']);
    expect(ids(await read(['--body-kind', 'note']))).toEqual(['br-1', 'br-2', 'br-6', 'br-7']);
    expect(ids(await read(['--body-kind', 'work.post']))).toEqual(['br-4']);
    expect(ids(await read(['--result', 'failed']))).toEqual(['br-5']);
    expect(ids(await read(['--job', 'job-7']))).toEqual(['br-4', 'br-5']);
    expect(ids(await read(['--thread', 't-9']))).toEqual(['br-6']);
    expect(ids(await read(['--key', 'repo:acme/widgets']))).toEqual(['br-4']);
    expect(ids(await read(['--repo', 'acme/widgets']))).toEqual(['br-4']);
    expect(ids(await read(['--contains', 'parser']))).toEqual(['br-1', 'br-2']);
    // The shared [since, before) receipt window on epoch ms.
    expect(ids(await read(['--since', String(NOW), '--before', String(NOW + 1)]))).toEqual(
      ['br-1', 'br-2', 'br-3', 'br-4', 'br-5', 'br-6', 'br-7']);
    expect(ids(await read(['--before', String(NOW)]))).toEqual([]);
    // --matched counts every filter-kept live receipt after --after
    // without touching the shown page or its resume cursor; --limit caps
    // the scanned records BEFORE filtering, so the limit-2 page holds
    // only br-1 of the two agent:nova matches while matched reports both.
    const counted = await read(['--matched', '--limit', '2', '--to', 'agent:nova']);
    expect(counted['matched']).toBe(2);
    expect(counted['matchedSkipped']).toBe(0);
    expect(ids(counted)).toEqual(['br-1']);
  });

  it('prints the human receipt lines, the matched count and the bounded untrusted frame', async () => {
    seed();
    const log = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot])).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('2027-01-15T08:00:00.000Z P1 br-1 agent:atlas -> agent:nova');
    expect(text).toContain('parser fix');
    expect(text).toContain('nextCursor ');
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--matched', '--limit', '1'])).toBe(0);
    const counted = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(counted).toContain('matched 7 shown 1');
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--frame', 'claude'])).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(framed).toContain('br-1');
    expect(framed).toContain('END UNTRUSTED AGENT BUS MESSAGES');
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--frame', 'grok', '--json'])).toBe(0);
    const wire = lastJson(log);
    expect(wire['sourceState']).toBe('ok');
    expect(String(wire['framed'])).toContain('BEGIN UNTRUSTED AGENT BUS MESSAGES');
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--frame', 'gemini'])).toBe(2);
  });

  it('refuses malformed flags, filters and arity as usage errors', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const args of [
      ['extra'], ['--unknown-flag'], ['--json', '--json'], ['--matched', '--matched'],
      ['--with', 'atlas'], ['--to', 'agent:nova', '--with'],
      ['--priority', 'P9'], ['--result', 'bogus'], ['--kind', 'bogus'],
      ['--key', 'not a key'], ['--repo', 'not a slug'],
      ['--since', 'not a time'], ['--before', 'not a time'],
      ['--after', '-1'], ['--after', 'abc'], ['--after', '1.5'],
      ['--limit', '0'], ['--limit', '101'], ['--limit', 'abc'],
      ['--frame', 'gemini'], ['--root', 'relative/path'], ['--root', ''],
      ['--contains', ''], ['--id', 'has space'],
      ['--topic', 'Bad Topic'], ['--group-topic', 'Bad Topic'], ['--channel', 'Bad Channel'],
      ['--after'], ['--limit='], ['--from'],
    ]) {
      expect(await cmdFleetBusRead(['--root', fleetRoot, ...args]), args.join(' ')).toBe(2);
    }
    expect(err.mock.calls.length).toBeGreaterThan(0);
  });

  it('reports an unreadable store as unavailable with exit 1, never an empty ok page', async () => {
    seed();
    // Corrupt the retained snapshot the way a damaged store presents: the
    // tolerant scan cannot read rows, so the page is unavailable — unknown,
    // never an invented empty page.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json');
    const log = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot])).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('unavailable');
    log.mockClear();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--json'])).toBe(1);
    const page = lastJson(log);
    expect(page['sourceState']).toBe('unavailable');
    expect(page['messages']).toBeNull();
  });

  it('keeps --root honest: a different root answers its own verdicts', async () => {
    seed();
    const other = mkdtempSync(join(tmpdir(), 'fleet-bus-read-other-'));
    try {
      const log = output();
      // The other root has no bus store at all: verified-absent, never the
      // fleet root's envelopes.
      expect(await cmdFleetBusRead(['--root', other, '--json'])).toBe(0);
      expect(lastJson(log)['sourceState']).toBe('missing');
      log.mockClear();
      expect(await cmdFleetBusRead(['--root', fleetRoot, '--json'])).toBe(0);
      expect(ids(lastJson(log))).toEqual(['br-1', 'br-2', 'br-3', 'br-4', 'br-5', 'br-6', 'br-7']);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('answers the same page the native ashlr_agent_bus_page serves', async () => {
    seed();
    const log = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--to', 'agent:nova', '--matched', '--json'])).toBe(0);
    const fleetWire = lastJson(log);
    delete fleetWire['generatedAt'];
    log.mockRestore();
    // The native gateway resolves the same store root server-side; the two
    // surfaces can never disagree about the page, its filters or its
    // counts — the fleet verb runs the one shared adapter both MCP tools
    // serve.
    const native = await callNativeTool(PAGE, { to: 'agent:nova', matched: true });
    expect(native.isError).not.toBe(true);
    const nativeWire = JSON.parse(native.content[0]!.text) as Record<string, unknown>;
    delete nativeWire['generatedAt'];
    expect(fleetWire).toEqual(nativeWire);
    // A second arg set — the channel window plus the exchange read —
    // proves the flag→arg mapping beyond the happy path.
    const log2 = output();
    expect(await cmdFleetBusRead(['--root', fleetRoot, '--channel', 'ops',
      '--with', 'nova', '--to', 'group:ops:deploy', '--since', '1',
      '--before', String(NOW + 1), '--json'])).toBe(0);
    const fleetWire2 = lastJson(log2);
    delete fleetWire2['generatedAt'];
    log2.mockRestore();
    const native2 = await callNativeTool(PAGE, { channel: 'ops', with: 'nova',
      to: 'group:ops:deploy', since: '1', before: String(NOW + 1) });
    expect(native2.isError).not.toBe(true);
    const nativeWire2 = JSON.parse(native2.content[0]!.text) as Record<string, unknown>;
    delete nativeWire2['generatedAt'];
    expect(fleetWire2).toEqual(nativeWire2);
  });
});
