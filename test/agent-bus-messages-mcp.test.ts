/**
 * ashlr_agent_bus_messages: the fleet-wide agent-to-agent message
 * timeline over the native MCP surface — the same `readAgentMessages`
 * projection `phm messages`, `phm agents messages`, `phm bus recent`,
 * GET /api/verse/agent-bus/messages and the desktop Messages/Org panes
 * serve, and the same read the isolated fleet server's
 * `fleet_agent_messages` wraps — so an MCP-connected agent can answer
 * "what did every agent say in the last hour, classified by kind, with
 * its conversation/job/pr links" without shelling out to `phm` or
 * regrouping raw envelopes itself.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, and the shared secret scrub every native result passes — while
 * the read itself runs against the hermetic ASHLR_HOME exactly as `phm`
 * resolves it: the bus store, identity registry, hold table and feed
 * roots stay server-owned and envelopes are appended through the same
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

const NAME = 'ashlr_agent_bus_messages';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-messages-mcp-'));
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
  at: number, over: Record<string, unknown> = {}) {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 86_400_000, body: body as BusEnvelope['body'], ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => at }).status).toBe('posted');
}

/**
 * Six messages across every classified kind and conversation shape: an
 * answered job thread (ask + reply), a blocked job thread (work.post +
 * failed work.result), a lone ask, a channel status post under a
 * declared thread label and a done job thread — each a minute apart so
 * `since`/`before` windows land on known rows.
 */
function postTimeline() {
  // job:RQ-MSG1 — leader announces, claude answers: ask then reply.
  post('msg-1', 'agent:leader', 'agent:claude',
    { kind: 'work.post', jobId: 'RQ-MSG1', title: 'Ship the parser fix', claimKeys: ['repo:ashlrai/phantom'] },
    T0, { priority: 'P1' });
  post('msg-2', 'agent:claude', 'agent:leader',
    { kind: 'note', text: 'parser fix is on it', inReplyTo: 'msg-1' }, T0 + MIN);
  // job:RQ-MSG2 — a failed work.result classifies blocker.
  post('msg-3', 'agent:peer-a', 'agent:peer-b',
    { kind: 'work.post', jobId: 'RQ-MSG2', title: 'Migrate the queue', claimKeys: ['queue:q'] },
    T0 + 2 * MIN);
  post('msg-4', 'agent:peer-b', 'agent:peer-a',
    { kind: 'work.result', jobId: 'RQ-MSG2', outcome: 'failed', reason: 'tier-ceiling' },
    T0 + 3 * MIN);
  // msg-5 — a lone ask waiting on nova (pair-rooted, no declared thread).
  post('msg-5', 'agent:zai', 'agent:nova',
    { kind: 'note', text: 'can you review the rollout?' }, T0 + 4 * MIN);
  // t-freeze — a channel-addressed status post under a declared thread.
  post('msg-6', 'agent:leader', 'group:eng:alerts',
    { kind: 'note', text: 'deploy freeze starting now', thread: 't-freeze' },
    T0 + 5 * MIN, { priority: 'P0' });
}

interface MessageRow {
  id: string; ts: string; priority: string; kind: string; summary: string;
  conversation: string; job: string | null; pr: string | null;
  from: { name: string; lane: string | null };
  to: { name: string; lane: string | null };
  jobState?: { jobId: string; feed: string };
}

describe('ashlr_agent_bus_messages registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect((tool!.inputSchema as { required?: unknown }).required).toBeUndefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        since: { type: 'string' }, before: { type: 'string' },
        agent: { type: 'string' }, with: { type: 'string' },
        kind: { type: 'string' }, priority: { type: 'string' },
        job: { type: 'string' }, thread: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' },
        contains: { type: 'string' }, from: { type: 'string' },
        excludeFrom: { type: 'string' }, inReplyTo: { type: 'string' },
        id: { type: 'string' }, bodyKind: { type: 'string' },
        to: { type: 'string' }, result: { type: 'string' },
        key: { type: 'string' }, repo: { type: 'string' },
        limit: { type: 'integer' },
      },
    });
  });
});

