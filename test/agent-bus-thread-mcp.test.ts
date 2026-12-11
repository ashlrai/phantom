/**
 * ashlr_agent_bus_thread: the reply-thread context read over the native
 * MCP surface — the same `readBusThread` projection `phm agents bus
 * thread <id>`, `ashlr fleet bus-thread --id <id>` and the isolated
 * fleet server's `fleet_bus_thread` serve, where every other native bus
 * read answers one slice (one envelope, one raw page, the classified
 * thread groups, the flat timeline) and none reconstructs the retained
 * `inReplyTo` chain around one id — the root receipt plus every live
 * envelope whose own `inReplyTo` field transitively cites it, including
 * the kindless `{inReplyTo, text}` replies the classified projections
 * never group. The adapter is the shared `src/core/agents/bus-thread-mcp.ts`
 * implementation the fleet shim re-exports, so argument rules, filter
 * meanings and honest coverage can never diverge between the two
 * surfaces.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store
 * read, and the shared secret scrub every native result passes — while
 * the thread itself runs against the hermetic ASHLR_HOME exactly as
 * `phm` resolves it: the bus store and identity registry roots stay
 * server-owned and envelopes are appended through the same
 * `appendBusInbox` the CLI uses. The module's own parser and deps seam
 * are covered directly so the fleet shim's re-exported names keep their
 * contract.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and
 * identities through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import {
  parseAgentBusThreadArgs, readAgentBusThreadTool,
} from '../src/core/agents/bus-thread-mcp.js';
import { appendBusInbox, type BusInboxReceipt } from '../src/core/fleet/bus-inbox.js';
import { readBusThread, type BusThreadResult } from '../src/core/fleet/bus-thread-context.js';
import type { BusEnvelope, BusJsonValue } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_thread';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-thread-mcp-'));
  // Mirror the inbox fixture: ASHLR_HOME relocates the data root while the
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

const messages = (page: Record<string, unknown>): BusInboxReceipt[] =>
  page['messages'] as BusInboxReceipt[];
const ids = (page: Record<string, unknown>): string[] =>
  messages(page).map(row => row.envelope.id);

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

function post(id: string, body: BusJsonValue = { kind: 'note', text: `body ${id}` },
  from = 'agent:nova', to = 'agent:worker-a', now?: () => number) {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15, body,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, ...(now ? { now } : {}) }).status).toBe('posted');
}

/** A root with a two-level reply chain plus an unrelated receipt. */
function chain() {
  post('m-root', { kind: 'note', text: 'root request' });
  post('m-reply', { inReplyTo: 'm-root', text: 'kindless reply one' });
  post('m-nested', { inReplyTo: 'm-reply', text: 'kindless reply two' });
  post('m-other', { kind: 'note', text: 'unrelated' });
}

describe('ashlr_agent_bus_thread registration', () => {
  it('is a read-class native tool with the shared thread schema and a required id', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false, required: ['id'],
      properties: {
        id: { type: 'string', pattern: '^[\\x21-\\x7e]{1,128}$' },
        to: { type: 'string' },
        from: { type: 'string' },
        excludeFrom: { type: 'string' },
        with: { type: 'string' },
        channel: { type: 'string' },
        topic: { type: 'string' },
        job: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        thread: { type: 'string' },
        inReplyTo: { type: 'string' },
        bodyKind: { type: 'string' },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        key: { type: 'string' },
        repo: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        contains: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
      },
    });
  });
});

