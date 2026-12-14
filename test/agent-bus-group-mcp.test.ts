/**
 * ashlr_agent_bus_group: the ad-hoc agent-bus group room transcript over
 * the native MCP surface — the same `subscribeGroup`/
 * `subscribeGroupExchange` projection `phm comms bus group read <room>
 * <topic>` and the isolated fleet server's `fleet_bus_group` serve, so an
 * MCP-connected agent can answer "what did this `group:<room>:<topic>`
 * subscription carry" for a room that need not be a registered channel
 * without shelling out to `phm`. Where `ashlr_agent_bus_inbox` pages one
 * agent's addressed mail by routing label and `ashlr_agent_bus_show`
 * resolves one retained envelope, this tool is the room transcript read
 * itself — rooms are created implicitly by publishing, so a room nobody
 * posted to answers an honest empty page, never an unknown-room error.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks, the address-implied filters the room+topic pair
 * already fixes and every malformed filter before any store read, the
 * read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the bus store and identity
 * registry roots stay server-owned and envelopes are appended through the
 * same `appendBusInbox`/`publishGroupMessage` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and
 * identities through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { publishGroupMessage, publishGroupPresence } from '../src/core/fleet/bus-group.js';
import type { BusEnvelope, BusJsonValue } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_group';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-group-mcp-'));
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

interface GroupRow {
  cursor: number;
  receivedAt: number;
  envelope: { id: string; from: string; to: string; body: unknown };
}

function postRoom(room: string, topic: string, id: string, from: string, body: BusJsonValue = { text: `body ${id}` }) {
  expect(publishGroupMessage({ id, room, topic, from, ttl: 120_000, body }, { root: fleetRoot }).status).toBe('posted');
}

function postRaw(id: string, to: string, over: Record<string, unknown> = {}, from = 'agent:nova') {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 120_000,
    body: { kind: 'note', text: `mail ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot }).status).toBe('posted');
}

const ids = (page: Record<string, unknown>) =>
  (page['messages'] as GroupRow[]).map(row => row.envelope.id);

describe('ashlr_agent_bus_group registration', () => {
  it('is a read-class native tool requiring room and topic with the shared grammar', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['room', 'topic'], additionalProperties: false,
      properties: {
        room: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        kind: { enum: ['task', 'result', 'review', 'status', 'question'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
        repo: { type: 'string' },
      },
    });
  });
});

describe('ashlr_agent_bus_group argument gates', () => {
  it('refuses a missing or malformed room or topic before any store read', async () => {
    for (const args of [
      {}, { room: 'ops' }, { topic: 'general' },
      { room: 5, topic: 'general' }, { room: '', topic: 'general' },
      { room: 'Has Space', topic: 'general' }, { room: 'UPPER', topic: 'general' },
      { room: '-lead', topic: 'general' }, { room: 'x'.repeat(33), topic: 'general' },
      { room: 'ops', topic: 5 }, { room: 'ops', topic: '' }, { room: 'ops', topic: 'Has Space' },
      { room: 'ops', topic: 'UPPER' }, { room: 'ops', topic: '-lead' }, { room: 'ops', topic: 'x'.repeat(33) },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'extra', 'agent']) {
      const result = await callNativeTool(NAME, { room: 'ops', topic: 'general', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses the address-implied filters the room+topic pair already fixes', async () => {
    for (const key of ['to', 'channel', 'groupTopic']) {
      const result = await callNativeTool(NAME, { room: 'ops', topic: 'general', [key]: 'ops' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed page bounds and filter values before any store read', async () => {
    for (const args of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { priority: 'P9' }, { priority: 'p0' }, { kind: 'bogus' }, { kind: 'dm' },
      { result: 'bogus' }, { result: 'released' },
      { thread: 'has space' }, { thread: '' }, { job: 'has space' },
      { key: 'not a claim key' }, { key: '' }, { key: 'repo:' }, { key: 'path:a/b:../x' },
      { key: 5 }, { key: null },
      { repo: 'not a repo' }, { repo: 'a/b/c' }, { repo: '' }, { repo: '/leading' },
      { repo: 5 }, { repo: null },
      { from: 5 }, { excludeFrom: null }, { with: 'has space' }, { with: '' },
      { id: 'has space' }, { id: '' }, { inReplyTo: 'has space' }, { inReplyTo: 5 },
      { bodyKind: 'has space' }, { bodyKind: 5 },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      const result = await callNativeTool(NAME, { room: 'ops', topic: 'general', ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { room: 'ops', topic: 'general' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
  });
});

describe('ashlr_agent_bus_group read', () => {
  it('answers an honest empty page for a room nobody posted to — never an unknown-room error', async () => {
    const page = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general' }));
    expect(page['status']).toBe('ok');
    expect(page['room']).toBe('ops');
    expect(page['topic']).toBe('general');
    expect(page['messages']).toEqual([]);
    expect(page['returnedMessages']).toBe(0);
    expect(typeof page['nextCursor']).toBe('number');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('returns only rows addressed to the room+topic subscription', async () => {
    postRoom('ops', 'general', 'm-1', 'agent:sender', { text: 'ping' });
    postRoom('ops', 'alerts', 'm-2', 'agent:sender', { text: 'other topic' });
    postRoom('dev', 'general', 'm-3', 'agent:sender', { text: 'other room' });
    postRaw('m-dm', 'agent:someone', {}, 'agent:sender');

    const page = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general' }));
    expect(page['status']).toBe('ok');
    expect(ids(page)).toEqual(['m-1']);
    expect(page['returnedMessages']).toBe(1);
    const row = (page['messages'] as GroupRow[])[0]!;
    expect(row.envelope.to).toBe('group:ops:general');
    expect(row.envelope.from).toBe('agent:sender');
  });

  it('keeps group.presence heartbeats as retained rows — bodyKind narrows them out', async () => {
    postRoom('ops', 'general', 'm-msg', 'agent:sender', { text: 'ping' });
    expect(publishGroupPresence({ room: 'ops', topic: 'general', id: 'm-hb', member: 'agent:bot', state: 'online' }, { root: fleetRoot }).status).toBe('posted');

    const all = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general' }));
    expect(ids(all).sort()).toEqual(['m-hb', 'm-msg']);

    const payloads = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', bodyKind: 'group.message' }));
    expect(ids(payloads)).toEqual(['m-msg']);
  });

  it('pages with after/limit and reports matched only when asked', async () => {
    for (const id of ['m-1', 'm-2', 'm-3']) postRoom('ops', 'general', id, 'agent:sender');

    const plain = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', limit: 2 }));
    expect(plain['status']).toBe('ok');
    expect(plain['messages']).toHaveLength(2);
    // matched is absent unless requested — no invented total.
    expect('matched' in plain).toBe(false);

    const counted = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', limit: 2, matched: true }));
    expect(counted['status']).toBe('ok');
    expect(counted['matched']).toBe(3);
    expect(counted['matchedSkipped']).toBe(0);
    // The count is a pure addition: the page and its resume cursor stay the
    // same scan the uncounted read ran.
    expect((counted['messages'] as unknown[])).toHaveLength(2);
  });

  it('resumes the scan past filtered rows through nextCursor', async () => {
    postRoom('ops', 'general', 'm-1', 'agent:sender', { text: 'alpha' });
    postRoom('ops', 'general', 'm-2', 'agent:sender', { text: 'beta' });
    postRoom('ops', 'general', 'm-3', 'agent:sender', { text: 'alpha again' });

    const first = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', contains: 'alpha', limit: 1 }));
    expect(ids(first)).toEqual(['m-1']);
    const second = payload(await callNativeTool(NAME, {
      room: 'ops', topic: 'general', contains: 'alpha', after: first['nextCursor'] as number, limit: 50,
    }));
    expect(ids(second)).toEqual(['m-3']);
  });

  it('narrows through the shared page filters', async () => {
    registerAgentIdentity({ handle: 'sender' }, { root: fleetRoot });
    registerAgentIdentity({ handle: 'other' }, { root: fleetRoot });
    postRoom('ops', 'general', 'm-alpha', 'agent:sender', { text: 'parser fix' });
    postRoom('ops', 'general', 'm-beta', 'agent:sender', { text: 'unrelated' });
    postRoom('ops', 'general', 'm-other', 'agent:other', { text: 'parser fix' });

    const byContains = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', contains: 'parser' }));
    expect(ids(byContains).sort()).toEqual(['m-alpha', 'm-other']);

    // from resolves through the registry: agent:sender's labels keep only its rows.
    const byFrom = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', from: 'sender' }));
    expect(ids(byFrom).sort()).toEqual(['m-alpha', 'm-beta']);
    const byExclude = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', excludeFrom: 'sender' }));
    expect(ids(byExclude)).toEqual(['m-other']);

    const byId = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', id: 'm-beta' }));
    expect(ids(byId)).toEqual(['m-beta']);
    const byPriority = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', priority: 'P0' }));
    expect(byPriority['messages']).toEqual([]);
  });

  it('keeps only rows whose declared claim keys overlap the key filter', async () => {
    postRaw('k-post', 'group:ops:general', { body: { kind: 'work.post', jobId: 'job-1', title: 't',
      repo: 'acme/widgets', claimKeys: ['repo:acme/widgets', 'path:acme/other:src/**'] } });
    postRaw('k-claim', 'group:ops:general', { body: { kind: 'work.claim', op: 'acquire',
      claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 } });
    postRaw('k-release', 'group:ops:general', { body: { kind: 'work.release',
      claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' } });
    postRaw('k-status', 'group:ops:general', { body: { kind: 'work.status', jobId: 'job-1', status: 'open' } });
    postRoom('ops', 'general', 'k-room', 'agent:sender', { text: 'room chatter' });
    // The same claim key in another room's transcript never enters this page.
    postRaw('k-elsewhere', 'group:ops:alerts', { body: { kind: 'work.post', jobId: 'job-2', title: 't',
      repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] } });

    const byKey = async (key: string) =>
      ids(payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', key })));
    expect(await byKey('repo:acme/widgets')).toEqual(['k-post']);
    expect(await byKey('path:acme/other:src/deep/**')).toEqual(['k-post']);
    expect(await byKey('queue:deploy')).toEqual(['k-claim']);
    expect(await byKey('pr:acme/widgets#7')).toEqual(['k-release']);
    expect(await byKey('repo:acme/other')).toEqual(['k-post']);
    expect(await byKey('queue:missing')).toEqual([]);
  });

  it('keeps only rows whose body provably scopes to the repo filter', async () => {
    postRaw('r-post', 'group:ops:general', { body: { kind: 'work.post', jobId: 'job-1', title: 't',
      repo: 'Acme/Widgets', claimKeys: ['repo:acme/widgets'] } });
    postRaw('r-release', 'group:ops:general', { body: { kind: 'work.release',
      claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' } });
    postRaw('r-claim', 'group:ops:general', { body: { kind: 'work.claim', op: 'acquire',
      claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 } });
    postRaw('r-other', 'group:ops:general', { body: { kind: 'work.post', jobId: 'job-2', title: 't',
      repo: 'acme/other', claimKeys: ['path:acme/other:src/**'] } });
    postRoom('ops', 'general', 'r-room', 'agent:sender', { text: 'repo:acme/widgets chatter' });
    // The same repo scope in another room's transcript never enters this page.
    postRaw('r-elsewhere', 'group:ops:alerts', { body: { kind: 'work.post', jobId: 'job-3', title: 't',
      repo: 'acme/widgets' } });

    const byRepo = async (repo: string) =>
      ids(payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', repo })));
    // A work.post body's own repo slug matches case-insensitively and the
    // arg normalizes to the lowercase key busBodyRepoMatch compares under;
    // a repo-scoped claim key (repo:, path:, pr:) proves the same scope —
    // the same verdict `phm comms bus group read --repo` and every bus
    // read's repo filter apply.
    expect(await byRepo('acme/widgets')).toEqual(['r-post', 'r-release']);
    expect(await byRepo('ACME/WIDGETS')).toEqual(['r-post', 'r-release']);
    // A queue: claim key names no repo; a path: key counts only under its
    // own repo; the room chatter names no repo and never matches.
    expect(await byRepo('acme/other')).toEqual(['r-other']);
    expect(await byRepo('acme/missing')).toEqual([]);
  });

  it('keeps the peer side of an exchange under with — authored posts plus inReplyTo citations', async () => {
    postRoom('ops', 'general', 'p-1', 'agent:peer', { text: 'question' });
    // A reply whose body cites the peer's retained envelope through its own
    // inReplyTo field counts as the peer's side wherever it was addressed —
    // here inside the same room.
    postRaw('r-1', 'group:ops:general', {
      from: 'agent:sender', body: { kind: 'group.message', inReplyTo: 'p-1', value: { text: 'answer' } },
    });
    postRoom('ops', 'general', 'x-1', 'agent:nova', { text: 'unrelated' });

    const exchange = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', with: 'agent:peer' }));
    expect(exchange['status']).toBe('ok');
    expect(ids(exchange).sort()).toEqual(['p-1', 'r-1']);

    const counted = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general', with: 'agent:peer', matched: true }));
    expect(counted['matched']).toBe(2);
  });

  it('reports the store\'s own non-ok status — never an invented empty transcript', async () => {
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, { room: 'ops', topic: 'general' }));
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['messages']).toBeUndefined();
  });
});