describe('ashlr_agent_bus_messages argument gates', () => {
  it('refuses malformed limits, enums, labels, grammars and times before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { limit: 0 }, { limit: 1025 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { kind: 'bogus' }, { kind: 'ASK' }, { kind: '' }, { kind: 5 },
      { result: 'bogus' }, { result: 'FAILED' }, { result: '' }, { result: 5 },
      { key: 'not-a-key' }, { key: 'repo:' }, { key: 'has space' }, { key: '' }, { key: 5 },
      { repo: 'not-a-repo' }, { repo: 'has space' }, { repo: 'a/b/c' }, { repo: '' }, { repo: 5 },
      { agent: 'has space' }, { agent: '' }, { agent: 5 }, { agent: 'x'.repeat(129) },
      { job: 'has space' }, { thread: 'has space' }, { thread: '' },
      { from: 'has space' }, { excludeFrom: '' }, { to: 5 },
      { with: 'has space' }, { with: 'agent:peer' }, // `with` without `agent` — nothing to narrow
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { id: 'has space' }, { id: '' },
      { bodyKind: 'has space' }, { bodyKind: 5 },
      { channel: 'Bad Channel' }, { channel: '-lead' }, { topic: 'has space' }, { topic: '' },
      { priority: 'P9' }, { priority: 'p1' }, { priority: 0 },
      { since: 123 }, { since: '-1h' }, { before: 'soon' }, { since: '9999999d' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'extra', 'after', 'matched']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_messages read', () => {
  it('reports a verified-empty store on a missing bus — never an invented error', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('agent-messages.v1');
    expect(page['source']).toBe('missing');
    expect(page['messages']).toEqual([]);
    expect(page['matched']).toBe(0);
    expect(page['omitted']).toBe(0);
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists every classified message newest-first with kind, conversation, job and sender detail', async () => {
    postTimeline();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['source']).toBe('available');
    expect(page['matched']).toBe(6);
    expect(page['omitted']).toBe(0);
    expect(page['skipped']).toBe(0);
    const messages = page['messages'] as MessageRow[];
    expect(messages.map(m => m.id))
      .toEqual(['msg-6', 'msg-5', 'msg-4', 'msg-3', 'msg-2', 'msg-1']);
    const byId = Object.fromEntries(messages.map(m => [m.id, m]));
    // Classified kinds: work.post asks, the reply answers, the failed
    // result blocks, the lone note with '?' asks, the freeze note is a
    // status.
    expect(byId['msg-1']).toMatchObject({ kind: 'ask', priority: 'P1', conversation: 'job:RQ-MSG1', job: 'RQ-MSG1' });
    expect(byId['msg-1']!.summary).toContain('Ship the parser fix');
    expect(byId['msg-1']!.jobState).toMatchObject({ jobId: 'RQ-MSG1' });
    expect(byId['msg-2']).toMatchObject({ kind: 'reply', conversation: 'job:RQ-MSG1', job: null });
    expect(byId['msg-2']!.from).toMatchObject({ name: 'claude' });
    expect(byId['msg-3']).toMatchObject({ kind: 'ask', conversation: 'job:RQ-MSG2', job: 'RQ-MSG2' });
    expect(byId['msg-4']).toMatchObject({ kind: 'blocker', summary: 'failed: tier-ceiling', conversation: 'job:RQ-MSG2', job: 'RQ-MSG2' });
    expect(byId['msg-5']).toMatchObject({ kind: 'ask', conversation: 'pair:nova|zai', job: null });
    expect(byId['msg-6']).toMatchObject({ kind: 'status', priority: 'P0', conversation: 't-freeze', job: null });
    expect(byId['msg-6']!.to).toMatchObject({ name: 'group:eng:alerts' });
  });

  it('applies the projection filters — agent, with, kinds, priority, job, thread, ids, room, parties, window, contains, limit', async () => {
    registerAgentIdentity({ handle: 'claude' }, { root: fleetRoot });
    postTimeline();
    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['source'], JSON.stringify(args)).toBe('available');
      return (page['messages'] as MessageRow[]).map(m => m.id);
    };

    // The agent filter resolves through the registry and keeps traffic the
    // agent sent OR received: 'agent:claude' names the same identity as the
    // 'claude' label, so claude's inbound msg-1 and outbound msg-2 both list.
    expect(await ids({ agent: 'claude' })).toEqual(['msg-2', 'msg-1']);
    expect(await ids({ agent: 'agent:claude' })).toEqual(['msg-2', 'msg-1']);
    expect(await ids({ agent: 'leader' })).toEqual(['msg-6', 'msg-2', 'msg-1']);
    expect(await ids({ agent: 'peer-a' })).toEqual(['msg-4', 'msg-3']);
    // `with` narrows agent to the two-way exchange — both directions count.
    expect(await ids({ agent: 'leader', with: 'claude' })).toEqual(['msg-2', 'msg-1']);
    expect(await ids({ agent: 'leader', with: 'peer-a' })).toEqual([]);
    // Classified-kind and band filters.
    expect(await ids({ kind: 'ask' })).toEqual(['msg-5', 'msg-3', 'msg-1']);
    expect(await ids({ kind: 'reply' })).toEqual(['msg-2']);
    expect(await ids({ kind: 'blocker' })).toEqual(['msg-4']);
    expect(await ids({ kind: 'status' })).toEqual(['msg-6']);
    expect(await ids({ priority: 'P0' })).toEqual(['msg-6']);
    expect(await ids({ priority: 'P1' })).toEqual(['msg-1']);
    // Job keeps the whole job:<id> conversation — the reply cites no job
    // itself but sits in the bucket.
    expect(await ids({ job: 'RQ-MSG1' })).toEqual(['msg-2', 'msg-1']);
    expect(await ids({ job: 'RQ-MSG2' })).toEqual(['msg-4', 'msg-3']);
    expect(await ids({ job: 'RQ-NOPE' })).toEqual([]);
    // thread keeps only note/context bodies carrying the v2 label.
    expect(await ids({ thread: 't-freeze' })).toEqual(['msg-6']);
    expect(await ids({ thread: 'job:RQ-MSG1' })).toEqual([]);
    // bodyKind/result keep the raw-body discriminators.
    expect(await ids({ bodyKind: 'work.post' })).toEqual(['msg-3', 'msg-1']);
    expect(await ids({ bodyKind: 'note' })).toEqual(['msg-6', 'msg-5', 'msg-2']);
    expect(await ids({ result: 'failed' })).toEqual(['msg-4']);
    expect(await ids({ result: 'complete' })).toEqual([]);
    // key keeps the bodies declaring a claim key overlapping the v2 key —
    // msg-1's work.post announces repo:ashlrai/phantom, msg-3's queue:q;
    // every other body declares none and a key-shaped string in free text
    // is not a declaration.
    expect(await ids({ key: 'repo:ashlrai/phantom' })).toEqual(['msg-1']);
    expect(await ids({ key: 'path:ashlrai/phantom:src/**' })).toEqual(['msg-1']);
    expect(await ids({ key: 'queue:q' })).toEqual(['msg-3']);
    expect(await ids({ key: 'repo:other/x' })).toEqual([]);
    // A path glob may carry spaces — the claim-key grammar, not the
    // printable-label bound, validates this argument.
    expect(await ids({ key: 'path:ashlrai/phantom:my dir/**' })).toEqual(['msg-1']);
    expect(await ids({ key: 'repo:ashlrai/phantom', kind: 'reply' })).toEqual([]);
    expect(await ids({ key: 'repo:ashlrai/phantom', job: 'RQ-MSG1' })).toEqual(['msg-1']);
    // repo keeps the bodies provably scoping to that repository — msg-1's
    // work.post declares repo:ashlrai/phantom in claimKeys; msg-3's queue:q
    // names no repo and every other body carries no repo evidence, so a
    // repo slug in free text would never match either.
    expect(await ids({ repo: 'ashlrai/phantom' })).toEqual(['msg-1']);
    expect(await ids({ repo: 'Ashlrai/Phantom' })).toEqual(['msg-1']);
    expect(await ids({ repo: 'other/x' })).toEqual([]);
    expect(await ids({ repo: 'ashlrai/phantom', kind: 'reply' })).toEqual([]);
    expect(await ids({ repo: 'ashlrai/phantom', job: 'RQ-MSG1' })).toEqual(['msg-1']);
    // since/before compose into one [since, before) window on receivedAt.
    expect(await ids({ since: new Date(T0 + 2 * MIN).toISOString() }))
      .toEqual(['msg-6', 'msg-5', 'msg-4', 'msg-3']);
    expect(await ids({ before: new Date(T0 + 2 * MIN).toISOString() }))
      .toEqual(['msg-2', 'msg-1']);
    expect(await ids({ since: new Date(T0 + MIN).toISOString(), before: new Date(T0 + 4 * MIN).toISOString() }))
      .toEqual(['msg-4', 'msg-3', 'msg-2']);
    // Identity and citation lookups.
    expect(await ids({ inReplyTo: 'msg-1' })).toEqual(['msg-2']);
    expect(await ids({ id: 'msg-5' })).toEqual(['msg-5']);
    // Room filters decide on the raw addressed-to label.
    expect(await ids({ channel: 'eng' })).toEqual(['msg-6']);
    expect(await ids({ channel: 'eng', topic: 'alerts' })).toEqual(['msg-6']);
    expect(await ids({ topic: 'alerts' })).toEqual(['msg-6']);
    expect(await ids({ topic: 'other' })).toEqual([]);
    // `to` matches the raw addressed-to label through the same
    // agentRefAddressMatcher every bus read applies; 'nova' is no
    // registered identity here, so the literal 'agent:nova' label is the
    // spelling that reaches msg-5.
    expect(await ids({ to: 'agent:nova' })).toEqual(['msg-5']);
    expect(await ids({ to: 'group:eng:alerts' })).toEqual(['msg-6']);
    // Sender filters decide on the sender only.
    expect(await ids({ from: 'claude' })).toEqual(['msg-2']);
    expect(await ids({ from: 'agent:peer-b' })).toEqual(['msg-4']);
    expect(await ids({ excludeFrom: 'claude' })).toEqual(['msg-6', 'msg-5', 'msg-4', 'msg-3', 'msg-1']);
    // contains searches the scrubbed one-line summary, case-insensitively.
    // msg-1's title and msg-2's reply text both carry the phrase.
    expect(await ids({ contains: 'parser fix' })).toEqual(['msg-2', 'msg-1']);
    expect(await ids({ contains: 'ROLLOUT' })).toEqual(['msg-5']);
    expect(await ids({ contains: 'no such words' })).toEqual([]);
    // The page bound: matched still reports the true filtered total.
    const page = payload(await callNativeTool(NAME, { limit: 2 }));
    expect((page['messages'] as MessageRow[]).map(m => m.id)).toEqual(['msg-6', 'msg-5']);
    expect(page['matched']).toBe(6);
    expect(page['omitted']).toBe(4);
  });

  it('keeps unavailable honest — a damaged store never reads as a clean timeline', async () => {
    postTimeline();
    // A malformed snapshot file fails the store read — the projection's
    // own verdict passes through: source 'unavailable' with the empty
    // page it scanned, never an invented populated timeline or a
    // thrown error.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['source']).toBe('unavailable');
    expect(page['messages']).toEqual([]);
    expect(page['matched']).toBe(0);
    expect(page['omitted']).toBe(0);
    expect(page['skipped']).toBe(0);
  });
});
