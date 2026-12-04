/**
 * ashlr_agent_bus_presence: the agent-bus room presence snapshot over the
 * native MCP surface — the same `groupChannelPresence` fold `phm comms bus
 * group presence`, `phm agents bus channel presence` and the isolated fleet
 * server's `fleet_bus_presence` serve, so an MCP-connected agent can answer
 * "which members are heartbeating online in this room right now, and on
 * which topics" without shelling out to `phm`. Where
 * `ashlr_agent_bus_group` keeps `group.presence` heartbeats as retained
 * transcript rows and `ashlr_agent_bus_channels` lists who may post —
 * membership, never presence — this tool is the live fold itself: latest
 * heartbeat per (topic, member) wins, `offline` removes until a later
 * `online`, and a snapshot is never proof of identity, membership or
 * authority.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks, malformed room/topic/member values before any
 * store read, the read-class KILL exemption and the shared secret scrub
 * every native result passes — while the read itself runs against the
 * hermetic ASHLR_HOME exactly as `phm` resolves it: the bus store and
 * identity registry roots stay server-owned and heartbeats are appended
 * through the same `publishGroupPresence`/`publishGroupMessage` the CLI
 * uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; heartbeats are appended through publishGroupPresence and
 * identities through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  publishGroupMessage, publishGroupPresence,
} from '../src/core/fleet/bus-group.js';
import {
  handleAgentBusPresenceTool, readAgentBusPresence,
} from '../src/core/agents/bus-presence-mcp.js';

const NAME = 'ashlr_agent_bus_presence';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-presence-mcp-'));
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

interface PresenceMember {
  member: string;
  memberAgent: string | null;
  receivedAt: number;
}
interface PresenceTopic {
  topic: string;
  members: PresenceMember[];
}

function beat(room: string, topic: string, id: string, member: string, state: 'online' | 'offline') {
  expect(publishGroupPresence({ room, topic, id, member, state }, { root: fleetRoot }).status).toBe('posted');
}

function postRoom(room: string, topic: string, id: string, from: string) {
  expect(publishGroupMessage({ room, topic, id, from, ttl: 120_000, body: { text: `body ${id}` } }, { root: fleetRoot }).status).toBe('posted');
}

const topics = (page: Record<string, unknown>) => page['topics'] as PresenceTopic[];
const memberLabels = (topic: PresenceTopic) => topic.members.map(member => member.member);

describe('ashlr_agent_bus_presence registration', () => {
  it('is a read-class native tool requiring room with the shared grammar', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['room'], additionalProperties: false,
      properties: {
        room: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$' },
        member: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
      },
    });
  });
});

describe('ashlr_agent_bus_presence argument gates', () => {
  it('refuses a missing or malformed room, topic or member before any store read', async () => {
    for (const args of [
      {}, { room: 5 }, { room: '' }, { room: 'Has Space' },
      { room: 'UPPER' }, { room: '-lead' }, { room: 'x'.repeat(33) },
      { room: null }, { room: true },
      { room: 'ops', topic: 'Bad Topic!' }, { room: 'ops', topic: '' }, { room: 'ops', topic: 5 },
      { room: 'ops', topic: 'x'.repeat(33) }, { room: 'ops', topic: null },
      { room: 'ops', member: 5 }, { room: 'ops', member: '' }, { room: 'ops', member: 'has space' },
      { room: 'ops', member: 'x'.repeat(129) }, { room: 'ops', member: null },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'extra', 'agent', 'after', 'limit']) {
      const result = await callNativeTool(NAME, { room: 'ops', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { room: 'ops' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['status']).toBe('ok');
  });
});

describe('ashlr_agent_bus_presence read', () => {
  it('answers an honest empty snapshot for a room nobody heartbeated — never an unknown-room error', async () => {
    const page = payload(await callNativeTool(NAME, { room: 'ops' }));
    expect(page['status']).toBe('ok');
    expect(page['room']).toBe('ops');
    expect(page['topics']).toEqual([]);
    expect(page['skipped']).toBe(0);
    expect(typeof page['asOf']).toBe('string');
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('folds online members per topic and drops offline and expired observations', async () => {
    beat('ops', 'general', 'h-1', 'agent:devin', 'online');
    beat('ops', 'general', 'h-2', 'agent:codex', 'online');
    beat('ops', 'alerts', 'h-3', 'agent:devin', 'online');
    beat('ops', 'alerts', 'h-4', 'agent:codex', 'offline');
    beat('ops', 'alerts', 'h-5', 'agent:devin', 'offline');
    beat('ops', 'alerts', 'h-6', 'agent:devin', 'online');
    // A group.message row is never a heartbeat.
    postRoom('ops', 'general', 'm-1', 'agent:devin');
    // A heartbeat in another room never leaks in.
    beat('dev', 'general', 'h-9', 'agent:grok', 'online');

    const page = payload(await callNativeTool(NAME, { room: 'ops' }));
    expect(page['status']).toBe('ok');
    const folded = topics(page);
    expect(folded.map(topic => topic.topic)).toEqual(['alerts', 'general']);
    expect(memberLabels(folded[0]!)).toEqual(['agent:devin']);
    expect(memberLabels(folded[1]!)).toEqual(['agent:codex', 'agent:devin']);
    for (const topic of folded) {
      for (const member of topic.members) {
        expect(member.memberAgent).toBeNull();
        expect(typeof member.receivedAt).toBe('number');
      }
    }
  });

  it('narrows the fold to one topic', async () => {
    beat('ops', 'general', 'h-1', 'agent:devin', 'online');
    beat('ops', 'alerts', 'h-2', 'agent:codex', 'online');

    const page = payload(await callNativeTool(NAME, { room: 'ops', topic: 'alerts' }));
    expect(page['status']).toBe('ok');
    expect(topics(page).map(topic => topic.topic)).toEqual(['alerts']);
    expect(memberLabels(topics(page)[0]!)).toEqual(['agent:codex']);
  });

  it('resolves the member ref through the registry and joins memberAgent handles', async () => {
    registerAgentIdentity({ handle: 'devin', aliases: ['devin-bot'] }, { root: fleetRoot });
    registerAgentIdentity({ handle: 'codex' }, { root: fleetRoot });
    beat('ops', 'general', 'h-1', 'agent:devin', 'online');
    beat('ops', 'general', 'h-2', 'devin-bot', 'online');
    beat('ops', 'general', 'h-3', 'agent:codex', 'online');
    beat('ops', 'general', 'h-4', 'ghost', 'online');

    const page = payload(await callNativeTool(NAME, { room: 'ops' }));
    expect(page['status']).toBe('ok');
    const members = topics(page)[0]!.members;
    expect(members).toEqual([
      { member: 'agent:codex', memberAgent: 'codex', receivedAt: members[0]!.receivedAt },
      { member: 'agent:devin', memberAgent: 'devin', receivedAt: members[1]!.receivedAt },
      { member: 'devin-bot', memberAgent: 'devin', receivedAt: members[2]!.receivedAt },
      { member: 'ghost', memberAgent: null, receivedAt: members[3]!.receivedAt },
    ]);

    // member=devin keeps every label of the devin identity and drops the rest.
    const narrowed = payload(await callNativeTool(NAME, { room: 'ops', member: 'devin' }));
    expect(narrowed['status']).toBe('ok');
    expect(memberLabels(topics(narrowed)[0]!).sort()).toEqual(['agent:devin', 'devin-bot']);

    // An unresolvable ref keeps exact-label matching — never a widened match.
    const exact = payload(await callNativeTool(NAME, { room: 'ops', member: 'ghost' }));
    expect(memberLabels(topics(exact)[0]!)).toEqual(['ghost']);
  });

  it('reports memberAgent null for every member when the registry is unreadable', async () => {
    beat('ops', 'general', 'h-1', 'agent:devin', 'online');
    const registryFile = join(fleetRoot, 'agent-identities.json');
    mkdirSync(join(fleetRoot), { recursive: true });
    writeFileSync(registryFile, 'not json\n', { mode: 0o600 });

    const page = payload(await callNativeTool(NAME, { room: 'ops' }));
    expect(page['status']).toBe('ok');
    expect(topics(page)[0]!.members.map(member => member.memberAgent)).toEqual([null]);
  });

  it('reports the store\'s own non-ok status — never an invented empty snapshot', async () => {
    const directory = join(fleetRoot, 'bus-inbox');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'messages.json'), 'not json\n', { mode: 0o600 });
    const page = payload(await callNativeTool(NAME, { room: 'ops' }));
    expect(page['status']).toBe('unavailable');
    expect(typeof page['reason']).toBe('string');
    expect(page['topics']).toBeUndefined();
  });
});

describe('readAgentBusPresence deps seam', () => {
  it('passes a refused fold through untouched — invalid and unavailable stay themselves', async () => {
    for (const page of [
      { status: 'invalid' as const },
      { status: 'unavailable' as const },
    ]) {
      const result = await readAgentBusPresence(
        { room: 'ops' },
        { presence: () => page, registry: () => ({ status: 'ok', source: 'missing', registry: { version: 1, identities: [], channels: [] } }) });
      expect(result.status).toBe(page.status);
      expect(result.topics).toBeUndefined();
      expect(result.asOf).toBeUndefined();
    }
    const invalid = await readAgentBusPresence(
      { room: 'ops' },
      { presence: () => ({ status: 'invalid' as const }), registry: () => ({ status: 'unavailable', reason: 'x' }) });
    expect(invalid).toMatchObject({ status: 'invalid', reason: 'Invalid room or topic.' });
  });

  it('handleAgentBusPresenceTool refuses malformed arguments as an error payload', async () => {
    await expect(handleAgentBusPresenceTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleAgentBusPresenceTool({ room: 'ops', root: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    const ok = await handleAgentBusPresenceTool({ room: 'ops' });
    expect(ok).toMatchObject({ status: 'ok', room: 'ops' });
  });
});
