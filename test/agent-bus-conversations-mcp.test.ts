/**
 * ashlr_agent_bus_conversations: the shared agent-to-agent conversation
 * thread rollup over the native MCP surface — the same
 * `readAgentConversations` projection `phm agents conversations`,
 * `ashlr agents conversations --frame <cli>`,
 * GET /api/verse/fleet/control/agent-conversations and the isolated
 * fleet server's `fleet_agent_conversations` serve, so an MCP-connected
 * agent can answer "which threads are agents waiting on each other in,
 * who owes whom a reply, which thread is blocked or done, and what moved
 * lately" — with the projection's own filters — without shelling out to
 * `phm` or regrouping raw messages itself.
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

const NAME = 'ashlr_agent_bus_conversations';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-conversations-mcp-'));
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
 * Five threads across every state: an answered job thread, a blocked job
 * thread, a done job thread, a lone waiting ask and a done custom-labelled
 * channel post — each last activity a minute apart so `since`/`before`
 * windows land on known threads.
 */
function postThreads() {
  // job:RQ-CONV1 — leader asks, claude replies: answered, jobs ['RQ-CONV1'].
  post('cv-1', 'agent:leader', 'agent:claude',
    { kind: 'work.post', jobId: 'RQ-CONV1', title: 'Ship the parser fix', claimKeys: ['repo:ashlrai/phantom'] },
    T0, { priority: 'P1' });
  post('cv-2', 'agent:claude', 'agent:leader',
    { kind: 'note', text: 'parser fix is on it', inReplyTo: 'cv-1' }, T0 + MIN);
  // job:RQ-CONV2 — a failed work.result leaves the thread blocked.
  post('cv-3', 'agent:peer-a', 'agent:peer-b',
    { kind: 'work.post', jobId: 'RQ-CONV2', title: 'Migrate the queue', claimKeys: ['queue:q'] },
    T0 + 2 * MIN);
  post('cv-4', 'agent:peer-b', 'agent:peer-a',
    { kind: 'work.result', jobId: 'RQ-CONV2', outcome: 'failed', reason: 'tier-ceiling' },
    T0 + 3 * MIN);
  // job:RQ-CONV3 — a complete work.result closes the thread done.
  post('cv-5', 'agent:peer-c', 'agent:peer-d',
    { kind: 'work.post', jobId: 'RQ-CONV3', title: 'Docs pass', claimKeys: ['repo:docs'] },
    T0 + 4 * MIN);
  post('cv-6', 'agent:peer-d', 'agent:peer-c',
    { kind: 'work.result', jobId: 'RQ-CONV3', outcome: 'complete' }, T0 + 5 * MIN);
  // cv-7 — a lone ask waiting on nova (pair-rooted, no declared thread).
  post('cv-7', 'agent:zai', 'agent:nova',
    { kind: 'note', text: 'can you review the rollout?' }, T0 + 6 * MIN);
  // t-freeze — a channel-addressed status post under a declared thread label.
  post('cv-8', 'agent:leader', 'group:eng:alerts',
    { kind: 'note', text: 'deploy freeze starting now', thread: 't-freeze' },
    T0 + 7 * MIN, { priority: 'P0' });
}

interface ThreadRow {
  id: string; state: string; stateText: string; messageCount: number;
  subject: string; lastAt: string; jobs: string[];
  waiting: { on: string; since: string; ms: number } | null;
  participants: { name: string; label: string; known: boolean; node: string | null }[];
  messages: { id: string; at: string; from: string; to: string; kind: string; subject: string;
    priority?: string; inReplyTo?: string; thread?: string; bodyKind?: string; result?: string; topic?: string }[];
}

describe('ashlr_agent_bus_conversations registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        agent: { type: 'string' }, waiting: { type: 'boolean' }, blocked: { type: 'boolean' },
        state: { type: 'string' }, job: { type: 'string' }, waitingOn: { type: 'string' },
        since: { type: 'string' }, before: { type: 'string' }, contains: { type: 'string' },
        inReplyTo: { type: 'string' }, id: { type: 'string' },
        channel: { type: 'string' }, topic: { type: 'string' }, priority: { type: 'string' },
        from: { type: 'string' }, excludeFrom: { type: 'string' }, to: { type: 'string' },
        with: { type: 'string' }, thread: { type: 'string' }, bodyKind: { type: 'string' },
        result: { type: 'string' }, kind: { type: 'string' }, key: { type: 'string' },
        repo: { type: 'string' }, limit: { type: 'integer' },
      },
    });
  });
});

