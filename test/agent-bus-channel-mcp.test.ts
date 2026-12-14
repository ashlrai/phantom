/**
 * ashlr_agent_bus_channel: the registered agent-bus channel transcript
 * over the native MCP surface — the same `readAgentChannel` projection
 * `phm agents bus channel read` and the isolated fleet server's
 * `fleet_bus_channel` serve, so an MCP-connected agent can answer "what
 * did this registered channel say" across every topic under
 * `group:<channel>:*` without shelling out to `phm` or reaching for the
 * isolated fleet server. Where `ashlr_agent_bus_group` reads an ad-hoc
 * `group:<room>:<topic>` subscription that need not be registered and
 * `ashlr_agent_bus_channels` lists who may post, this tool is the
 * registered-channel transcript read itself — a name no registry channel
 * carries answers `unknown-channel`, never a guessed match.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the store and registry roots
 * stay server-owned and posts are written through the same
 * `registerAgentIdentity`/`createAgentChannel`/`postChannelMessage`/
 * `postChannelHeartbeat` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities, channels and posts are written through the
 * same mutations the CLI runs. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  createAgentChannel, registerAgentIdentity,
} from '../src/core/agents/bus-identity.js';
import {
  postChannelHeartbeat, postChannelMessage,
} from '../src/core/agents/bus-unified.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';

const NAME = 'ashlr_agent_bus_channel';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-channel-mcp-'));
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

interface ChannelRow {
  cursor: number;
  receivedAt: number;
  topic: string;
  fromAgent: string | null;
  envelope: { id: string; from: string; to: string; body: unknown };
}

/** Two registered identities and two channels — `ops` carries atlas+nova,
 * `alerts` atlas alone; `ghost` is a registered identity in no channel. */
function seedRegistry() {
  expect(registerAgentIdentity({ handle: 'atlas' }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'nova' }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'ghost' }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'ops', createdBy: 'atlas', members: ['nova'] }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'alerts', createdBy: 'atlas' }, { root: fleetRoot }).status).toBe('created');
}

async function post(input: { from: string; channel: string; topic?: string; text: string; id: string }) {
  const result = await postChannelMessage(input, { root: fleetRoot });
  expect(result.status).toBe('posted');
}

const ids = (page: Record<string, unknown>) =>
  (page['messages'] as ChannelRow[]).map(row => row.envelope.id);

describe('ashlr_agent_bus_channel registration', () => {
  it('is a read-class native tool requiring channel with the shared grammar', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['channel'], additionalProperties: false,
      properties: {
        channel: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
      },
    });
  });
});

