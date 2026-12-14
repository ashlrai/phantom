/**
 * ashlr_agent_bus_message_graph: the organization-level agent-message
 * traffic projection over the native MCP surface — the same
 * `readMessageGraph` read `phm fleet message-graph`, `phm map edges`
 * regrouped, GET /api/fleet/message-graph and the isolated fleet
 * server's `fleet_message_graph` serve, so an MCP-connected agent can
 * answer "which organizations talked about job X, and how much"
 * fleet-wide — with the shared `phm messages` filter set — without
 * shelling out to `phm` or regrouping the classified timeline by
 * provider itself.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks, `limit` (the aggregate never paginates) and
 * every malformed filter before any store read, and the shared secret
 * scrub every native result passes — while the read itself runs
 * against the hermetic ASHLR_HOME exactly as `phm` resolves it: the
 * bus store root stays server-owned and envelopes are appended through
 * the same `appendBusInbox` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox. No real
 * ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_message_graph';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-message-graph-mcp-'));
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
    // projection infer the from-label's provider vendor -> organization.
    ...(vendor === undefined ? {} : {
      channel: 'bus' as const, channel_ref: id,
      sender: { agent_id: from, vendor, human: false, team: true },
      external: false,
    }),
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

interface GraphEdge { id: string; from: string; to: string; count: number; lastAt: string }
interface GraphGroup { id: string; from: string; to: string; count: number; lastAt: string; edges: GraphEdge[] }
interface GraphOrg { name: string; agents: string[]; sent: number; received: number }

/**
 * Six agent-to-agent receipts plus one `leaders` broadcast the projection
 * must exclude: claude↔codex cross-org note exchange, a devin→claude
 * work.post, a peer-a↔peer-b status pair whose labels prove no lane —
 * each a minute apart so `since`/`before` windows land on known receipts.
 * Vendor metadata (`claude`/`codex`/`devin`) is what maps each label to
 * its organization; the unlabeled peers stay `unknown`.
 */
function postTraffic() {
  post('g-1', 'agent:claude', 'agent:codex',
    { kind: 'note', text: 'can you review the rollout?' }, T0, {}, 'claude');
  post('g-2', 'agent:codex', 'agent:claude',
    { kind: 'note', text: 'review done, lgtm', inReplyTo: 'g-1' }, T0 + MIN, {}, 'codex');
  post('g-3', 'agent:devin', 'agent:claude',
    { kind: 'work.post', jobId: 'RQ-GRAPH1', title: 'Ship the graph fixture', claimKeys: ['repo:ashlrai/phantom'] },
    T0 + 2 * MIN, {}, 'devin');
  post('g-4', 'peer-a', 'peer-b',
    { kind: 'note', text: 'standup notes from the pair' }, T0 + 3 * MIN);
  post('g-5', 'peer-b', 'peer-a',
    { kind: 'note', text: 'ack, thanks' }, T0 + 4 * MIN);
  post('g-6', 'agent:claude', 'agent:codex',
    { kind: 'work.result', jobId: 'RQ-GRAPH1', outcome: 'complete' }, T0 + 5 * MIN, {}, 'claude');
  // Broadcasts to `leaders` are never agent-to-agent traffic.
  post('g-7', 'agent:nova', 'leaders',
    { kind: 'note', text: 'fyi for the room' }, T0 + 6 * MIN, {}, 'codex');
}

const groupKey = (group: GraphGroup) => `${group.from}->${group.to}`;

describe('ashlr_agent_bus_message_graph registration', () => {
  it('is a read-class native tool with the shared filter schema and no limit', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        since: { type: 'string' }, before: { type: 'string' },
        agent: { type: 'string' }, with: { type: 'string' },
        kind: { type: 'string' }, priority: { type: 'string' },
        job: { type: 'string' }, thread: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' },
        contains: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' },
        inReplyTo: { type: 'string' }, id: { type: 'string' },
        bodyKind: { type: 'string' }, to: { type: 'string' },
        result: { type: 'string' }, key: { type: 'string' }, repo: { type: 'string' },
      },
    });
    // The aggregate never paginates: `limit` is not a declared argument.
    const properties = (tool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
    expect(properties).not.toHaveProperty('limit');
    expect(properties).not.toHaveProperty('windowMinutes');
  });
});

