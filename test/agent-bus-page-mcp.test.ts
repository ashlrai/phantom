/**
 * ashlr_agent_bus_page: the raw durable bus page over the native MCP
 * surface — the same tolerant `scanBusInboxPage` read `phm comms bus
 * read|watch`, `phm comms bus next`, the verse `/api/verse/agent-bus` page
 * and the isolated fleet server's `fleet_bus_inbox` serve, where every
 * other native bus read answers a derived slice (classified timeline,
 * addressed inbox, single-envelope show, room transcripts, work feed) and
 * none enumerates the raw retained envelopes themselves. The adapter is the
 * shared `src/core/agents/bus-page-mcp.ts` implementation the fleet shim
 * re-exports, so argument rules, filter meanings and honest counts can
 * never diverge between the two surfaces.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/runs dirs/clocks and every malformed filter before any store read,
 * and the shared secret scrub every native result passes — while the page
 * itself runs against the hermetic ASHLR_HOME exactly as `phm` resolves it:
 * the bus store and identity registry roots stay server-owned and envelopes
 * are appended through the same `appendBusInbox` the CLI uses.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; envelopes are appended through appendBusInbox and identities
 * through registerAgentIdentity. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

const NAME = 'ashlr_agent_bus_page';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-page-mcp-'));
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

interface PageRow { cursor: number; receivedAt: number; envelope: {
  id: string; from: string; to: string; priority: string; ttl: number; body: unknown;
} }
const rows = (page: Record<string, unknown>): PageRow[] => page['messages'] as PageRow[];

function register(handle: string) {
  expect(registerAgentIdentity({ handle }, { root: fleetRoot }).status).toBe('created');
}

function post(id: string, over: Record<string, unknown> = {}, from = 'agent:nova', to = 'agent:worker-a', now?: () => number) {
  const envelope: BusEnvelope = {
    id, from, to, priority: 'P2', ttl: 10 ** 15,
    body: { kind: 'note', text: `body ${id}` }, ...over,
  };
  expect(appendBusInbox(envelope, { root: fleetRoot, ...(now ? { now } : {}) }).status).toBe('posted');
}

describe('ashlr_agent_bus_page registration', () => {
  it('is a read-class native tool with the shared page schema and no required arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', additionalProperties: false,
      properties: {
        after: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        matched: { type: 'boolean' },
        to: { type: 'string' },
        from: { type: 'string' },
        with: { type: 'string' },
        id: { type: 'string' },
        key: { type: 'string' },
        repo: { type: 'string' },
        priority: { enum: ['P0', 'P1', 'P2', 'P3'] },
        kind: { enum: ['task', 'result', 'review', 'status', 'question'] },
        result: { enum: ['reserved', 'admitted', 'complete', 'failed'] },
        channel: { type: 'string' },
        groupTopic: { type: 'string' },
        since: { type: 'string' },
        before: { type: 'string' },
        contains: { type: 'string' },
      },
    });
    expect((tool!.inputSchema as { required?: unknown }).required).toBeUndefined();
  });
});

describe('ashlr_agent_bus_page argument gates', () => {
  it('refuses caller roots, runs dirs, wait budgets, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'waitMs', 'path', 'op', 'extra']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('refuses malformed page bounds and filter values before any store read', async () => {
    for (const args of [
      { after: -1 }, { after: 1.5 }, { after: '3' }, { after: null },
      { limit: 0 }, { limit: 101 }, { limit: 2.5 }, { limit: '5' }, { limit: null },
      { matched: 'yes' }, { matched: 1 }, { matched: null },
      { to: 'has space' }, { to: 5 }, { from: null }, { with: 'has space' },
      // `with` names the peer half of the to↔peer exchange; with no `to`
      // anchor there is no exchange for it to bind — the CLI's own refusal.
      { with: 'agent:peer' },
      { id: 'has space' }, { inReplyTo: 'has space' }, { excludeFrom: 'has space' },
      { priority: 'P9' }, { priority: 'p0' }, { kind: 'bogus' }, { kind: 'dm' },
      { result: 'bogus' }, { result: 'released' },
      { thread: 'has space' }, { thread: '' }, { job: 'has space' }, { bodyKind: 'has space' },
      { key: 'not a claim key' }, { key: '' }, { key: 'repo:' }, { key: 'path:a/b:../x' },
      { key: 5 }, { key: null },
      { repo: 'not a repo' }, { repo: 'a/b/c' }, { repo: '' }, { repo: '/leading' },
      { repo: 5 }, { repo: null },
      { channel: 'Bad Name' }, { channel: 'a'.repeat(33) }, { groupTopic: 'Bad Name' },
      { since: 'not-a-time' }, { before: 'not-a-time' }, { since: 42 },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 42 },
      { topic: 5 },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['sourceState']).toBe('missing');
  });
});

describe('ashlr_agent_bus_page read', () => {
  it('reports a verified-missing store honestly, never an invented empty page', async () => {
    const page = payload(await callNativeTool(NAME, {}));
    expect(page['sourceState']).toBe('missing');
    expect(page['messages']).toBeNull();
    expect(page['returnedMessages']).toBeNull();
    expect(page['nextCursor']).toBeNull();
    expect(page['retainedCount']).toBeNull();
    expect(page['liveCount']).toBeNull();
    expect(page['expiredCount']).toBeNull();
    expect(page['authority']).toBe('none');
  });

  it('serves raw retained envelopes oldest-first with opaque bodies and cursor resume', async () => {
    post('m-1', { body: { kind: 'work.post', jobId: 'job-1', text: 'announce' } });
    post('m-2', { priority: 'P0', body: { kind: 'worker-handoff', taskId: 'job-2', prompt: 'do the thing' } }, 'agent:nova', 'agent:worker-b');

    const page = payload(await callNativeTool(NAME, {}));
    expect(page['sourceState']).toBe('ok');
    expect(page['returnedMessages']).toBe(2);
    const list = rows(page);
    expect(list.map(row => row.envelope.id)).toEqual(['m-1', 'm-2']);
    // The raw page keeps the whole envelope — opaque body fields included,
    // never the classified one-line summary the messages read projects.
    expect(list[0]!.envelope.body).toEqual({ kind: 'work.post', jobId: 'job-1', text: 'announce' });
    expect(list[1]!.envelope.priority).toBe('P0');
    expect(typeof page['nextCursor']).toBe('number');
    expect(page['skipped']).toBe(0);

    // Resuming at nextCursor replays nothing.
    const resumed = payload(await callNativeTool(NAME, { after: page['nextCursor'] }));
    expect(resumed['sourceState']).toBe('ok');
    expect(rows(resumed)).toHaveLength(0);
  });

  it('pages with limit before filtering and reports matched only when asked', async () => {
    for (const id of ['m-1', 'm-2', 'm-3']) post(id);

    const plain = payload(await callNativeTool(NAME, { limit: 2 }));
    expect(plain['sourceState']).toBe('ok');
    expect(rows(plain)).toHaveLength(2);
    expect('matched' in plain).toBe(false);

    const counted = payload(await callNativeTool(NAME, { limit: 2, matched: true }));
    expect(counted['matched']).toBe(3);
    expect(counted['matchedSkipped']).toBe(0);
    // matched never touches the page or its resume cursor.
    expect(rows(counted)).toHaveLength(2);
    expect(counted['nextCursor']).toBe(plain['nextCursor']);
  });

  it('narrows through the shared address and body filters', async () => {
    register('worker-a');
    register('worker-b');
    post('m-dm', { body: { kind: 'note', text: 'parser fix', thread: 't-1' } });
    post('m-room', { body: { kind: 'note', text: 'parser fix' } }, 'agent:nova', 'group:ops:deploys');
    post('m-other', { body: { kind: 'note', text: 'parser fix' } }, 'agent:nova', 'agent:worker-b');
    post('m-priority', { priority: 'P0' });
    post('m-result', { body: { kind: 'work.result', outcome: 'failed', jobId: 'job-9' } });

    // Identity-label matching: worker-a's registered labels keep its mail
    // under every spelling, and the room post addressed to group:ops:* is
    // not worker-a's mail.
    const toA = payload(await callNativeTool(NAME, { to: 'worker-a' }));
    expect(rows(toA).map(row => row.envelope.id).sort()).toEqual(['m-dm', 'm-priority', 'm-result']);

    const byId = payload(await callNativeTool(NAME, { id: 'm-dm' }));
    expect(rows(byId).map(row => row.envelope.id)).toEqual(['m-dm']);

    const byThread = payload(await callNativeTool(NAME, { thread: 't-1' }));
    expect(rows(byThread).map(row => row.envelope.id)).toEqual(['m-dm']);

    const byPriority = payload(await callNativeTool(NAME, { priority: 'P0' }));
    expect(rows(byPriority).map(row => row.envelope.id)).toEqual(['m-priority']);

    const byResult = payload(await callNativeTool(NAME, { result: 'failed' }));
    expect(rows(byResult).map(row => row.envelope.id)).toEqual(['m-result']);

    const byJob = payload(await callNativeTool(NAME, { job: 'job-9' }));
    expect(rows(byJob).map(row => row.envelope.id)).toEqual(['m-result']);

    const byChannel = payload(await callNativeTool(NAME, { channel: 'ops' }));
    expect(rows(byChannel).map(row => row.envelope.id)).toEqual(['m-room']);

    const byGroupTopic = payload(await callNativeTool(NAME, { groupTopic: 'deploys' }));
    expect(rows(byGroupTopic).map(row => row.envelope.id)).toEqual(['m-room']);

    const byKind = payload(await callNativeTool(NAME, { kind: 'task' }));
    // `kind` is the protocol-v1 body kind — none of these bodies carry a
    // protocol object, so the page is honestly empty rather than widened
    // to the v2 kind discriminator bodyKind owns.
    expect(rows(byKind)).toHaveLength(0);

    const byBodyKind = payload(await callNativeTool(NAME, { bodyKind: 'work.result' }));
    expect(rows(byBodyKind).map(row => row.envelope.id)).toEqual(['m-result']);

    const byContains = payload(await callNativeTool(NAME, { contains: 'parser' }));
    expect(rows(byContains).map(row => row.envelope.id).sort()).toEqual(['m-dm', 'm-other', 'm-room']);

    const excluded = payload(await callNativeTool(NAME, { excludeFrom: 'agent:nova' }));
    expect(rows(excluded)).toHaveLength(0);
  });

  it('keeps only rows whose declared claim keys overlap the key filter', async () => {
    post('k-post', { body: { kind: 'work.post', jobId: 'job-1', title: 't', repo: 'acme/widgets',
      claimKeys: ['repo:acme/widgets', 'path:acme/other:src/**'] } });
    post('k-claim', { body: { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 } });
    post('k-release', { body: { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' } });
    post('k-result', { body: { kind: 'work.result', jobId: 'job-1', claimKey: 'repo:acme/widgets',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId: 'r', outcome: 'failed' } });
    post('k-status', { body: { kind: 'work.status', jobId: 'job-1', status: 'open' } });
    post('k-note', { body: { kind: 'note', text: 'no keys' } });

    const ids = async (key: string) =>
      rows(payload(await callNativeTool(NAME, { key }))).map(row => row.envelope.id);
    // repo: matches declared repo: and path: keys in that repo — the same
    // claimKeysOverlap verdict the CLI --key and work feed --key joins apply.
    expect(await ids('repo:acme/widgets')).toEqual(['k-post', 'k-result']);
    expect(await ids('path:acme/other:src/deep/**')).toEqual(['k-post']);
    expect(await ids('queue:deploy')).toEqual(['k-claim']);
    expect(await ids('pr:acme/widgets#7')).toEqual(['k-release']);
    expect(await ids('repo:acme/other')).toEqual(['k-post']);
    expect(await ids('queue:missing')).toEqual([]);
    // A path: glob may carry spaces — wider than the printable-label bound.
    expect(await ids('path:acme/widgets:src/my dir/**')).toEqual(['k-post', 'k-result']);
  });

  it('keeps only rows whose body provably scopes to the repo filter', async () => {
    post('r-post', { body: { kind: 'work.post', jobId: 'job-1', title: 't', repo: 'Acme/Widgets',
      claimKeys: ['repo:acme/widgets'] } });
    post('r-release', { body: { kind: 'work.release', claimKey: 'pr:acme/widgets#7', token: 'tok', outcome: 'released' } });
    post('r-claim', { body: { kind: 'work.claim', op: 'acquire', claimKey: 'queue:deploy', owner: 'alice', leaseMs: 60_000 } });
    post('r-other', { body: { kind: 'work.post', jobId: 'job-2', title: 't', repo: 'acme/other',
      claimKeys: ['path:acme/other:src/**'] } });
    post('r-note', { body: { kind: 'note', text: 'repo:acme/widgets is busy' } });
    post('r-plain', { body: { kind: 'work.post', jobId: 'job-3', title: 'no repo' } });

    const ids = async (repo: string) =>
      rows(payload(await callNativeTool(NAME, { repo }))).map(row => row.envelope.id);
    // A work.post body's own repo slug matches case-insensitively and the
    // arg normalizes to the lowercase key busBodyRepoMatch compares under;
    // a repo-scoped claim key (repo:, path:, pr:) proves the same scope —
    // the same verdict `phm comms bus read --repo` and every bus read apply.
    expect(await ids('acme/widgets')).toEqual(['r-post', 'r-release']);
    expect(await ids('ACME/WIDGETS')).toEqual(['r-post', 'r-release']);
    // A queue: claim key names no repo; a path: key counts only under its
    // own repo; bodies naming no repo — notes, repo-less posts — never match.
    expect(await ids('acme/other')).toEqual(['r-other']);
    expect(await ids('acme/missing')).toEqual([]);
  });

  it('keeps only the to↔peer exchange the with filter names', async () => {
    register('worker-a');
    register('worker-b');
    register('worker-c');
    post('m-a-to-b', { body: { kind: 'note', text: 'question' } }, 'agent:worker-a', 'agent:worker-b');
    post('m-b-to-a', { body: { kind: 'note', text: 'answer' } }, 'agent:worker-b', 'agent:worker-a');
    post('m-a-to-c', { body: { kind: 'note', text: 'other' } }, 'agent:worker-a', 'agent:worker-c');
    post('m-c-to-b', { body: { kind: 'note', text: 'noise' } }, 'agent:worker-c', 'agent:worker-b');

    // `with` binds the peer→`to` direction of the named exchange — the same
    // pairwise rule `phm comms bus read --with` and fleet bus-follow apply:
    // the reverse leg, other senders and other recipients all stay out.
    const exchange = payload(await callNativeTool(NAME, { to: 'worker-b', with: 'worker-a' }));
    expect(rows(exchange).map(row => row.envelope.id)).toEqual(['m-a-to-b']);
    const reverse = payload(await callNativeTool(NAME, { to: 'worker-a', with: 'worker-b' }));
    expect(rows(reverse).map(row => row.envelope.id)).toEqual(['m-b-to-a']);
  });

  it('applies the since/before receipt window on the shared grammar', async () => {
    post('m-early', {}, 'agent:nova', 'agent:worker-a', () => 1_000);
    post('m-late', {}, 'agent:nova', 'agent:worker-a', () => 3_000);

    const window = payload(await callNativeTool(NAME, { since: '2000', before: '4000' }));
    expect(rows(window).map(row => row.envelope.id)).toEqual(['m-late']);
    const sinceOnly = payload(await callNativeTool(NAME, { since: '2000' }));
    expect(rows(sinceOnly).map(row => row.envelope.id)).toEqual(['m-late']);
    const beforeOnly = payload(await callNativeTool(NAME, { before: '2000' }));
    expect(rows(beforeOnly).map(row => row.envelope.id)).toEqual(['m-early']);
  });

  it('counts a damaged retained row in skipped without failing the page', async () => {
    post('m-1');
    post('m-2');
    post('m-3');
    const file = join(fleetRoot, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: { envelope: unknown }[] };
    snapshot.rows[1]!.envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));

    const page = payload(await callNativeTool(NAME, {}));
    expect(page['sourceState']).toBe('ok');
    expect(page['skipped']).toBe(1);
    expect(rows(page).map(row => row.envelope.id)).toEqual(['m-1', 'm-3']);
    // The strict capacity inspection cannot prove counts over damage —
    // they stay null, unknown, never an invented 0.
    expect(page['retainedCount']).toBeNull();
    expect(page['liveCount']).toBeNull();

    const counted = payload(await callNativeTool(NAME, { matched: true }));
    expect(counted['matched']).toBe(2);
    expect(counted['matchedSkipped']).toBe(1);
  });
});