describe('ashlr_agent_bus_conversations argument gates', () => {
  it('refuses malformed limits, enums, labels, grammars and times before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { limit: 0 }, { limit: 1025 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { state: 'WAITING' }, { state: 'open' }, { state: 5 }, { state: null },
      { kind: 'bogus' }, { kind: 'ASK' }, { kind: '' }, { kind: 5 },
      { result: 'bogus' }, { result: 'FAILED' }, { result: '' }, { result: 5 },
      { agent: 'has space' }, { agent: '' }, { agent: 5 }, { agent: 'x'.repeat(129) },
      { job: 'has space' }, { waitingOn: 'has space' }, { waitingOn: 5 },
      { waiting: 'yes' }, { waiting: 1 }, { waiting: null }, { blocked: 'no' }, { blocked: 0 },
      { since: 123 }, { since: '-1h' }, { before: 'soon' }, { since: '9999999d' },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { inReplyTo: 'has space' }, { inReplyTo: '' }, { id: 'has space' }, { id: '' },
      { channel: 'Bad Channel' }, { channel: '-lead' }, { topic: 'has space' }, { topic: '' },
      { priority: 'P9' }, { priority: 'p1' }, { priority: 0 },
      { from: 'has space' }, { excludeFrom: '' }, { to: 5 },
      { with: 'has space' }, { with: 'agent:peer' }, // `with` without `agent` — nothing to narrow
      { thread: 'has space' }, { thread: '' }, { bodyKind: 'has space' }, { bodyKind: 5 },
      { key: 'has space' }, { key: '' }, { key: 5 }, { key: 'queue:' },
      { repo: 'has space' }, { repo: '' }, { repo: 'a/b/c' }, { repo: 5 }, { repo: null },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'extra', 'matched', 'after']) {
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

describe('ashlr_agent_bus_conversations read', () => {
  it('reports a verified-empty store on a missing bus — never an invented error', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['schema']).toBe('agents.conversations.v1');
    expect(page['version']).toBe(1);
    expect(page['source']).toBe('missing');
    expect(page['conversations']).toEqual([]);
    expect(page['matched']).toBe(0);
    expect(page['omitted']).toBe(0);
    expect(page['waiting']).toBe(0);
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('groups bus mail into threads with honest states, counts and member detail', async () => {
    postThreads();
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['source']).toBe('available');
    expect(page['matched']).toBe(5);
    expect(page['omitted']).toBe(0);
    expect(page['waiting']).toBe(1);
    expect(page['skipped']).toBe(0);
    const threads = page['conversations'] as ThreadRow[];
    // Longest-waiting first, then newest last activity: the lone ask leads,
    // the answered job thread trails.
    expect(threads.map(thread => thread.id))
      .toEqual(['cv-7', 't-freeze', 'job:RQ-CONV3', 'job:RQ-CONV2', 'job:RQ-CONV1']);
    const byId = Object.fromEntries(threads.map(thread => [thread.id, thread]));
    expect(byId['cv-7']).toMatchObject({ state: 'waiting', stateText: 'waiting for reply', messageCount: 1 });
    expect(byId['cv-7']!.waiting).toMatchObject({ on: 'nova' });
    expect(byId['t-freeze']).toMatchObject({ state: 'done', messageCount: 1, jobs: [] });
    expect(byId['job:RQ-CONV1']).toMatchObject({ state: 'answered', messageCount: 2, jobs: ['RQ-CONV1'] });
    expect(byId['job:RQ-CONV2']).toMatchObject({ state: 'blocked', stateText: 'blocked', jobs: ['RQ-CONV2'] });
    expect(byId['job:RQ-CONV3']).toMatchObject({ state: 'done', jobs: ['RQ-CONV3'] });
    // Member detail: kinds, the own-property inReplyTo citation and the
    // declared thread bucket ride each message.
    const conv1 = byId['job:RQ-CONV1']!;
    expect(conv1.messages.map(m => [m.id, m.kind])).toEqual([['cv-1', 'ask'], ['cv-2', 'reply']]);
    expect(conv1.messages[1]).toMatchObject({ inReplyTo: 'cv-1', from: 'claude', to: 'leader' });
    expect(conv1.messages[0]).toMatchObject({ thread: 'job:RQ-CONV1', priority: 'P1' });
    const freeze = byId['t-freeze']!;
    expect(freeze.messages[0]).toMatchObject({ to: 'group:eng:alerts', topic: 'alerts', bodyKind: 'note', thread: 't-freeze' });
    expect(freeze.messages[0]!.priority).toBe('P0');
  });

  it('applies the projection filters — agent, states, job, kind, result, contains, window, ids, room, priority, parties, limit', async () => {
    registerAgentIdentity({ handle: 'claude' }, { root: fleetRoot });
    postThreads();
    const ids = async (args: Record<string, unknown>) => {
      const page = payload(await callNativeTool(NAME, args));
      expect(page['source'], JSON.stringify(args)).toBe('available');
      return (page['conversations'] as ThreadRow[]).map(thread => thread.id);
    };

    // The agent filter resolves through the registry: 'agent:claude' names
    // the same identity as the 'claude' participant label.
    expect(await ids({ agent: 'claude' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ agent: 'agent:claude' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ agent: 'leader' })).toEqual(['t-freeze', 'job:RQ-CONV1']);
    expect(await ids({ agent: 'peer-a' })).toEqual(['job:RQ-CONV2']);
    // State filters: the booleans are the shortcuts, `state` the general
    // form; a contradictory pair is an honest empty list.
    expect(await ids({ waiting: true })).toEqual(['cv-7']);
    expect(await ids({ state: 'waiting' })).toEqual(['cv-7']);
    expect(await ids({ state: 'answered' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ blocked: true })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ state: 'blocked' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ state: 'done' })).toEqual(['t-freeze', 'job:RQ-CONV3']);
    expect(await ids({ waiting: true, state: 'done' })).toEqual([]);
    // Job, classified-kind and work-result member filters keep whole threads.
    expect(await ids({ job: 'RQ-CONV2' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ job: 'RQ-NOPE' })).toEqual([]);
    expect(await ids({ kind: 'blocker' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ kind: 'ask' })).toEqual(['cv-7', 'job:RQ-CONV3', 'job:RQ-CONV2', 'job:RQ-CONV1']);
    expect(await ids({ result: 'failed' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ result: 'complete' })).toEqual(['job:RQ-CONV3']);
    // contains searches member subjects, never bodies.
    expect(await ids({ contains: 'rollout' })).toEqual(['cv-7']);
    expect(await ids({ contains: 'ROLLOUT' })).toEqual(['cv-7']);
    expect(await ids({ contains: 'no such words' })).toEqual([]);
    // since/before compose into one [since, before) window on last activity.
    expect(await ids({ since: new Date(T0 + 2 * MIN).toISOString() }))
      .toEqual(['cv-7', 't-freeze', 'job:RQ-CONV3', 'job:RQ-CONV2']);
    expect(await ids({ before: new Date(T0 + 4 * MIN).toISOString() }))
      .toEqual(['job:RQ-CONV2', 'job:RQ-CONV1']);
    expect(await ids({ since: new Date(T0 + 2 * MIN).toISOString(), before: new Date(T0 + 4 * MIN).toISOString() }))
      .toEqual(['job:RQ-CONV2']);
    // Identity and bucket lookups.
    expect(await ids({ inReplyTo: 'cv-1' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ id: 'cv-7' })).toEqual(['cv-7']);
    expect(await ids({ thread: 't-freeze' })).toEqual(['t-freeze']);
    expect(await ids({ thread: 'job:RQ-CONV2' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ bodyKind: 'work.post' })).toEqual(['job:RQ-CONV3', 'job:RQ-CONV2', 'job:RQ-CONV1']);
    // Room filters decide on the member's addressed-to label.
    expect(await ids({ channel: 'eng' })).toEqual(['t-freeze']);
    expect(await ids({ channel: 'eng', topic: 'alerts' })).toEqual(['t-freeze']);
    expect(await ids({ topic: 'alerts' })).toEqual(['t-freeze']);
    expect(await ids({ topic: 'other' })).toEqual([]);
    expect(await ids({ priority: 'P0' })).toEqual(['t-freeze']);
    expect(await ids({ priority: 'P1' })).toEqual(['job:RQ-CONV1']);
    // Sender filters and the pairwise `with` rule.
    expect(await ids({ from: 'claude' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ from: 'peer-b' })).toEqual(['job:RQ-CONV2']);
    expect(await ids({ excludeFrom: 'claude' })).toEqual(['cv-7', 't-freeze', 'job:RQ-CONV3', 'job:RQ-CONV2']);
    expect(await ids({ to: 'nova' })).toEqual(['cv-7']);
    expect(await ids({ to: 'group:eng:alerts' })).toEqual(['t-freeze']);
    expect(await ids({ agent: 'leader', with: 'claude' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ agent: 'leader', with: 'peer-a' })).toEqual([]);
    // waitingOn keeps the waiting threads one agent owes a reply on.
    expect(await ids({ waitingOn: 'nova' })).toEqual(['cv-7']);
    expect(await ids({ waitingOn: 'claude' })).toEqual([]);
    // repo keeps the threads a member body provably scopes to — cv-1's
    // work.post declares repo:ashlrai/phantom in claimKeys; the queue:-
    // keyed, malformed-keyed and repo-less threads never match, and the
    // slug normalizes case like every sibling --repo read.
    expect(await ids({ repo: 'ashlrai/phantom' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ repo: 'AshlrAI/Phantom' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ repo: 'other/project' })).toEqual([]);
    expect(await ids({ repo: 'ashlrai/phantom', job: 'RQ-CONV1' })).toEqual(['job:RQ-CONV1']);
    expect(await ids({ repo: 'ashlrai/phantom', job: 'RQ-CONV2' })).toEqual([]);
    // The page bound: matched still reports the true filtered total.
    const page = payload(await callNativeTool(NAME, { limit: 2 }));
    expect((page['conversations'] as ThreadRow[]).map(thread => thread.id)).toEqual(['cv-7', 't-freeze']);
    expect(page['matched']).toBe(5);
    expect(page['omitted']).toBe(3);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty thread list', async () => {
    postThreads();
    // A malformed snapshot file fails the store read — unavailable with
    // null counts, never an invented empty list or a thrown error.
    writeFileSync(join(fleetRoot, 'bus-inbox', 'messages.json'), 'not json\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['source']).toBe('unavailable');
    expect(page['conversations']).toBeNull();
    expect(page['matched']).toBeNull();
    expect(page['omitted']).toBeNull();
    expect(page['waiting']).toBeNull();
    expect(page['skipped']).toBe(0);
  });
});