describe('ashlr_agent_bus_message_graph argument gates', () => {
  it('refuses malformed windows, labels, rooms, enums, grammars, needles, limit and unknown keys before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { since: 'bogus' }, { since: '' }, { since: 5 }, { since: '-1h' },
      { before: 'soon' }, { before: null }, { before: 1_700_000_000_000 },
      { agent: 'has space' }, { agent: '' }, { agent: 5 },
      { with: 'peer' }, // `with` without `agent` — nothing to bind the pairwise rule to
      { agent: 'ops', with: '' }, { agent: 'ops', with: 'has space' }, { agent: 'ops', with: 5 },
      { kind: 'unknown' }, { kind: '' }, { kind: 5 },
      { priority: 'P4' }, { priority: 'p1' }, { priority: 1 },
      { job: 'has space' }, { job: '' }, { job: 5 },
      { thread: 'has space' }, { thread: '' }, { thread: 5 },
      { channel: 'Bad Room' }, { channel: '' }, { channel: 5 },
      { topic: 'has space' }, { topic: 'group:ops' }, { topic: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 },
      { from: 'has space' }, { from: '' }, { from: 5 },
      { excludeFrom: 'has space' }, { excludeFrom: '' }, { excludeFrom: 5 },
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { inReplyTo: 5 },
      { id: 'has space' }, { id: '' }, { id: 5 },
      { bodyKind: 'has space' }, { bodyKind: '' }, { bodyKind: 5 },
      { to: 'has space' }, { to: '' }, { to: 5 },
      { result: 'done' }, { result: 'COMPLETE' }, { result: '' }, { result: 5 },
      { key: 'has space' }, { key: '' }, { key: 'repo:' }, { key: 'repo:single' }, { key: 5 },
      { repo: 'has space' }, { repo: '' }, { repo: 'single' }, { repo: 'a/b/c' }, { repo: 5 },
      // The aggregate never paginates — `limit` is refused, never ignored.
      { limit: 5 }, { limit: 0 }, { limit: '10' },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'matched', 'after', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
    // No argument is required: the bare read is the whole graph.
    const bare = await callNativeTool(NAME, {});
    expect(bare.isError).not.toBe(true);
    expect(payload(bare)['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_message_graph read', () => {
  it('reports a verified-empty store on a missing bus — honest empty, never an invented error', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('fleet.message-graph.v1');
    expect(page['source']).toBe('missing');
    // A verified-absent store is an honest empty graph — empty lists and a
    // zero message count, never nulls (those are reserved for `unavailable`).
    expect(page['organizations']).toEqual([]);
    expect(page['groups']).toEqual([]);
    expect(page['messages']).toBe(0);
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('aggregates agent-to-agent receipts into organization groups with honest counts', async () => {
    postTraffic();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['source']).toBe('available');
    expect(page['messages']).toBe(6);
    expect(page['skipped']).toBe(0);
    const groups = page['groups'] as GraphGroup[];
    const orgs = page['organizations'] as GraphOrg[];
    expect(orgs).not.toBeNull();
    expect(groups).not.toBeNull();
    const byKey = Object.fromEntries(groups.map(group => [groupKey(group), group]));
    // claude↔codex is Anthropic↔OpenAI; devin→claude is Cognition→Anthropic;
    // the unlabeled peer pair stays unknown→unknown. The leaders broadcast
    // never became traffic. Agent names arrive stripped of the `agent:` prefix.
    expect(groups.map(groupKey).sort()).toEqual([
      'Anthropic->OpenAI', 'Cognition->Anthropic', 'OpenAI->Anthropic', 'unknown->unknown',
    ]);
    expect(byKey['Anthropic->OpenAI']).toMatchObject({ count: 2 });
    expect(byKey['OpenAI->Anthropic']).toMatchObject({ count: 1 }); // only g-2 codex→claude
    expect(byKey['Cognition->Anthropic']).toMatchObject({ count: 1 });
    expect(byKey['unknown->unknown'].count).toBe(2);
    // Every org reports its agents and sent/received tallies, in provider order.
    expect(orgs.map(org => org.name)).toEqual(['Anthropic', 'OpenAI', 'Cognition', 'unknown']);
    const anthropic = orgs.find(org => org.name === 'Anthropic')!;
    expect(anthropic.agents).toEqual(['claude']);
    expect(anthropic.sent).toBe(2); // g-1, g-6
    expect(anthropic.received).toBe(2); // g-2 codex, g-3 devin
    const openai = orgs.find(org => org.name === 'OpenAI')!;
    expect(openai.agents).toEqual(['codex']);
    expect(openai.sent).toBe(1); // g-2
    expect(openai.received).toBe(2); // g-1, g-6
    const cognition = orgs.find(org => org.name === 'Cognition')!;
    expect(cognition.agents).toEqual(['devin']);
    expect(cognition.sent).toBe(1); // g-3
    expect(cognition.received).toBe(0);
    const unknown = orgs.find(org => org.name === 'unknown')!;
    expect(unknown.agents.sort()).toEqual(['peer-a', 'peer-b']);
    expect(unknown.sent).toBe(2);
    expect(unknown.received).toBe(2);
    // No message bodies ever leave the projection — names, counts, times only.
    expect(JSON.stringify(page)).not.toContain('rollout');
    expect(JSON.stringify(page)).not.toContain('standup notes');
  });

  it('applies the shared phm messages filters before the organization fold', async () => {
    postTraffic();
    const read = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['source'], JSON.stringify(args)).toBe('available');
      return {
        messages: page['messages'] as number,
        keys: ((page['groups'] as GraphGroup[] | null) ?? []).map(groupKey),
      };
    };

    // job keeps only messages naming that job — the work.post and its result.
    const jobScoped = await read({ job: 'RQ-GRAPH1' });
    expect(jobScoped.messages).toBe(2);
    expect(jobScoped.keys.sort()).toEqual(['Anthropic->OpenAI', 'Cognition->Anthropic']);
    expect((await read({ job: 'RQ-NOPE' })).messages).toBe(0);

    // bodyKind keeps only bodies carrying that exact discriminator — the
    // four notes here; the work.post and work.result never match 'note'.
    expect((await read({ bodyKind: 'note' })).messages).toBe(4);
    expect((await read({ bodyKind: 'work.post' })).messages).toBe(1);
    expect((await read({ bodyKind: 'work.result' })).messages).toBe(1);
    expect((await read({ kind: 'blocker' })).messages).toBe(0);

    // contains searches the scrubbed one-line summary.
    expect((await read({ contains: 'ROLLOUT' })).messages).toBe(1);
    expect((await read({ contains: 'no such words' })).messages).toBe(0);

    // agent narrows to one agent's sent-or-received traffic.
    expect((await read({ agent: 'agent:claude' })).messages).toBe(4);
    expect((await read({ agent: 'ghost' })).messages).toBe(0);

    // since/before compose into one [since, before) window on receipt time.
    expect((await read({ since: new Date(T0 + 2 * MIN).toISOString() })).messages).toBe(4);
    expect((await read({ before: new Date(T0 + 3 * MIN).toISOString() })).messages).toBe(3);
    expect((await read({ since: new Date(T0 + 1 * MIN).toISOString(),
      before: new Date(T0 + 4 * MIN).toISOString() })).messages).toBe(3);

    // result keeps only work.result receipts reporting that outcome.
    const resultScoped = await read({ result: 'complete' });
    expect(resultScoped.messages).toBe(1);
    expect(resultScoped.keys).toEqual(['Anthropic->OpenAI']);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty graph', async () => {
    postTraffic();
    // A malformed snapshot file fails the store read — unavailable with
    // null organizations/groups/messages, never an invented empty graph.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['source']).toBe('unavailable');
    expect(page['organizations']).toBeNull();
    expect(page['groups']).toBeNull();
    expect(page['messages']).toBeNull();
  });
});
