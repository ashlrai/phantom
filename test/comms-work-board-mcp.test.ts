/**
 * ashlr_comms_work_board: the one classified work-board read over the
 * native MCP surface — the same `listWorkBoard` listing `ashlr fleet
 * work-board`, `phm fleet work-board` and the isolated fleet server's
 * `fleet_work_board` serve (through the `src/mcp/fleet-work-board.ts`
 * shim re-exporting the shared `src/core/comms/work-board-mcp.ts`
 * adapter), never a second classifier: the recent durable bus requests
 * newest first, each RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, paths, cwd, runs dirs
 * and every other key before any store read, the read-class KILL
 * exemption and the shared secret scrub every native result passes —
 * while the read itself runs against the hermetic ASHLR_HOME exactly
 * as `phm` resolves it: the bus inbox and work-claim stores under
 * `<home>/.ashlr/fleet`, the same server-owned root the CLI reads,
 * with envelopes appended and claims acquired through the same
 * `appendBusInbox`/`mutateBusWorkClaim` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are appended through the real durable stores.
 * No real ~/.ashlr is touched.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsWorkBoardTool, parseCommsWorkBoardArgs, readCommsWorkBoard,
} from '../src/core/comms/work-board-mcp.js';
import {
  parseFleetWorkBoardArgs, readFleetWorkBoard,
} from '../src/mcp/fleet-work-board.js';
import type { WorkBoardResult } from '../src/core/comms/work-board.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';

const TOOL_NAME = 'ashlr_comms_work_board';
const REF = 'T0FAKEWS/C0FAKECH/1700000000.000001';

let home: string;
let fleetRoot: string;
let now: number;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-work-board-mcp-'));
  fleetRoot = join(home, '.ashlr', 'fleet');
  mkdirSync(fleetRoot, { recursive: true });
  chmodSync(fleetRoot, 0o700);
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const board = (over: Partial<WorkBoardResult> = {}): WorkBoardResult => ({
  items: [], inbox: 'ok', truncated: false,
  ...over,
});

const request = (id: string, over: Partial<BusEnvelope> = {}): BusEnvelope => ({
  id, from: 'fake-requester', to: 'fake-lane', priority: 'P1', ttl: 10_000_000,
  body: { kind: 'work' }, ...over,
});
const slackRequest = (id: string, ref: string): BusEnvelope => ({
  id, from: 'fake-peer-agent', to: 'fake-lane', priority: 'P2', ttl: 10_000_000,
  channel: 'slack', channel_ref: ref,
  sender: { agent_id: 'fake-peer-agent', vendor: 'fake-vendor', human: false, team: true },
  external: false,
  body: { kind: 'slack-coordination', text: 'fake request text' },
});
const post = (envelope: BusEnvelope) => {
  expect(appendBusInbox(envelope, { root: fleetRoot, now: () => now }).status).toBe('posted');
  now += 1_000;
};
const claim = (id: string, leaseMs: number) =>
  expect(mutateBusWorkClaim({ action: 'acquire', id, owner: 'fake-owner', leaseMs, root: fleetRoot }).status).toBe('acquired');

describe('ashlr_comms_work_board registration', () => {
  it('is a read-class native tool with the shared nineteen-key argument set', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: expect.any(String) },
        thread: { type: 'string', maxLength: 512, description: expect.any(String) },
        state: { type: 'string', enum: ['RECEIVED', 'ASSIGNED', 'RUNNING', 'BLOCKED', 'VERIFIED'], description: expect.any(String) },
        since: { type: 'string', description: expect.any(String) },
        before: { type: 'string', description: expect.any(String) },
        channel: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$', description: expect.any(String) },
        topic: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,31}$', description: expect.any(String) },
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        to: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        with: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        from: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        excludeFrom: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'], description: expect.any(String) },
        job: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        bodyKind: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$', description: expect.any(String) },
        result: { type: 'string', enum: ['reserved', 'admitted', 'complete', 'failed'], description: expect.any(String) },
        key: { type: 'string', description: expect.any(String) },
        repo: { type: 'string', description: expect.any(String) },
        contains: { type: 'string', minLength: 1, maxLength: 512, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('accepts the shared filter set identically on both surfaces', () => {
    const args = {
      limit: 5, thread: REF, state: 'BLOCKED', since: '15m', before: String(now + 60_000),
      channel: 'ops', topic: 'deploy', id: 'req-1', to: 'fake-lane', with: 'fake-peer',
      from: 'fake-sender', excludeFrom: 'fake-other', priority: 'P1', job: 'fake-job-7',
      bodyKind: 'note', result: 'failed', key: 'repo:fake-org/fake-repo', repo: 'Fake-Org/Fake-Repo',
      contains: '  Fake   Needle  ',
    };
    const comms = parseCommsWorkBoardArgs(args);
    const fleet = parseFleetWorkBoardArgs(args);
    expect(comms).not.toBeNull();
    expect(comms).toEqual(fleet);
    expect(comms).toMatchObject({
      limit: 5, thread: REF, state: 'BLOCKED', channel: 'ops', topic: 'deploy',
      id: 'req-1', to: 'fake-lane', with: 'fake-peer', from: 'fake-sender',
      excludeFrom: 'fake-other', priority: 'P1', job: 'fake-job-7',
      bodyKind: 'note', result: 'failed', key: 'repo:fake-org/fake-repo', repo: 'fake-org/fake-repo',
      contains: 'fake needle',
    });
    expect(comms!.since).toBe(now - 900_000);
    expect(comms!.before).toBe(now + 60_000);
  });

  it('applies the schema defaults identically on both surfaces', () => {
    for (const args of [{}, { limit: 1 }, { state: 'VERIFIED' }]) {
      expect(parseCommsWorkBoardArgs(args)).toEqual(parseFleetWorkBoardArgs(args));
    }
    expect(parseCommsWorkBoardArgs({})).toMatchObject({ limit: 20 });
  });

  it('rejects malformed arguments and every foreign key before any read', () => {
    for (const bad of [
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
      { thread: 5 }, { thread: null }, { thread: 'x'.repeat(513) },
      { state: 'bogus' }, { state: 'running' }, { state: 5 }, { state: null },
      { since: 5 }, { since: 'bogus' }, { since: '' }, { since: null },
      { before: 'not-a-time' }, { before: null }, { since: '15m', before: 'bogus' },
      { channel: 'Bad Channel' }, { channel: 5 }, { channel: null },
      { topic: '-lead' }, { topic: null },
      { id: 'has space' }, { id: 'x'.repeat(129) }, { id: null },
      { to: 'has space' }, { to: null }, { with: 'has space' }, { with: null },
      // `with` pairs with `to`: with no addressed agent there is no exchange.
      { with: 'fake-peer' },
      { from: 'has space' }, { from: null }, { excludeFrom: 5 }, { excludeFrom: null },
      { priority: 'P9' }, { priority: 'p1' }, { priority: null },
      { job: 'has space' }, { job: null }, { bodyKind: 'has space' }, { bodyKind: null },
      { result: 'bogus' }, { result: 'FAILED' }, { result: 5 }, { result: null },
      { key: 'bogus' }, { key: 'has space' }, { key: 5 }, { key: null },
      { repo: 'has space' }, { repo: 'a/b/c' }, { repo: 'noslash' }, { repo: 5 }, { repo: null },
      { contains: 5 }, { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: null },
      { extra: 1 }, { root: '/tmp/fake-root' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { runsDir: '/tmp' }, { fleetRoot: '/tmp' }, { home: '/tmp' }, { now: 0 },
      { limit: 1, root: '/tmp/fake-root' }, { state: 'RUNNING', command: 'read' },
    ]) {
      expect(parseCommsWorkBoardArgs(bad), JSON.stringify(bad)).toBeNull();
      expect(parseFleetWorkBoardArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe('adapter readers', () => {
  it('runs the shared board read with the parsed filters and reports the envelope metadata', async () => {
    const seen: unknown[] = [];
    const list: typeof import('../src/core/comms/work-board.js').listWorkBoard = opts => {
      seen.push(opts);
      return board({ matched: 7 });
    };
    const stamp = Date.parse('2026-06-01T12:00:00.000Z');
    const result = await readCommsWorkBoard(
      parseCommsWorkBoardArgs({ limit: 5, state: 'BLOCKED', since: '1h', key: 'queue:fake-q-1',
        repo: 'Fake-Org/Fake-Repo', contains: 'needle' })!,
      { list, now: () => stamp });
    expect(seen).toHaveLength(1);
    // `since` resolves at parse time on the mocked wall clock; the read's
    // own stamps come from the injected `now` dep, and `repo` arrives as the
    // normalized lowercase owner/name key `busWorkFeedRepoKey` returns.
    expect(seen[0]).toMatchObject({
      limit: 5, channelRef: undefined, state: 'BLOCKED',
      since: now - 3_600_000, key: 'queue:fake-q-1', repo: 'fake-org/fake-repo', contains: 'needle',
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      generatedAt: '2026-06-01T12:00:00.000Z', asOf: '2026-06-01T12:00:00.000Z',
      inbox: 'ok', truncated: false, matched: 7,
    });
  });

  it('honors the root dep and defaults to join(ashlrHome(), \'fleet\') — the CLI root', async () => {
    const seen: string[] = [];
    const list: typeof import('../src/core/comms/work-board.js').listWorkBoard = opts => {
      seen.push(opts.root);
      return board();
    };
    const other = mkdtempSync(join(home, 'other-root-'));
    chmodSync(other, 0o700);
    await readCommsWorkBoard({ limit: 20 }, { root: other, list, now: () => now });
    await readCommsWorkBoard({ limit: 20 }, { list, now: () => now });
    expect(seen).toEqual([other, join(home, '.ashlr', 'fleet')]);
    rmSync(other, { recursive: true, force: true });
  });

  it('stamps generatedAt and asOf from the injected now on both surfaces', async () => {
    const stamp = Date.parse('2026-06-01T12:00:00.000Z');
    const deps = { now: () => stamp, list: () => board() };
    const comms = await readCommsWorkBoard({ limit: 20 }, deps);
    const fleet = await readFleetWorkBoard({ limit: 20 }, deps);
    expect(comms.generatedAt).toBe('2026-06-01T12:00:00.000Z');
    expect(comms.asOf).toBe('2026-06-01T12:00:00.000Z');
    expect(fleet.generatedAt).toBe(comms.generatedAt);
    expect(fleet.asOf).toBe(comms.asOf);
  });
});

describe('ashlr_comms_work_board argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      { limit: 0 }, { limit: 101 }, { limit: '5' }, { limit: null },
      { thread: 'x'.repeat(513) }, { state: 'bogus' }, { state: null },
      { since: 'bogus' }, { before: 5 }, { channel: 'Bad Channel' }, { topic: '-x' },
      { id: 'has space' }, { to: 'has space' }, { with: 'peer-only' },
      { from: 'has space' }, { excludeFrom: null }, { priority: 'P9' },
      { job: 'has space' }, { bodyKind: null }, { result: 'bogus' }, { key: 'bogus' },
      { repo: 'has space' }, { repo: 'a/b/c' }, { repo: 'noslash' }, { repo: null },
      { contains: '' }, { contains: 'x'.repeat(513) },
      { root: '/tmp/fake-root' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp' },
      { extra: 1 }, { limit: 1, fleetRoot: '/tmp' },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    post(request('req-kill'));
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['items']).toEqual([
      expect.objectContaining({ id: 'req-kill', state: 'RECEIVED' }),
    ]);
  });
});

describe('ashlr_comms_work_board read', () => {
  it('answers an honest empty board on an empty store, never inventing items', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      items: [], truncated: false,
    });
    expect(['ok', 'unavailable']).toContain(page['inbox']);
    expect(page['asOf']).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('lists posted requests newest first, each classified RECEIVED with missing evidence', async () => {
    post(slackRequest('req-a', REF));
    post(request('req-b'));
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['inbox']).toBe('ok');
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items.map(item => item['id'])).toEqual(['req-b', 'req-a']);
    expect(items[0]).toMatchObject({
      state: 'RECEIVED', channel: 'bus', channelRef: null,
      missing: expect.arrayContaining(['named owner']),
    });
    expect(items[1]).toMatchObject({ state: 'RECEIVED', channel: 'slack', channelRef: REF });
    expect(page['generatedAt']).toBe(page['asOf']);
  });

  it('classifies a claimed request RUNNING and a state filter reports the true matched total', async () => {
    post(request('req-a'));
    post(request('req-b'));
    post(request('req-c'));
    claim('req-b', 600_000);
    const page = payload(await callNativeTool(TOOL_NAME, { state: 'RUNNING' }));
    expect(page['state']).toBe('RUNNING');
    expect(page['matched']).toBe(1);
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'req-b', state: 'RUNNING' });
  });

  it('keeps one exact channel_ref under thread and one wire id under id', async () => {
    post(slackRequest('req-a', REF));
    post(slackRequest('req-b', 'T0FAKEWS/C0FAKECH/1700000000.000002'));
    post(request('req-c'));
    const byThread = payload(await callNativeTool(TOOL_NAME, { thread: REF }));
    expect((byThread['items'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['req-a']);
    const byId = payload(await callNativeTool(TOOL_NAME, { id: 'req-c' }));
    expect((byId['items'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['req-c']);
    const none = payload(await callNativeTool(TOOL_NAME, { id: 'req-ghost' }));
    expect(none['items']).toEqual([]);
    expect(none['matched']).toBe(0);
  });

  it('bounds the [since, before) receivedAt window on epoch-ms values', async () => {
    post(request('req-a'));
    post(request('req-b'));
    post(request('req-c'));
    // receivedAt: a=now-3000, b=now-2000, c=now-1000 after the stepped clock.
    const t0 = now - 3_000;
    const page = payload(await callNativeTool(TOOL_NAME, { since: String(t0 + 1_000), before: String(t0 + 2_000) }));
    expect(page['matched']).toBe(1);
    expect((page['items'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['req-b']);
  });

  it('keeps requests whose scrubbed summary carries the contains needle', async () => {
    post(request('req-alpha', { body: { kind: 'work.status', jobId: 'fake-job-7', detail: 'deploy step' } }));
    post(request('req-beta', { body: { kind: 'note', text: 'gamma note' } }));
    const page = payload(await callNativeTool(TOOL_NAME, { contains: 'DEPLOY' }));
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items.map(item => item['id'])).toEqual(['req-alpha']);
    expect(page['matched']).toBe(1);
  });

  it('keeps requests whose body declares an overlapping claim key', async () => {
    post(request('req-post', { body: { kind: 'work.post', claimKeys: ['repo:fake-org/fake-repo'] } }));
    post(request('req-result', { body: { kind: 'work.result', outcome: 'complete', claimKey: 'queue:fake-q-7' } }));
    post(request('req-plain'));
    const page = payload(await callNativeTool(TOOL_NAME, { key: 'repo:fake-org/fake-repo' }));
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items.map(item => item['id'])).toEqual(['req-post']);
    expect(page['matched']).toBe(1);
    const queue = payload(await callNativeTool(TOOL_NAME, { key: 'queue:fake-q-7' }));
    expect((queue['items'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['req-result']);
    const none = payload(await callNativeTool(TOOL_NAME, { key: 'pr:fake-org/fake-repo#1' }));
    expect(none['items']).toEqual([]);
    expect(none['matched']).toBe(0);
  });

  it('keeps requests whose body provably scopes to that owner/name repo', async () => {
    post(request('req-own', { body: { kind: 'work.post', repo: 'Fake-Org/Fake-Repo' } }));
    post(request('req-path', { body: { kind: 'work.post', claimKeys: ['path:fake-org/fake-repo:docs/**'] } }));
    post(request('req-queue', { body: { kind: 'work.result', outcome: 'complete', claimKey: 'queue:fake-q-7' } }));
    post(request('req-other', { body: { kind: 'work.post', repo: 'fake-org/other-repo' } }));
    post(request('req-plain'));
    // The own repo slug and the repo-scoped path: claim key match — the
    // queue: key names no repo, the other repo and the repo-less body never
    // do; the board lists newest first.
    const page = payload(await callNativeTool(TOOL_NAME, { repo: 'fake-org/fake-repo' }));
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items.map(item => item['id'])).toEqual(['req-path', 'req-own']);
    expect(page['matched']).toBe(2);
    const other = payload(await callNativeTool(TOOL_NAME, { repo: 'fake-org/other-repo' }));
    expect((other['items'] as Array<Record<string, unknown>>).map(item => item['id'])).toEqual(['req-other']);
    const none = payload(await callNativeTool(TOOL_NAME, { repo: 'fake-org/absent' }));
    expect(none['items']).toEqual([]);
    expect(none['matched']).toBe(0);
  });

  it('never includes body text: a sentinel body stays out of the response', async () => {
    const sentinel = 'FAKE-SENTINEL-BODY-7f3a9c-never-shown';
    post(request('carrier', { body: { kind: 'work', text: `do the thing ${sentinel}` } }));
    const result = await callNativeTool(TOOL_NAME, {});
    const text = result.content[0]!.text;
    expect(text).not.toContain(sentinel);
    const page = payload(result);
    const items = page['items'] as Array<Record<string, unknown>>;
    expect(items.map(item => item['id'])).toEqual(['carrier']);
    expect(items[0]).not.toHaveProperty('body');
  });
});

describe('handler', () => {
  it('returns the invalid refusal for malformed arguments', async () => {
    await expect(handleCommsWorkBoardTool({})).resolves.not.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkBoardTool({ limit: 0 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkBoardTool({ state: 'bogus' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkBoardTool({ with: 'peer-only' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsWorkBoardTool({ limit: 5, root: '/tmp' })).resolves.toEqual({ error: 'invalid' });
  });
});