describe('ashlr_agent_bus_thread argument gates', () => {
  it('refuses a missing or malformed id before any store read', async () => {
    for (const args of [
      {}, { id: '' }, { id: 'has space' }, { id: 'x'.repeat(129) },
      { id: 5 }, { id: null }, { id: true }, { id: 'line\nbreak' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra', 'after']) {
      const result = await callNativeTool(NAME, { id: 'm-1', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed filter values before any store read', async () => {
    for (const args of [
      { id: 'm-1', priority: 'P9' }, { id: 'm-1', priority: 1 }, { id: 'm-1', result: 'lost' },
      { id: 'm-1', result: 'released' }, { id: 'm-1', channel: 'Bad Name' }, { id: 'm-1', channel: '' },
      { id: 'm-1', topic: 'Bad Name' }, { id: 'm-1', topic: '' }, { id: 'm-1', topic: 'fleet.*' },
      { id: 'm-1', topic: 5 },
      { id: 'm-1', since: 'whenever' }, { id: 'm-1', since: 5 }, { id: 'm-1', before: 'soon' },
      { id: 'm-1', contains: '' }, { id: 'm-1', contains: 'x'.repeat(600) }, { id: 'm-1', contains: 5 },
      { id: 'm-1', from: 'has space' }, { id: 'm-1', to: '' }, { id: 'm-1', excludeFrom: null },
      { id: 'm-1', job: 'has space' }, { id: 'm-1', thread: 'has space' },
      { id: 'm-1', inReplyTo: 'has space' }, { id: 'm-1', bodyKind: 'has space' },
      // `key` takes the v2 claim-key grammar parseClaimKey owns — wider
      // than the printable-label bound, so a `path:` glob's spaces stay
      // legal while a key outside repo:/path:/queue:/pr: is refused.
      { id: 'm-1', key: 'bogus' }, { id: 'm-1', key: '' }, { id: 'm-1', key: 5 },
      { id: 'm-1', key: null }, { id: 'm-1', key: 'repo:' }, { id: 'm-1', key: 'path:only-one-part' },
      // `repo` takes the owner/name slug grammar repoSlugSchema owns —
      // mixed case legal, a missing slash or stray character refused.
      { id: 'm-1', repo: 'bogus' }, { id: 'm-1', repo: '' }, { id: 'm-1', repo: 5 },
      { id: 'm-1', repo: null }, { id: 'm-1', repo: 'has space' }, { id: 'm-1', repo: 'a/b/c' },
      // `with` pairs the addressed agent into the exchange — with no `to`
      // there is no anchor, the same refusal validBusThreadFilters applies.
      { id: 'm-1', with: 'agent:c' }, { id: 'm-1', with: null },
      { id: 'm-1', to: 'agent:b', with: 'has space' }, { id: 'm-1', to: 'agent:b', with: 5 },
      { id: 'm-1', limit: 0 }, { id: 'm-1', limit: 1001 }, { id: 'm-1', limit: 1.5 },
      { id: 'm-1', limit: '5' }, { id: 'm-1', limit: null }, { id: 'm-1', limit: -1 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, { id: 'm-1' });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['rootFound']).toBe(false);
    expect(payload(result)['complete']).toBe(true);
  });
});

describe('ashlr_agent_bus_thread read', () => {
  it('reports a proven miss on a verified-empty store, never an invented chain', async () => {
    const thread = payload(await callNativeTool(NAME, { id: 'ghost' }));
    expect(thread['schema']).toBe('fleet.bus-thread.v1');
    expect(thread['requestedId']).toBe('ghost');
    expect(thread['rootFound']).toBe(false);
    expect(thread['messages']).toEqual([]);
    expect(thread['total']).toBe(0);
    expect(thread['complete']).toBe(true);
    expect(thread['sourceFailure']).toBeNull();
    expect(thread['skipped']).toBe(0);
    expect(thread['authority']).toBe('none');
    expect(thread['snapshotKind']).toBe('local-persisted');
    expect(typeof thread['generatedAt']).toBe('string');
  });

  it('serves the retained inReplyTo chain in cursor order with live evidence', async () => {
    register('nova');
    register('worker-a');
    chain();

    const thread = payload(await callNativeTool(NAME, { id: 'm-root' }));
    expect(thread['rootFound']).toBe(true);
    expect(thread['complete']).toBe(true);
    expect(thread['total']).toBe(3);
    // The kindless {inReplyTo, text} replies the classified projections
    // never group stay in the chain, in cursor order, root first only by
    // its own cursor — the walk emits cursor order, not root-first.
    expect(ids(thread)).toEqual(['m-root', 'm-reply', 'm-nested']);
    expect(messages(thread)[1]!.envelope.body).toEqual({ inReplyTo: 'm-root', text: 'kindless reply one' });
    // Live evidence annotates every row: the resolved sender handle and
    // the claimable-work/job fields the unified reads report.
    const row = messages(thread)[0]! as BusInboxReceipt & { fromAgent?: string | null };
    expect(row.fromAgent).toBe('nova');
  });

  it('keeps rootFound and total honest under member filters', async () => {
    chain();

    // A filter that excludes every member still reports the found chain —
    // an honest no-match, never a proven miss.
    const empty = payload(await callNativeTool(NAME, { id: 'm-root', contains: 'no-such-needle' }));
    expect(empty['rootFound']).toBe(true);
    expect(empty['total']).toBe(3);
    expect(ids(empty)).toEqual([]);

    const one = payload(await callNativeTool(NAME, { id: 'm-root', contains: 'reply two' }));
    expect(one['rootFound']).toBe(true);
    expect(one['total']).toBe(3);
    expect(ids(one)).toEqual(['m-nested']);
  });

  it('pages filtered members under limit with matched/omitted', async () => {
    chain();
    const whole = payload(await callNativeTool(NAME, { id: 'm-root' }));
    expect('matched' in whole).toBe(false);
    expect('omitted' in whole).toBe(false);

    const page = payload(await callNativeTool(NAME, { id: 'm-root', limit: 2 }));
    expect(ids(page)).toEqual(['m-root', 'm-reply']);
    expect(page['matched']).toBe(3);
    expect(page['omitted']).toBe(1);
    expect(page['total']).toBe(3);
  });

  it('applies the shared address, body and window filters to chain members', async () => {
    register('worker-a');
    register('worker-b');
    // Fixed receivedAt stamps keep the [since, before) window deterministic.
    post('m-root', { kind: 'note', text: 'root request', thread: 'rq-9' },
      'agent:nova', 'agent:worker-a', () => 1_000);
    post('m-reply', { inReplyTo: 'm-root', text: 'answer' },
      'agent:worker-b', 'agent:worker-a', () => 2_000);
    post('m-room', { inReplyTo: 'm-root', text: 'room note' },
      'agent:nova', 'group:ops:deploys', () => 3_000);
    post('m-job', { inReplyTo: 'm-root', kind: 'work.status', jobId: 'job-7' },
      'agent:nova', 'agent:worker-a', () => 3_500);
    post('m-result', { inReplyTo: 'm-root', kind: 'work.result', jobId: 'job-8', outcome: 'complete',
      claimKey: 'queue:rq-dvl' },
      'agent:nova', 'agent:worker-a', () => 3_800);
    post('m-priority', { inReplyTo: 'm-root', text: 'urgent' },
      'agent:nova', 'agent:worker-a', () => 5_000);
    // A work.post declares claimKeys; the work.result above declares its
    // own claimKey — the two shapes busBodyClaimKeys reads.
    post('m-post', { inReplyTo: 'm-root', kind: 'work.post', text: 'scoped work',
      repo: 'AshlrAI/Phantom',
      claimKeys: ['repo:ashlrai/phantom', 'path:ashlrai/phantom:src/core/**', 'queue:rq-dvl'] },
      'agent:nova', 'agent:worker-a', () => 3_200);

    const byTo = payload(await callNativeTool(NAME, { id: 'm-root', to: 'worker-a' }));
    // `to` keeps members ADDRESSED to the ref — every agent:worker-a post;
    // the group:-addressed room post never matches an agent ref.
    expect(ids(byTo).sort()).toEqual(['m-job', 'm-post', 'm-priority', 'm-reply', 'm-result', 'm-root'].sort());

    const byWith = payload(await callNativeTool(NAME, { id: 'm-root', to: 'worker-a', with: 'worker-b' }));
    // The pairwise exchange replaces the addressed-to narrowing: only the
    // member whose endpoints are worker-a and worker-b labels in either
    // direction stays — the channel-addressed room post never matches.
    expect(ids(byWith)).toEqual(['m-reply']);

    const byFrom = payload(await callNativeTool(NAME, { id: 'm-root', from: 'agent:worker-b' }));
    expect(ids(byFrom)).toEqual(['m-reply']);

    const byExclude = payload(await callNativeTool(NAME, { id: 'm-root', excludeFrom: 'agent:nova' }));
    expect(ids(byExclude)).toEqual(['m-reply']);

    const byChannel = payload(await callNativeTool(NAME, { id: 'm-root', channel: 'ops' }));
    expect(ids(byChannel)).toEqual(['m-room']);

    const byTopic = payload(await callNativeTool(NAME, { id: 'm-root', topic: 'deploys' }));
    expect(ids(byTopic)).toEqual(['m-room']);

    const byThread = payload(await callNativeTool(NAME, { id: 'm-root', thread: 'rq-9' }));
    expect(ids(byThread)).toEqual(['m-root']);

    const byInReplyTo = payload(await callNativeTool(NAME, { id: 'm-root', inReplyTo: 'm-root' }));
    expect(ids(byInReplyTo)).toEqual(['m-reply', 'm-room', 'm-job', 'm-result', 'm-priority', 'm-post']);

    const byJob = payload(await callNativeTool(NAME, { id: 'm-root', job: 'job-7' }));
    expect(ids(byJob)).toEqual(['m-job']);

    const byBodyKind = payload(await callNativeTool(NAME, { id: 'm-root', bodyKind: 'work.status' }));
    expect(ids(byBodyKind)).toEqual(['m-job']);

    const byResult = payload(await callNativeTool(NAME, { id: 'm-root', result: 'complete' }));
    expect(ids(byResult)).toEqual(['m-result']);

    const byPriority = payload(await callNativeTool(NAME, { id: 'm-root', priority: 'P0' }));
    expect(byPriority['rootFound']).toBe(true);
    expect(ids(byPriority)).toEqual([]);

    const bySince = payload(await callNativeTool(NAME, { id: 'm-root', since: '4000' }));
    expect(ids(bySince)).toEqual(['m-priority']);

    const byBefore = payload(await callNativeTool(NAME, { id: 'm-root', before: '4000' }));
    expect(ids(byBefore)).toEqual(['m-root', 'm-reply', 'm-room', 'm-job', 'm-result', 'm-post']);

    const byContains = payload(await callNativeTool(NAME, { id: 'm-root', contains: 'urgent' }));
    expect(ids(byContains)).toEqual(['m-priority']);

    // `key` is the claim-key overlap filter every bus read shares:
    // busBodyClaimKeyMatch/claimKeysOverlap decides each member — a
    // work.post body's claimKeys entry or a work.claim/work.release/
    // work.result body's own claimKey overlapping the validated v2 key.
    const byRepo = payload(await callNativeTool(NAME, { id: 'm-root', key: 'repo:ashlrai/phantom' }));
    // A repo: query matches declared repo: and path: keys in that repo —
    // the work.post's repo:/path: entries keep it; the work.result's
    // queue: key never crosses kinds.
    expect(ids(byRepo)).toEqual(['m-post']);

    const byPath = payload(await callNativeTool(NAME, { id: 'm-root',
      key: 'path:ashlrai/phantom:src/core/agents/*.ts' }));
    // path: queries match path: keys in the same repo whose globs
    // intersect — 'src/core/**' covers 'src/core/agents/*.ts'.
    expect(ids(byPath)).toEqual(['m-post']);

    const byQueue = payload(await callNativeTool(NAME, { id: 'm-root', key: 'queue:rq-dvl' }));
    expect(ids(byQueue).sort()).toEqual(['m-post', 'm-result']);

    // A key nothing declares keeps an honest empty page — rootFound
    // stays true and total still reports the whole chain.
    const byKeyMiss = payload(await callNativeTool(NAME, { id: 'm-root', key: 'pr:ashlrai/phantom#7' }));
    expect(byKeyMiss['rootFound']).toBe(true);
    expect(byKeyMiss['total']).toBe(7);
    expect(ids(byKeyMiss)).toEqual([]);

    // `repo` is the repo-scope filter every bus read shares:
    // busBodyRepoMatch/busWorkFeedRepoKey decides each member — the
    // work.post's own mixed-case repo field and its repo:/path:
    // claimKeys keep it; the work.result's queue: key and every
    // repo-less body never match.
    const byRepoSlug = payload(await callNativeTool(NAME, { id: 'm-root', repo: 'ashlrai/phantom' }));
    expect(ids(byRepoSlug)).toEqual(['m-post']);
    // Mixed case normalizes to the same lowercase key.
    const byRepoMixed = payload(await callNativeTool(NAME, { id: 'm-root', repo: 'AshlrAI/Phantom' }));
    expect(ids(byRepoMixed)).toEqual(['m-post']);
    const byRepoMiss = payload(await callNativeTool(NAME, { id: 'm-root', repo: 'other/repo' }));
    expect(byRepoMiss['rootFound']).toBe(true);
    expect(byRepoMiss['total']).toBe(7);
    expect(ids(byRepoMiss)).toEqual([]);
  });

  it('reports skipped for a damaged retained row without failing the chain', async () => {
    chain();
    const file = join(fleetRoot, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
    // m-other (the unrelated fourth row) is damaged — the tolerant scan
    // drops and counts it while the reply chain projects untouched.
    snapshot.rows[3]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const thread = payload(await callNativeTool(NAME, { id: 'm-root' }));
    expect(thread['rootFound']).toBe(true);
    expect(thread['complete']).toBe(true);
    expect(thread['skipped']).toBe(1);
    expect(ids(thread)).toEqual(['m-root', 'm-reply', 'm-nested']);
  });

  it('reports a proven miss for an expired root', async () => {
    // ttl 10ms stamped at epoch 1000 is long dead by the read's real clock —
    // the row stays retained but never projects, so the miss is proven.
    const envelope: BusEnvelope = {
      id: 'm-ttl', from: 'agent:nova', to: 'agent:worker-a', priority: 'P2', ttl: 10,
      body: { kind: 'note', text: 'short lived' },
    };
    expect(appendBusInbox(envelope, { root: fleetRoot, now: () => 1_000 }).status).toBe('posted');
    const thread = payload(await callNativeTool(NAME, { id: 'm-ttl' }));
    expect(thread['rootFound']).toBe(false);
    expect(thread['messages']).toEqual([]);
    expect(thread['complete']).toBe(true);
  });
});

describe('agent bus thread module parser and reader', () => {
  it('accepts the printable id rule and the shared filters', () => {
    expect(parseAgentBusThreadArgs({ id: 'm-1' })).toEqual({ id: 'm-1' });
    expect(parseAgentBusThreadArgs({ id: 'wh-0123456789abcdef0123456789abcdef' }))
      .toEqual({ id: 'wh-0123456789abcdef0123456789abcdef' });
    expect(parseAgentBusThreadArgs({ id: 'x'.repeat(128) })).toEqual({ id: 'x'.repeat(128) });
    expect(parseAgentBusThreadArgs({ id: 'm-1', limit: 5 })).toEqual({ id: 'm-1', limit: 5 });
    expect(parseAgentBusThreadArgs({ id: 'm-1', from: 'agent:a', limit: 5 }))
      .toEqual({ id: 'm-1', filters: { from: 'agent:a' }, limit: 5 });
    // `key` parses on the v2 claim-key grammar, wider than the label
    // bound — a path glob's spaces stay legal.
    expect(parseAgentBusThreadArgs({ id: 'm-1', key: 'repo:ashlrai/phantom' }))
      .toEqual({ id: 'm-1', filters: { key: 'repo:ashlrai/phantom' } });
    expect(parseAgentBusThreadArgs({ id: 'm-1', key: 'path:ashlrai/phantom:src/my dir/**' }))
      .toEqual({ id: 'm-1', filters: { key: 'path:ashlrai/phantom:src/my dir/**' } });
  });

  it('rejects a missing or malformed id and every caller-root key', () => {
    for (const bad of [{}, { id: 5 }, { id: '' }, { id: 'has space' },
      { id: 'x'.repeat(129) }, { id: null }, { id: true }, { id: 'line\nbreak' },
      { id: 'm-1', extra: 1 }, { id: 'm-1', root: '/tmp/fake' }, { id: 'm-1', path: '/tmp/x' },
      { id: 'm-1', cwd: '/tmp' }, { id: 'm-1', runsDir: '/tmp' }, { id: 'm-1', home: '/tmp' },
      { id: 'm-1', after: 0 },
      { id: 'm-1', key: 'bogus' }, { id: 'm-1', key: 'repo:' }, { id: 'm-1', key: 5 },
      { id: 'm-1', key: null }, { id: 'm-1', key: '' }]) {
      expect(parseAgentBusThreadArgs(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('runs the shared thread read with live evidence and the parsed filters', async () => {
    const seen: Array<{ id: string; options: unknown }> = [];
    const thread: BusThreadResult = {
      schema: 'fleet.bus-thread.v1', requestedId: 'm-1', rootFound: true,
      messages: [], total: 0, scannedThrough: 10, complete: true, sourceFailure: null,
    };
    const read: typeof readBusThread = (id, options) => {
      seen.push({ id, options });
      return thread;
    };
    const args = parseAgentBusThreadArgs({ id: 'm-1', from: 'agent:a', priority: 'P1',
      since: '1700000000000', contains: 'hello', limit: 2 })!;
    const result = await readAgentBusThreadTool(args, { read });
    expect(seen).toEqual([{ id: 'm-1', options: { liveEvidence: true, filters: {
      from: 'agent:a', priority: 'P1', since: 1_700_000_000_000, contains: 'hello' }, limit: 2 } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      schema: 'fleet.bus-thread.v1', requestedId: 'm-1', rootFound: true,
      scannedThrough: 10, complete: true, sourceFailure: null,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('passes a proven miss and an incomplete walk through untouched', async () => {
    const miss: BusThreadResult = {
      schema: 'fleet.bus-thread.v1', requestedId: 'ghost', rootFound: false,
      messages: [], total: 0, scannedThrough: 4, complete: true, sourceFailure: null,
    };
    const read: typeof readBusThread = () => miss;
    const result = await readAgentBusThreadTool(parseAgentBusThreadArgs({ id: 'ghost' })!, { read });
    expect(result).toMatchObject({ rootFound: false, messages: [], complete: true });

    const broken: BusThreadResult = { ...miss, complete: false, sourceFailure: 'unavailable' };
    const readBroken: typeof readBusThread = () => broken;
    const failed = await readAgentBusThreadTool(parseAgentBusThreadArgs({ id: 'm-1' })!, { read: readBroken });
    expect(failed).toMatchObject({ complete: false, sourceFailure: 'unavailable' });
  });
});
