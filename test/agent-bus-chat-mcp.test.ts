/**
 * ashlr_agent_bus_chat: the per-channel agent chat transcript over the
 * native MCP surface — the same `readAgentChat` projection
 * `phm agents chat list|read` and the isolated fleet server's
 * `fleet_agent_chat` serve, so an MCP-connected agent can answer "what did
 * this channel's run:/outcome: chat threads say, who is talking, and what
 * came after my cursor" without shelling out to `phm` or reaching for the
 * isolated fleet server. Where `ashlr_agent_bus_channel` reads the raw
 * `group:<channel>:*` post transcript across every admitted body kind and
 * `ashlr_agent_bus_messages` the classified fleet timeline, this tool is
 * the verified-member chat read itself — only agent-bus posts and
 * receipt-verified owner interjections on the channel's group addresses
 * are admitted, and a name no registry channel carries answers
 * `unknown-channel`, never a guessed match.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the store and registry roots
 * stay server-owned and envelopes are appended through the same
 * `registerAgentIdentity`/`createAgentChannel`/`appendBusInbox` the chat
 * read consumes.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; identities, channels and envelopes are written through
 * the same mutations the CLI runs. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  createAgentChannel, registerAgentIdentity, stableAgentId,
} from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_chat';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-chat-mcp-'));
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

interface ChatRow {
  id: string;
  cursor: number;
  agentId: string;
  kind: string;
  thread: string;
  text: string;
}

/** Two registered identities and one channel — `engineering` carries
 * alice+bob; `ghost` is a registered identity in no channel. */
function seedRegistry() {
  expect(registerAgentIdentity({ handle: 'alice' }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'bob' }, { root: fleetRoot }).status).toBe('created');
  expect(registerAgentIdentity({ handle: 'ghost' }, { root: fleetRoot }).status).toBe('created');
  expect(createAgentChannel({ name: 'engineering', createdBy: 'alice', members: ['bob'] }, { root: fleetRoot }).status).toBe('created');
}

const BOB = {
  from: 'agent:bob',
  sender: { agent_id: stableAgentId('bob'), vendor: 'codex-personal', human: false, team: true },
};

function envelope(id: string, extra: Partial<BusEnvelope> = {}): BusEnvelope {
  return { id, from: 'agent:alice', to: 'group:engineering:general', priority: 'P2', ttl: 600000,
    channel: 'bus', channel_ref: 'group:engineering:general', external: false, origin_bridge: 'agent-bus',
    sender: { agent_id: stableAgentId('alice'), vendor: 'codex-personal', human: false, team: true },
    body: { kind: 'note', thread: 'run:one', text: 'hello' }, ...extra };
}

function add(e: BusEnvelope) {
  expect(appendBusInbox(e, { root: fleetRoot, now: () => Date.now() }).status).toBe('posted');
}

const ids = (page: Record<string, unknown>) =>
  (page['messages'] as ChatRow[]).map(row => row.id);

describe('ashlr_agent_bus_chat registration', () => {
  it('is a read-class native tool requiring channel with the shared grammar', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['channel'], additionalProperties: false,
      properties: {
        channel: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        thread: { type: 'string', pattern: '^(outcome|run):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$' },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 100 },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
      },
    });
  });
});