describe('ashlr_agent_bus_channel argument gates', () => {
  it('refuses a missing or malformed channel name before any store read', async () => {
    for (const args of [
      {}, { channel: 5 }, { channel: '' }, { channel: 'Has Space' },
      { channel: 'UPPER' }, { channel: '-lead' }, { channel: 'x'.repeat(33) },
      { channel: null }, { channel: true },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'extra', 'agent', 'room']) {
      const result = await callNativeTool(NAME, { channel: 'ops', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed page bounds and filter values before any store read', async () => {
    for (const args of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { topic: 'Has Space' }, { topic: '' }, { topic: 5 }, { topic: 'x'.repeat(33) },
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 },
      { result: 'bogus' }, { result: 'released' }, { result: '' }, { result: 5 },
      { thread: 'has space' }, { thread: '' }, { job: 'has space' },
      { from: 5 }, { from: '' }, { excludeFrom: null }, { with: 'has space' }, { with: '' },
      { id: 'has space' }, { id: '' }, { inReplyTo: 'has space' }, { inReplyTo: 5 },
      { bodyKind: 'has space' }, { bodyKind: 5 },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { key: 'not a claim key' }, { key: '' }, { key: 'repo:' }, { key: 'path:acme/widgets:../escape' },
      { key: 5 }, { key: null }, { key: true },
      { repo: 'not a repo' }, { repo: '' }, { repo: 'has space' }, { repo: 'acme' },
      { repo: 5 }, { repo: null }, { repo: true },
    ]) {
      const result = await callNativeTool(NAME, { channel: 'ops', ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    seedRegistry();
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { channel: 'ops' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
  });
});

describe('ashlr_agent_bus_channel read', () => {
  it('answers unknown-channel for a name no registry channel carries — never a guessed match', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { channel: 'ghost-room' }));
    expect(page['status']).toBe('unknown-channel');
    expect(typeof page['reason']).toBe('string');
    expect(page['messages']).toBeUndefined();
    // A registered identity in no channel is still not a channel.
    const identityOnly = payload(await callNativeTool(NAME, { channel: 'ghost' }));
    expect(identityOnly['status']).toBe('unknown-channel');
  });

  it('answers an honest empty page for a registered channel nobody posted to', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { channel: 'alerts' }));
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('alerts');
    expect(page['messages']).toEqual([]);
    expect(typeof page['nextCursor']).toBe('number');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('returns every group:<channel>:* post across topics, excluding other rooms, DMs and heartbeats', async () => {
    seedRegistry();
    await post({ from: 'atlas', channel: 'ops', text: 'first', id: 'ch-1' });
    await post({ from: 'nova', channel: 'ops', topic: 'deploy', text: 'second', id: 'ch-2' });
    await post({ from: 'atlas', channel: 'alerts', text: 'elsewhere', id: 'ch-3' });
    // Noise that must never leak into a channel transcript: another
    // channel's posts, an ad-hoc room that is not a registered channel,
    // a DM and a presence heartbeat on the channel address itself.
    expect((await postChannelHeartbeat({ from: 'nova', channel: 'ops', state: 'online' }, { root: fleetRoot })).status).toBe('posted');

    const page = payload(await callNativeTool(NAME, { channel: 'ops' }));
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('ops');
    expect(ids(page)).toEqual(['ch-1', 'ch-2']);
    const rows = page['messages'] as ChannelRow[];
    expect(rows.map(row => `${row.envelope.id}:${row.topic}`)).toEqual(['ch-1:general', 'ch-2:deploy']);
    expect(rows.map(row => row.fromAgent)).toEqual(['atlas', 'nova']);
    expect(rows.every(row => row.envelope.to.startsWith('group:ops:'))).toBe(true);
  });

  it('narrows through topic and the shared sender/contains/id filters', async () => {
    seedRegistry();
    await post({ from: 'atlas', channel: 'ops', text: 'parser fix', id: 'ch-alpha' });
    await post({ from: 'nova', channel: 'ops', topic: 'deploy', text: 'parser fix', id: 'ch-beta' });
    await post({ from: 'atlas', channel: 'ops', text: 'unrelated', id: 'ch-gamma' });

    const deploy = payload(await callNativeTool(NAME, { channel: 'ops', topic: 'deploy' }));
    expect(ids(deploy)).toEqual(['ch-beta']);

    const byContains = payload(await callNativeTool(NAME, { channel: 'ops', contains: 'parser' }));
    expect(ids(byContains).sort()).toEqual(['ch-alpha', 'ch-beta']);

    // from resolves through the registry: nova's labels keep only its rows.
    const byFrom = payload(await callNativeTool(NAME, { channel: 'ops', from: 'nova' }));
    expect(ids(byFrom)).toEqual(['ch-beta']);
    const byExclude = payload(await callNativeTool(NAME, { channel: 'ops', excludeFrom: 'atlas' }));
    expect(ids(byExclude)).toEqual(['ch-beta']);

    const byId = payload(await callNativeTool(NAME, { channel: 'ops', id: 'ch-gamma' }));
    expect(ids(byId)).toEqual(['ch-gamma']);
    const byPriority = payload(await callNativeTool(NAME, { channel: 'ops', priority: 'P0' }));
    expect(byPriority['messages']).toEqual([]);
  });

  it('pages with after/limit and reports matched/omitted only when asked', async () => {
    seedRegistry();
    for (const id of ['ch-1', 'ch-2', 'ch-3']) {
      await post({ from: 'atlas', channel: 'ops', text: `post ${id}`, id });
    }

    const plain = payload(await callNativeTool(NAME, { channel: 'ops', limit: 2 }));
    expect(plain['status']).toBe('ok');
    expect(plain['messages']).toHaveLength(2);
    // matched is absent unless requested — no invented total.
    expect('matched' in plain).toBe(false);

    const counted = payload(await callNativeTool(NAME, { channel: 'ops', limit: 2, matched: true }));
    expect(counted['status']).toBe('ok');
    expect(counted['matched']).toBe(3);
    expect(counted['omitted']).toBe(1);
    // The count is a pure addition: the page and its resume cursor stay the
    // same scan the uncounted read ran — under matched nextCursor is the
    // newest shown row's cursor, never the store's end.
    expect(counted['messages'] as unknown[]).toHaveLength(2);
    const shown = (counted['messages'] as ChannelRow[]).map(row => row.cursor);
    expect(counted['nextCursor']).toBe(Math.max(...shown));

    // Resuming from that cursor reaches the unshown match.
    const rest = payload(await callNativeTool(NAME, {
      channel: 'ops', after: counted['nextCursor'] as number, limit: 50,
    }));
    expect(ids(rest)).toEqual(['ch-3']);
  });

  it('keeps only posts whose declared claim keys overlap key', async () => {
    seedRegistry();
    await post({ from: 'atlas', channel: 'ops', text: 'plain note', id: 'key-note' });
    const rows: Array<[string, unknown]> = [
      ['key-post', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets', 'path:acme/other:src/**'] }],
      ['key-result', { kind: 'work.result', jobId: 'RQ-A', claimKey: 'repo:acme/widgets',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' }],
      ['key-claim', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 }],
      // The same claim key on another channel's address never enters this transcript.
      ['key-elsewhere', { kind: 'work.post', jobId: 'RQ-A', title: 't', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets'] }],
    ];
    for (const [id, body] of rows) {
      const to = id === 'key-elsewhere' ? 'group:alerts:general' : 'group:ops:general';
      expect(appendBusInbox({ id, from: 'agent:atlas', to, priority: 'P2', ttl: 60_000, body }, { root: fleetRoot }).status)
        .toBe('posted');
    }

    // Overlap, not equality — the same verdict every other bus read's key
    // filter applies; bodies declaring no key never match.
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', key: 'repo:acme/widgets' }))))
      .toEqual(['key-post', 'key-result']);
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', key: 'path:acme/widgets:src/**' }))))
      .toEqual(['key-post', 'key-result']);
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', key: 'queue:deploy' }))))
      .toEqual(['key-claim']);
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', key: 'queue:missing' })))).toEqual([]);
    // The filter composes with matched: the whole-store count honors it too.
    const counted = payload(await callNativeTool(NAME, { channel: 'ops', key: 'repo:acme/widgets', matched: true }));
    expect(counted['matched']).toBe(2);
    expect(counted['omitted']).toBe(0);
  });

  it('keeps only posts whose body provably scopes to repo', async () => {
    seedRegistry();
    await post({ from: 'atlas', channel: 'ops', text: 'plain note', id: 'repo-note' });
    const rows: Array<[string, unknown, string?]> = [
      ['repo-post', { kind: 'work.post', jobId: 'RQ-R-1', title: 't', repo: 'Acme/Widgets',
        claimKeys: ['repo:acme/widgets'] }],
      // A declared repo-scoped claim key matches even when the post's own
      // repo slug names another repo.
      ['repo-claimkey', { kind: 'work.post', jobId: 'RQ-R-2', title: 't', repo: 'acme/other',
        claimKeys: ['path:acme/widgets:src/**'] }],
      ['repo-result', { kind: 'work.result', jobId: 'RQ-R-1', claimKey: 'pr:acme/widgets#12',
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' }],
      // A queue: key names no repo and never matches.
      ['repo-queue', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 }],
      // The same repo-scoped post on another channel's address never enters this transcript.
      ['repo-elsewhere', { kind: 'work.post', jobId: 'RQ-R-3', title: 't', repo: 'acme/widgets',
        claimKeys: ['repo:acme/widgets'] }, 'group:alerts:general'],
    ];
    for (const [id, body, to] of rows) {
      expect(appendBusInbox({ id, from: 'agent:atlas', to: to ?? 'group:ops:general',
        priority: 'P2', ttl: 60_000, body }, { root: fleetRoot }).status).toBe('posted');
    }

    // The post's own repo slug, a declared repo:/path:/pr: key and a
    // result's own claimKey all match; a queue: key and repo-less bodies
    // never do — the same busBodyRepoMatch verdict inbox --repo applies.
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', repo: 'acme/widgets' }))))
      .toEqual(['repo-post', 'repo-claimkey', 'repo-result']);
    // The query normalizes case the same way the feed's --repo does.
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', repo: 'ACME/WIDGETS' }))))
      .toEqual(['repo-post', 'repo-claimkey', 'repo-result']);
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', repo: 'acme/other' }))))
      .toEqual(['repo-claimkey']);
    expect(ids(payload(await callNativeTool(NAME, { channel: 'ops', repo: 'acme/missing' })))).toEqual([]);
    // The filter composes with matched: the whole-store count honors it too.
    const counted = payload(await callNativeTool(NAME, { channel: 'ops', repo: 'acme/widgets', matched: true }));
    expect(counted['matched']).toBe(3);
    expect(counted['omitted']).toBe(0);
  });

  it('reports the store\'s own non-ok status — never an invented empty transcript', async () => {
    seedRegistry();
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, { channel: 'ops' }));
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['messages']).toBeUndefined();
  });
});
