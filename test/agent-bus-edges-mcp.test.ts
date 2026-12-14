/**
 * ashlr_agent_bus_edges: the agent-to-agent message-link projection over
 * the native MCP surface — the same `readFleetEdges` read `phm fleet
 * edges`, `ashlr agents edges`, GET /api/verse/agent-bus/edges, the Fleet
 * world map and the isolated fleet server's `fleet_agent_edges` serve,
 * so an MCP-connected agent can answer "which agents message which, how
 * often and how recently" fleet-wide — with the projection's own
 * filters — without shelling out to `phm` or aggregating the classified
 * timeline itself.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, and the shared secret scrub every native result passes — while
 * the read itself runs against the hermetic ASHLR_HOME exactly as `phm`
 * resolves it: the bus store and identity registry roots stay
 * server-owned and envelopes are appended through the same
 * `appendBusInbox` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and one
 * identity through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_edges';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-edges-mcp-'));
  // Mirror the h1 fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) stays under HOME/.ashlr.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  fleetRoot = join(home, '.ashlr', 'fleet');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const T0 = Date.now() - 10 * 60_000;
const MIN = 60_000;

function post(id: string, from: string, to: string, body: Record<string, unknown>,
  at: number, over: Record<string, unknown> = {}, vendor?: string) {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 86_400_000, body: body as BusEnvelope['body'], ...over,
    // Channel metadata is all-or-nothing; the sender block is what lets the
    // projection infer the from-label's provider vendor.
    ...(vendor === undefined ? {} : {
      channel: 'bus' as const, channel_ref: id,
      sender: { agent_id: from, vendor, human: false, team: true },
      external: false,
    }),
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

interface EdgeRow {
  from: { address: string; provider: string | null };
  to: { address: string; provider: string | null };
  messages: number; messagesLastHour: number; lastAt: number;
}

/**
 * Six agent-to-agent receipts plus one `leaders` broadcast the projection
 * must exclude: a two-message leader→claude link (note ask + work.post),
 * a two-message claude→leader link (note reply + work.result), one
 * peer-a→peer-b status note, one leader→group:eng:alerts room post under
 * the `t-edges` thread label at P0, and the excluded broadcast — each a
 * minute apart so `since`/`before`/`windowMinutes` windows land on known
 * receipts.
 */
function postTraffic() {
  post('e-1', 'agent:leader', 'agent:claude',
    { kind: 'note', text: 'can you review the rollout?' }, T0, {}, 'devin');
  post('e-2', 'agent:claude', 'agent:leader',
    { kind: 'note', text: 'review done, lgtm', inReplyTo: 'e-1' }, T0 + MIN, {}, 'anthropic');
  post('e-3', 'agent:leader', 'agent:claude',
    { kind: 'work.post', jobId: 'RQ-EDGE1', title: 'Ship the edges fixture', claimKeys: ['repo:ashlrai/phantom'] },
    T0 + 2 * MIN, {}, 'devin');
  post('e-4', 'peer-a', 'peer-b',
    { kind: 'note', text: 'standup notes from the pair' }, T0 + 3 * MIN);
  post('e-5', 'agent:leader', 'group:eng:alerts',
    { kind: 'note', text: 'deploy freeze starting now', thread: 't-edges' },
    T0 + 4 * MIN, { priority: 'P0' }, 'devin');
  post('e-6', 'agent:claude', 'agent:leader',
    { kind: 'work.result', jobId: 'RQ-EDGE1', outcome: 'complete' }, T0 + 5 * MIN, {}, 'anthropic');
  // Broadcasts to `leaders` are never agent-to-agent traffic.
  post('e-7', 'agent:nova', 'leaders',
    { kind: 'note', text: 'fyi for the room' }, T0 + 6 * MIN, {}, 'openai');
}

const edgeKey = (edge: EdgeRow) => `${edge.from.address}->${edge.to.address}`;