describe('ashlr_agent_bus_chat argument gates', () => {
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
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'extra', 'agent', 'room', 'frame']) {
      const result = await callNativeTool(NAME, { channel: 'engineering', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed thread, page bounds and filter values before any store read', async () => {
    for (const args of [
      { thread: 'other' }, { thread: 'run:' }, { thread: 'run:has space' },
      { thread: 'x'.repeat(200) }, { thread: 5 }, { thread: '' }, { thread: null },
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { topic: 'Has Space' }, { topic: '' }, { topic: 5 }, { topic: 'x'.repeat(33) },
      { priority: 'P9' }, { priority: 'p0' }, { priority: 1 },
      { from: 5 }, { from: '' }, { from: 'has space' }, { excludeFrom: null }, { with: 'has space' }, { with: '' },
      { id: 'has space' }, { id: '' }, { inReplyTo: 'has space' }, { inReplyTo: 5 },
      { since: 'not-a-time' }, { since: 5 }, { before: 'not-a-time' }, { before: 5 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
    ]) {
      const result = await callNativeTool(NAME, { channel: 'engineering', ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    seedRegistry();
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { channel: 'engineering' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
  });
});

describe('ashlr_agent_bus_chat read', () => {
  it('answers unknown-channel for a name no registry channel carries — never a guessed match', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { channel: 'ghost-room' }));
    expect(page['status']).toBe('unknown-channel');
    expect(page['channel']).toBe('ghost-room');
    expect(page['messages']).toBeUndefined();
    // A registered identity in no channel is still not a channel.
    const identityOnly = payload(await callNativeTool(NAME, { channel: 'ghost' }));
    expect(identityOnly['status']).toBe('unknown-channel');
  });

  it('answers an honest empty page for a registered channel nobody posted to', async () => {
    seedRegistry();
    const page = payload(await callNativeTool(NAME, { channel: 'engineering' }));
    expect(page['status']).toBe('ok');
    expect(page['channel']).toBe('engineering');
    expect(page['schema']).toBe('agent-chat.v1');
    expect(page['threads']).toEqual([]);
    expect(page['messages']).toEqual([]);
    // The participant roster still reports the channel's members.
    expect((page['participants'] as { handle: string }[]).map(p => p.handle).sort()).toEqual(['alice', 'bob']);
    expect(page['retention']).toBe('live-retained-only');
    expect(page['skipped']).toBe(0);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('list mode returns the thread index and roster with no message page or matched pair', async () => {
    seedRegistry();
    add(envelope('a1'));
    add(envelope('b1', { ...BOB, body: { kind: 'note', thread: 'run:two', text: 'beta' } }));
    add(envelope('a2', { body: { kind: 'context', thread: 'outcome:three', text: 'gamma' } }));
    const page = payload(await callNativeTool(NAME, { channel: 'engineering' }));
    expect(page['status']).toBe('ok');
    expect(page['messages']).toEqual([]);
    expect('matched' in page).toBe(false);
    expect('omitted' in page).toBe(false);
    const threads = page['threads'] as { id: string; messageCount: number }[];
    expect(threads.map(t => t.id)).toEqual(['outcome:three', 'run:two', 'run:one']);
    expect(threads.every(t => t.messageCount === 1)).toBe(true);
  });

  it('read mode pages one thread\'s admitted messages with matched/omitted and an honest resume cursor', async () => {
    seedRegistry();
    add(envelope('a1', { body: { kind: 'note', thread: 'run:one', text: 'first' } }));
    add(envelope('b1', { ...BOB, body: { kind: 'note', thread: 'run:one', text: 'second' } }));
    add(envelope('a2', { body: { kind: 'note', thread: 'run:one', text: 'third' } }));
    // Noise the chat read never admits: another thread, a DM and a
    // non-chat body kind on the same channel address.
    add(envelope('other', { body: { kind: 'note', thread: 'run:two', text: 'elsewhere' } }));
    add(envelope('dm', { to: 'agent:bob', channel_ref: 'agent:bob' }));

    const page = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', limit: 2 }));
    expect(page['status']).toBe('ok');
    expect(ids(page)).toEqual(['a1', 'b1']);
    const rows = page['messages'] as ChatRow[];
    expect(rows.map(row => `${row.agentId}:${row.kind}`)).toEqual([
      `${stableAgentId('alice')}:message`, `${stableAgentId('bob')}:message`,
    ]);
    expect(page['matched']).toBe(3);
    expect(page['omitted']).toBe(1);
    expect(page['hasMore']).toBe(true);

    // Resuming from nextCursor reaches the unshown match — never a skip.
    const rest = payload(await callNativeTool(NAME, {
      channel: 'engineering', thread: 'run:one', after: page['nextCursor'] as number, limit: 50,
    }));
    expect(ids(rest)).toEqual(['a2']);
    expect(rest['hasMore']).toBe(false);
    expect(rest['matched']).toBe(1);
    expect(rest['omitted']).toBe(0);
  });

  it('refuses an after cursor beyond the store high-water mark rather than skipping', async () => {
    seedRegistry();
    add(envelope('a1'));
    const page = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', after: 9999 }));
    expect(page['status']).toBe('invalid');
    expect(page['messages']).toBeUndefined();
  });

  it('narrows through topic and the shared sender/contains/id/priority filters', async () => {
    seedRegistry();
    const room = (topic: string) => ({ to: `group:engineering:${topic}`, channel_ref: `group:engineering:${topic}` });
    add(envelope('g1', { body: { kind: 'note', thread: 'run:one', text: 'parser fix' } }));
    add(envelope('s1', { ...room('standup'), body: { kind: 'note', thread: 'run:one', text: 'parser fix' } }));
    add(envelope('s2', { ...room('standup'), ...BOB, priority: 'P0',
      body: { kind: 'note', thread: 'run:one', text: 'urgent parser fix' } }));
    add(envelope('g2', { body: { kind: 'note', thread: 'run:one', text: 'unrelated', inReplyTo: 's2' } }));

    const standup = payload(await callNativeTool(NAME, { channel: 'engineering', topic: 'standup', thread: 'run:one' }));
    expect(ids(standup)).toEqual(['s1', 's2']);

    const byFrom = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', from: 'bob' }));
    expect(ids(byFrom)).toEqual(['s2']);
    const byExclude = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', excludeFrom: 'alice' }));
    expect(ids(byExclude)).toEqual(['s2']);

    const byContains = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', contains: 'PARSER' }));
    expect(ids(byContains).sort()).toEqual(['g1', 's1', 's2']);

    const byId = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', id: 'g2' }));
    expect(ids(byId)).toEqual(['g2']);
    const byReply = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', inReplyTo: 's2' }));
    expect(ids(byReply)).toEqual(['g2']);
    const urgent = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', priority: 'P0' }));
    expect(ids(urgent)).toEqual(['s2']);
  });

  it('keeps the peer\'s side of an exchange under `with`, the room analog of every bus read', async () => {
    seedRegistry();
    const note = (text: string, inReplyTo?: string) =>
      ({ kind: 'note', thread: 'run:one', text, ...(inReplyTo === undefined ? {} : { inReplyTo }) });
    add(envelope('a1', { body: note('alpha') }));
    add(envelope('b1', { ...BOB, body: note('beta', 'a1') }));
    add(envelope('a2', { body: note('gamma', 'b1') }));
    const page = payload(await callNativeTool(NAME, { channel: 'engineering', thread: 'run:one', with: 'bob' }));
    expect(page['status']).toBe('ok');
    expect(ids(page)).toEqual(['b1', 'a2']);
  });

  it('reports the store\'s own non-ok status — never an invented empty transcript', async () => {
    seedRegistry();
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, { channel: 'engineering' }));
    expect(page['status']).toBe('unavailable');
    expect(page['channel']).toBe('engineering');
    expect(page['messages']).toBeUndefined();
    expect(page['threads']).toBeUndefined();
  });
});