describe('ashlr_agent_bus_edges registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        windowMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
        from: { type: 'string' }, to: { type: 'string' },
        with: { type: 'string' }, excludeFrom: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' },
        priority: { type: 'string' }, kind: { type: 'string' },
        job: { type: 'string' }, thread: { type: 'string' },
        bodyKind: { type: 'string' }, result: { type: 'string' },
        key: { type: 'string' }, repo: { type: 'string' },
        contains: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_edges argument gates', () => {
  it('refuses malformed windows, labels, rooms, enums, grammars and needles before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { windowMinutes: 0 }, { windowMinutes: 1441 }, { windowMinutes: 1.5 }, { windowMinutes: '60' },
      { from: 'has space' }, { from: '' }, { from: 'x'.repeat(129) }, { from: 5 },
      { to: 'has space' }, { to: '' }, { to: 5 },
      { with: 'peer' }, // `with` without `to` — nothing to bind the pairwise rule to
      { to: 'ops', with: '' }, { to: 'ops', with: 'has space' }, { to: 'ops', with: 5 },
      { excludeFrom: 'has space' }, { excludeFrom: '' }, { excludeFrom: 5 },
      { channel: 'Bad Room' }, { channel: '' }, { channel: 'x'.repeat(33) }, { channel: 5 },
      { topic: 'has space' }, { topic: 'group:ops' }, { topic: null },
      { since: 'bogus' }, { since: '' }, { since: 5 }, { since: '-1h' },
      { before: 'soon' }, { before: null }, { before: 1_700_000_000_000 },
      { priority: 'P4' }, { priority: 'p1' }, { priority: 1 },
      { kind: 'unknown' }, { kind: '' }, { kind: 5 },
      { job: 'has space' }, { job: '' }, { job: 5 },
      { thread: 'has space' }, { thread: '' }, { thread: 5 },
      { bodyKind: 'has space' }, { bodyKind: '' }, { bodyKind: 5 },
      { result: 'done' }, { result: 'COMPLETE' }, { result: '' }, { result: 5 },
      { key: 'has space' }, { key: '' }, { key: 'repo:' }, { key: 'repo:single' },
      { key: 'queue:' }, { key: 'path:ashlrai/phantom:/abs' }, { key: 'path:ashlrai/phantom:../escape' },
      { key: 5 }, { key: null }, { key: true },
      { repo: 'has space' }, { repo: '' }, { repo: 'single' }, { repo: 'a/b/c' },
      { repo: '/leading' }, { repo: 'trailing/' }, { repo: 5 }, { repo: null }, { repo: true },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks, limits and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'limit', 'extra', 'matched', 'after']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    // No argument is required: the bare read is the whole link projection.
    const bare = await callNativeTool(NAME, {});
    expect(bare.isError).not.toBe(true);
    expect(payload(bare)['source']).toBe('missing');
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_edges read', () => {
  it('reports a verified-empty store on a missing bus — never an invented error', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('fleet.edges.v1');
    expect(page['source']).toBe('missing');
    expect(page['edges']).toBeNull();
    expect(page['messages']).toBeNull();
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('aggregates agent-to-agent receipts into links with honest counts and inferred providers', async () => {
    postTraffic();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['source']).toBe('available');
    expect(page['messages']).toBe(6);
    expect(page['skipped']).toBe(0);
    const edges = page['edges'] as EdgeRow[];
    // Newest lastAt first; the leaders broadcast never became a link.
    expect(edges.map(edgeKey)).toEqual([
      'agent:claude->agent:leader',
      'agent:leader->group:eng:alerts',
      'peer-a->peer-b',
      'agent:leader->agent:claude',
    ]);
    const byKey = Object.fromEntries(edges.map(edge => [edgeKey(edge), edge]));
    expect(byKey['agent:leader->agent:claude']).toMatchObject({
      messages: 2, messagesLastHour: 2, lastAt: T0 + 2 * MIN,
      from: { address: 'agent:leader', provider: 'devin' },
      to: { address: 'agent:claude', provider: 'anthropic' },
    });
    expect(byKey['agent:claude->agent:leader']).toMatchObject({
      messages: 2, lastAt: T0 + 5 * MIN,
      from: { address: 'agent:claude', provider: 'anthropic' },
      to: { address: 'agent:leader', provider: 'devin' },
    });
    // No sender metadata: both provider labels stay unknown, never guessed.
    expect(byKey['peer-a->peer-b']).toMatchObject({
      messages: 1, from: { provider: null }, to: { provider: null },
    });
    expect(byKey['agent:leader->group:eng:alerts']).toMatchObject({ messages: 1, lastAt: T0 + 4 * MIN });
    // No message bodies ever leave the projection.
    expect(JSON.stringify(page)).not.toContain('rollout');
    expect(JSON.stringify(page)).not.toContain('deploy freeze');
  });

  it('applies the projection filters — window, endpoints, exchange, room, slice and needle', async () => {
    postTraffic();
    const read = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['source'], JSON.stringify(args)).toBe('available');
      return {
        messages: page['messages'] as number,
        keys: (page['edges'] as EdgeRow[]).map(edgeKey),
        edgeMessages: Object.fromEntries((page['edges'] as EdgeRow[]).map(edge => [edgeKey(edge), edge.messages])),
      };
    };

    // windowMinutes keeps only receipts inside the trailing window: seven
    // minutes back from the read leaves the last two posts (e-5, e-6).
    const windowed = await read({ windowMinutes: 7 });
    expect(windowed.messages).toBe(2);
    expect(windowed.keys.sort()).toEqual(['agent:claude->agent:leader', 'agent:leader->group:eng:alerts']);

    // Endpoint refs resolve through the registry's identity labels; an
    // unresolvable ref keeps exact-label matching.
    expect((await read({ from: 'agent:leader' })).messages).toBe(3);
    expect((await read({ to: 'agent:claude' })).messages).toBe(2);
    expect((await read({ from: 'ghost' })).messages).toBe(0);
    // The pairwise exchange rule keeps only the peer→to direction of the
    // named exchange — here claude→leader (the note reply and the
    // work.result), never leader→claude.
    const exchange = await read({ to: 'agent:leader', with: 'agent:claude' });
    expect(exchange.messages).toBe(2);
    expect(exchange.keys).toEqual(['agent:claude->agent:leader']);
    expect(exchange.edgeMessages).toEqual({ 'agent:claude->agent:leader': 2 });
    // excludeFrom drops the named sender's links under the same rule,
    // inverted; a sender both included and excluded matches nothing.
    const excluded = await read({ excludeFrom: 'agent:leader' });
    expect(excluded.messages).toBe(3);
    expect(excluded.keys.sort()).toEqual(['agent:claude->agent:leader', 'peer-a->peer-b']);
    expect((await read({ from: 'agent:leader', excludeFrom: 'agent:leader' })).messages).toBe(0);

    // Room filters decide on the raw `to` label with no registry read.
    expect((await read({ channel: 'eng' })).keys).toEqual(['agent:leader->group:eng:alerts']);
    expect((await read({ channel: 'eng', topic: 'alerts' })).keys).toEqual(['agent:leader->group:eng:alerts']);
    expect((await read({ topic: 'alerts' })).keys).toEqual(['agent:leader->group:eng:alerts']);
    expect((await read({ topic: 'other' })).messages).toBe(0);

    // The shared row-slice vocabulary narrows receipts before aggregation.
    expect((await read({ priority: 'P0' })).keys).toEqual(['agent:leader->group:eng:alerts']);
    expect((await read({ kind: 'ask' })).messages).toBe(2);
    expect((await read({ kind: 'reply' })).messages).toBe(2);
    expect((await read({ kind: 'status' })).messages).toBe(2);
    expect((await read({ kind: 'blocker' })).messages).toBe(0);
    expect((await read({ job: 'RQ-EDGE1' })).messages).toBe(2);
    expect((await read({ job: 'RQ-NOPE' })).messages).toBe(0);
    expect((await read({ thread: 't-edges' })).keys).toEqual(['agent:leader->group:eng:alerts']);
    expect((await read({ thread: 'job:RQ-EDGE1' })).messages).toBe(0);
    expect((await read({ bodyKind: 'work.post' })).keys).toEqual(['agent:leader->agent:claude']);
    expect((await read({ bodyKind: 'work.result' })).keys).toEqual(['agent:claude->agent:leader']);
    expect((await read({ bodyKind: 'note' })).messages).toBe(4);
    expect((await read({ result: 'complete' })).keys).toEqual(['agent:claude->agent:leader']);
    expect((await read({ result: 'failed' })).messages).toBe(0);
    // key keeps only receipts whose body declares an overlapping claim key —
    // the work.post's claimKeys entry here; notes and the keyless work.result
    // never match, and a repo: query also matches declared path: keys in it.
    const keyed = await read({ key: 'repo:ashlrai/phantom' });
    expect(keyed.messages).toBe(1);
    expect(keyed.keys).toEqual(['agent:leader->agent:claude']);
    expect(keyed.edgeMessages).toEqual({ 'agent:leader->agent:claude': 1 });
    expect((await read({ key: 'path:ashlrai/phantom:src/**' })).messages).toBe(1);
    expect((await read({ key: 'queue:build' })).messages).toBe(0);
    expect((await read({ key: 'repo:ashlrai/other' })).messages).toBe(0);
    // The claim-key scope composes with the endpoint filters conjunctively.
    expect((await read({ key: 'repo:ashlrai/phantom', from: 'agent:leader' })).messages).toBe(1);
    expect((await read({ key: 'repo:ashlrai/phantom', to: 'agent:leader' })).messages).toBe(0);
    // repo keeps only links whose receipts' bodies provably scope to that
    // owner/name repo — the work.post's declared claimKeys entry here; notes,
    // the keyless work.result and a queue:-scoped claim never match, and the
    // slug normalizes case-insensitively like every other bus read's --repo.
    const repoScoped = await read({ repo: 'ashlrai/phantom' });
    expect(repoScoped.messages).toBe(1);
    expect(repoScoped.keys).toEqual(['agent:leader->agent:claude']);
    expect(repoScoped.edgeMessages).toEqual({ 'agent:leader->agent:claude': 1 });
    expect((await read({ repo: 'AshlrAI/Phantom' })).messages).toBe(1);
    expect((await read({ repo: 'ashlrai/other' })).messages).toBe(0);
    // The repo scope composes with the endpoint and claim-key filters conjunctively.
    expect((await read({ repo: 'ashlrai/phantom', from: 'agent:leader' })).messages).toBe(1);
    expect((await read({ repo: 'ashlrai/phantom', to: 'agent:leader' })).messages).toBe(0);
    expect((await read({ repo: 'ashlrai/phantom', key: 'repo:ashlrai/phantom' })).messages).toBe(1);
    // since/before compose into one [since, before) window on receipt time.
    expect((await read({ since: new Date(T0 + 2 * MIN).toISOString() })).messages).toBe(4);
    expect((await read({ before: new Date(T0 + 3 * MIN).toISOString() })).messages).toBe(3);
    expect((await read({ since: new Date(T0 + 1 * MIN).toISOString(),
      before: new Date(T0 + 4 * MIN).toISOString() })).messages).toBe(3);
    // contains searches the scrubbed one-line summary, never the raw body.
    expect((await read({ contains: 'ROLLOUT' })).messages).toBe(1);
    expect((await read({ contains: 'deploy freeze' })).messages).toBe(1);
    expect((await read({ contains: 'no such words' })).messages).toBe(0);

    // A filtered aggregate describes only the matching traffic: the
    // leader→claude link under `kind: ask` still counts both posts but a
    // `job` filter keeps just the work.post receipt on it.
    const jobScoped = await read({ job: 'RQ-EDGE1' });
    expect(jobScoped.edgeMessages).toEqual({
      'agent:leader->agent:claude': 1, 'agent:claude->agent:leader': 1,
    });
  });

  it('resolves endpoint refs through the identity registry like every bus read', async () => {
    postTraffic();
    registerAgentIdentity({ handle: 'leader', aliases: ['boss'] }, { root: fleetRoot });
    const read = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['source'], JSON.stringify(args)).toBe('available');
      return page['messages'] as number;
    };
    // The alias names the same identity, so it matches every label the
    // identity answers to — handle, agent: address and alias alike.
    expect(await read({ from: 'boss' })).toBe(3);
    expect(await read({ from: 'agent:leader' })).toBe(3);
    // `to: boss` keeps only the receipts addressed to the leader identity —
    // claude's reply and work.result — the group post and the excluded
    // broadcast never match.
    expect(await read({ to: 'boss' })).toBe(2);
    // An unreadable-ref fallback stays exact-label: 'boss' sent nothing
    // itself before registration proved the alias, and 'ghost' still 0.
    expect(await read({ from: 'ghost' })).toBe(0);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty link list', async () => {
    postTraffic();
    // A malformed snapshot file fails the store read — unavailable with
    // null edges/messages, never an invented empty list or a thrown error.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['source']).toBe('unavailable');
    expect(page['edges']).toBeNull();
    expect(page['messages']).toBeNull();
  });
});
