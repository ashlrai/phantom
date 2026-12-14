/**
 * ashlr_agent_bus_claims: the live coordination-claims read over the native
 * MCP surface — the same `listBusClaims` projection `phm agents bus claim
 * list` and the isolated fleet server's `fleet_bus_claims` serve, so an
 * MCP-connected agent can answer "who holds this claim key" and "what is
 * live across every origin" fleet-wide — with every claim filter — without
 * shelling out to `phm` or reaching for the isolated fleet server, beside
 * the `ashlr_agent_bus_claim` mutation that acquires, renews, releases and
 * completes the leases this read reports.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * schema validation, the strict argument allowlist that refuses caller
 * roots/paths/clocks and every malformed filter before any store read,
 * the KILL switch never gating a read, and the shared secret scrub every
 * native result passes — while the read itself runs against the hermetic
 * ASHLR_HOME exactly as `phm` resolves it: the coordination table and
 * identity registry roots stay server-owned and claims are written through
 * the same `acquireCoordination` the claim verbs use.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; claims land at the derived `<ASHLR_HOME>/fleet`
 * coordination store `listBusClaims` reads with no root override, and
 * identities through `registerAgentIdentity`. No real ~/.ashlr is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { acquireCoordination, type CoordinationOrigin } from '../src/core/agents/claim-store.js';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';

const NAME = 'ashlr_agent_bus_claims';

let home: string;
let fleetRoot: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-claims-mcp-'));
  // Mirror the board fixture: ASHLR_HOME relocates the data root while the
  // policy authority (KILL sentinel) and config stay under HOME/.ashlr —
  // here the same directory, exactly as a default install resolves it.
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

const NOW = 1_800_000_000_000;
const STARTED = new Date(NOW).toISOString();

/** One live claim at the server-owned coordination root — the same store
 * `listBusClaims` reads when the tool passes no root. Distinct scopes keep
 * every acquire conflict-free. */
function claim(key: string, owner: string, opts: {
  origin?: CoordinationOrigin; started?: string | null; teamTarget?: { repo: string; branch?: string; path?: string };
} = {}) {
  const result = acquireCoordination({
    root: fleetRoot, origin: opts.origin ?? 'resource', key, owner,
    leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: `op-${key}`,
    now: NOW, started: opts.started === undefined ? STARTED : opts.started,
    ...(opts.teamTarget === undefined ? {} : { teamTarget: opts.teamTarget }),
  });
  expect(result.status).toBe('acquired');
}

interface ClaimsPage {
  source: string;
  claims: { key: string; owner: string; origin: string; live: boolean; started: string | null }[];
  matched?: number;
  omitted?: number;
  owner?: { ref: string; identity: string | null; registry: string };
  feed?: string;
}

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NAME, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result) as unknown as ClaimsPage & Record<string, unknown>;
};

/** Five claims across every origin and owner label — every filter has a live target. */
function populatedClaims() {
  registerAgentIdentity({ handle: 'worker', aliases: ['lane-worker'] }, { root: fleetRoot });
  claim('repo:ashlrai/phantom', 'worker');
  claim('queue:RQ-ALPHA', 'agent:worker');
  claim('pr:ashlrai/phantom#7', 'agent:other', { started: null });
  claim('path:beta/repo:src/**', 'lane-worker');
  claim('team:gamma/repo:feat', 'agent:lead', {
    origin: 'team', teamTarget: { repo: 'gamma/repo', branch: 'feat' },
  });
  claim('board:delivery-9', 'agent:boardop', { origin: 'board', started: null });
}

describe('ashlr_agent_bus_claims registration', () => {
  it('is a read-class native tool with the shared filter schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: [], additionalProperties: false,
      properties: {
        key: { type: 'string' }, owner: { type: 'string' }, excludeOwner: { type: 'string' },
        contains: { type: 'string' }, origin: { type: 'string', enum: ['resource', 'message', 'team', 'board'] },
        repo: { type: 'string' }, since: { type: 'string' }, before: { type: 'string' },
        job: { type: 'string' }, jobs: { type: 'boolean' }, diverged: { type: 'boolean' },
        result: { type: 'string', enum: ['reserved', 'admitted', 'complete', 'failed'] },
        provider: { type: 'string', enum: ['grokbot', 'openai-dot', 'codex-cmp', 'codex-personal', 'devin', 'cursor-cloud', 'claude', 'glm', 'stacksync', 'local'] },
        status: { type: 'string', enum: ['queued', 'running', 'idle', 'rescheduled', 'blocked', 'done', 'failed', 'terminated'] },
        tier: { type: 'string', enum: ['fast', 'mid', 'work', 'frontier'] },
        announcer: { type: 'string' }, excludeAnnouncer: { type: 'string' },
        to: { type: 'string' }, priority: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3'] },
        channel: { type: 'string' }, topic: { type: 'string' }, id: { type: 'string' },
        limit: { type: 'integer' },
      },
    });
  });
});

describe('ashlr_agent_bus_claims argument gates', () => {
  it('refuses malformed claim keys, labels, needles, origins, repos, times and pages before any store read', async () => {
    const bad: Record<string, unknown>[] = [
      { key: 'bogus' }, { key: 'path:ashlrai/phantom' }, { key: 'repo:not-a-repo' }, { key: 'queue:' }, { key: 5 }, { key: null },
      { owner: 'has space' }, { owner: '' }, { owner: 5 }, { owner: null },
      { excludeOwner: 'has space' }, { excludeOwner: '' }, { excludeOwner: 5 }, { excludeOwner: null },
      { contains: '' }, { contains: '   ' }, { contains: 'x'.repeat(513) }, { contains: 5 }, { contains: null },
      { origin: 'bogus' }, { origin: 'RESOURCE' }, { origin: 1 }, { origin: null },
      { repo: 'not-a-repo' }, { repo: 'a/b/c' }, { repo: '' }, { repo: ' has space ' }, { repo: 5 }, { repo: null },
      { since: 5 }, { since: 'bogus' }, { since: null }, { since: '' },
      { before: 5 }, { before: 'bogus' }, { before: null }, { before: '' },
      { job: 'has space' }, { job: '' }, { job: 'x'.repeat(129) }, { job: 5 }, { job: null },
      { jobs: 'yes' }, { jobs: 1 }, { jobs: null },
      { diverged: 'yes' }, { diverged: 1 }, { diverged: null },
      { result: 'bogus' }, { result: 'DONE' }, { result: '' }, { result: 5 }, { result: null },
      { provider: 'bogus' }, { provider: 'DEVIN' }, { provider: '' }, { provider: 5 }, { provider: null },
      { status: 'DONE' }, { status: 'bogus' }, { status: '' }, { status: 5 }, { status: null },
      { tier: 'bogus' }, { tier: 'WORK' }, { tier: '' }, { tier: 5 }, { tier: null },
      { announcer: 'has space' }, { announcer: '' }, { announcer: 'x'.repeat(129) }, { announcer: 5 }, { announcer: null },
      { excludeAnnouncer: 'has space' }, { excludeAnnouncer: '' }, { excludeAnnouncer: 'x'.repeat(129) }, { excludeAnnouncer: 5 }, { excludeAnnouncer: null },
      { to: 'has space' }, { to: '' }, { to: 'x'.repeat(129) }, { to: 5 }, { to: null },
      { priority: 'bogus' }, { priority: 'p1' }, { priority: '' }, { priority: 5 }, { priority: null },
      { channel: 'Has-Caps' }, { channel: 'has space' }, { channel: '' }, { channel: 'x'.repeat(33) }, { channel: 5 }, { channel: null },
      { topic: 'Has-Caps' }, { topic: 'has space' }, { topic: '' }, { topic: 'x'.repeat(33) }, { topic: 5 }, { topic: null },
      { id: 'has space' }, { id: '' }, { id: 'x'.repeat(129) }, { id: 5 }, { id: null },
      { limit: 0 }, { limit: -1 }, { limit: 1.5 }, { limit: '5' }, { limit: null }, { limit: 1025 },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, runs dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'home', 'fleetRoot', 'agent', 'extra', 'op']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({});
    expect(page['source']).toBe('missing');
  });
});

describe('ashlr_agent_bus_claims read', () => {
  it('reports a verified-empty table on missing state — never an invented list', async () => {
    const page = await read({});
    expect(page['source']).toBe('missing');
    expect(page['claims']).toEqual([]);
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(typeof page['generatedAt']).toBe('string');
  });

  it('lists live claims across every origin with honest fields and no fencing tokens', async () => {
    populatedClaims();
    const page = await read({});
    expect(page['source']).toBe('available');
    const keys = page.claims.map(row => row.key).sort();
    expect(keys).toEqual([
      'board:delivery-9', 'path:beta/repo:src/**', 'pr:ashlrai/phantom#7',
      'queue:RQ-ALPHA', 'repo:ashlrai/phantom', 'team:gamma/repo:feat',
    ]);
    expect(page.claims.every(row => row.live === true)).toBe(true);
    // The fencing token is a bearer capability: it never leaves the store.
    expect(JSON.stringify(page)).not.toMatch(/[a-f0-9]{64}/);
  });

  it('narrows to claims that would block an acquire of the given key', async () => {
    populatedClaims();
    // repo:ashlrai/phantom blocks a path acquire inside it; the queue and
    // board claims block nothing it names.
    const blocked = await read({ key: 'path:ashlrai/phantom:src/**' });
    expect(blocked.claims.map(row => row.key)).toEqual(['repo:ashlrai/phantom']);
    const free = await read({ key: 'queue:RQ-FREE' });
    expect(free.claims).toEqual([]);
    // A pr: key blocks only its own number.
    expect((await read({ key: 'pr:ashlrai/phantom#8' })).claims).toEqual([]);
    expect((await read({ key: 'pr:ashlrai/phantom#7' })).claims.map(row => row.key)).toEqual(['pr:ashlrai/phantom#7']);
  });

  it('resolves owner and excludeOwner through the identity registry', async () => {
    populatedClaims();
    const workerId = stableAgentId('worker');
    for (const ref of ['worker', 'agent:worker', 'lane-worker', workerId]) {
      const page = await read({ owner: ref });
      expect(page.owner).toMatchObject({ ref, identity: workerId, registry: 'available' });
      expect(page.claims.map(row => row.owner).sort()).toEqual(['agent:worker', 'lane-worker', 'worker']);
    }
    // excludeOwner drops every label of the same identity, inverted.
    const others = await read({ excludeOwner: 'worker' });
    expect(others.claims.every(row => !['worker', 'agent:worker', 'lane-worker'].includes(row.owner))).toBe(true);
    expect(others.claims.map(row => row.key).sort()).toEqual([
      'board:delivery-9', 'pr:ashlrai/phantom#7', 'team:gamma/repo:feat',
    ]);
    // An unresolvable ref keeps exact-label matching and says so.
    const labelOnly = await read({ owner: 'unregistered' });
    expect(labelOnly.owner).toMatchObject({ ref: 'unregistered', identity: null, registry: 'available' });
    expect(labelOnly.claims).toEqual([]);
  });

  it('filters by origin class and repo scope', async () => {
    populatedClaims();
    const team = await read({ origin: 'team' });
    expect(team.claims.map(row => row.key)).toEqual(['team:gamma/repo:feat']);
    const board = await read({ origin: 'board' });
    expect(board.claims.map(row => row.key)).toEqual(['board:delivery-9']);
    // repo: keeps claims scoped to the slug — a repo:/path:/pr: key naming
    // it or a team claim whose recorded repo target equals it; queue: and
    // board: claims record no provable repo and never match.
    const phantom = await read({ repo: 'AshlrAI/Phantom' });
    expect(phantom.claims.map(row => row.key).sort()).toEqual(['pr:ashlrai/phantom#7', 'repo:ashlrai/phantom']);
    // gamma/repo matches only the team claim — its recorded repo target —
    // never the beta/repo path claim, a different repo.
    const gamma = await read({ repo: 'gamma/repo' });
    expect(gamma.claims.map(row => row.key)).toEqual(['team:gamma/repo:feat']);
  });

  it('applies contains over the claim row text and the [since, before) window on started', async () => {
    populatedClaims();
    const needle = await read({ contains: 'PHANTOM' });
    expect(needle.claims.map(row => row.key).sort()).toEqual(['pr:ashlrai/phantom#7', 'repo:ashlrai/phantom']);
    // started is the lease's ISO acquisition time; the two claims keeping
    // no start stamp never match a time bound — unknown stays out.
    const since = await read({ since: '2000-01-01T00:00:00Z' });
    expect(since.claims.every(row => row.started !== null)).toBe(true);
    expect(since.claims.map(row => row.key).sort()).toEqual([
      'path:beta/repo:src/**', 'queue:RQ-ALPHA', 'repo:ashlrai/phantom', 'team:gamma/repo:feat',
    ]);
    const window = await read({ since: '2000-01-01T00:00:00Z', before: '2000-01-02T00:00:00Z' });
    expect(window.claims).toEqual([]);
  });

  it('pages with limit and reports the honest matched/omitted totals', async () => {
    populatedClaims();
    const page = await read({ limit: 2 });
    expect(page.claims).toHaveLength(2);
    expect(page.matched).toBe(6);
    expect(page.omitted).toBe(4);
  });

  it('joins each claim with the feed jobs its keys block and reports the feed state', async () => {
    populatedClaims();
    const page = await read({ jobs: true });
    // No work feed was announced under this root, so the feed read resolves
    // honestly — the join reports its own state, never an invented match.
    expect(typeof page.feed).toBe('string');
    expect(page.claims.length).toBe(6);
    // The job scope resolves the named id through the same feed read.
    const scoped = await read({ job: 'RQ-ALPHA' });
    expect(typeof scoped.feed).toBe('string');
    expect(scoped.claims.length).toBeLessThanOrEqual(6);
  });

  it('keeps only claims blocking a diverged feed job under diverged', async () => {
    // A work.post announces RQ-DIV and RQ-OK under the server-owned fleet
    // root; only RQ-DIV's complete result lands after the announcement —
    // the reported-done-but-unreconciled verdict claim list --diverged
    // narrows to.
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: fleetRoot, now: () => at });
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV']), NOW).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), NOW).status).toBe('posted');
    expect(append('w-result-div', { kind: 'work.result', jobId: 'RQ-DIV', claimKey: 'queue:RQ-DIV',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, NOW + 60_000).status).toBe('posted');
    claim('queue:RQ-DIV', 'worker');
    claim('queue:RQ-OK', 'worker');
    claim('repo:other/repo', 'worker');

    const page = await read({ diverged: true });
    expect(page['feed']).toBe('ok');
    expect(page['divergedJobs']).toBe(1);
    expect(page.claims.map(row => row.key)).toEqual(['queue:RQ-DIV']);
    // Without the filter the same table lists every live claim and reports
    // no feed state — the diverged read never ran.
    const plain = await read({});
    expect(plain['feed']).toBeUndefined();
    expect(plain['divergedJobs']).toBeUndefined();
    expect(plain.claims).toHaveLength(3);
  });

  it('keeps only claims blocking a feed job whose newest result reports the outcome', async () => {
    // RQ-DIV stays open on its complete result and RQ-DONE reconciled the
    // same outcome into a terminal status — the status-blind match counts
    // both, where diverged named only RQ-DIV; RQ-FLIP's newest result is
    // the later failed receipt.
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const result = (jobId: string, claimKey: string, outcome: string, receiptId: string) =>
      ({ kind: 'work.result', jobId, claimKey,
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', receiptId, outcome });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: fleetRoot, now: () => at });
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV']), NOW).status).toBe('posted');
    expect(append('w-post-done', post('RQ-DONE', ['queue:RQ-DONE']), NOW).status).toBe('posted');
    expect(append('w-post-flip', post('RQ-FLIP', ['queue:RQ-FLIP']), NOW).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), NOW).status).toBe('posted');
    expect(append('w-status-done', { kind: 'work.status', jobId: 'RQ-DONE', status: 'done' }, NOW + 30_000).status).toBe('posted');
    expect(append('w-result-div', result('RQ-DIV', 'queue:RQ-DIV', 'complete',
      'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-done', result('RQ-DONE', 'queue:RQ-DONE', 'complete',
      'pw-cccccccccccccccccccccccccccccccc'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-flip', result('RQ-FLIP', 'queue:RQ-FLIP', 'failed',
      'pw-dddddddddddddddddddddddddddddddd'), NOW + 60_000).status).toBe('posted');
    claim('queue:RQ-DIV', 'worker');
    claim('queue:RQ-DONE', 'worker');
    claim('queue:RQ-FLIP', 'worker');
    claim('queue:RQ-OK', 'worker');
    claim('repo:other/repo', 'worker');

    const page = await read({ result: 'complete' });
    expect(page['feed']).toBe('ok');
    expect(page['resultJobs']).toBe(2);
    expect(page.claims.map(row => row.key).sort()).toEqual(['queue:RQ-DIV', 'queue:RQ-DONE']);
    const failed = await read({ result: 'failed' });
    expect(failed['resultJobs']).toBe(1);
    expect(failed.claims.map(row => row.key)).toEqual(['queue:RQ-FLIP']);
    // Without the filter the same table lists every live claim and reports
    // no feed state — the result read never ran.
    const plain = await read({});
    expect(plain['feed']).toBeUndefined();
    expect(plain['resultJobs']).toBeUndefined();
    expect(plain.claims).toHaveLength(5);
  });

  it('keeps only claims blocking feed jobs carrying the announced provider, status or tier', async () => {
    // RQ-DEV announces devin at work tier and moves to running; RQ-CLAUDE
    // announces claude at fast tier and stays queued; RQ-NODISP announces
    // codex-cmp with no dispatch spec at all and reports done — each
    // attribute names exactly one job, and the no-spec job never matches a
    // tier, the same verdicts the feed's own attribute filters apply.
    const spec = (tier: string) => ({ tier, scope: 'the scope', acceptance: 'the check' });
    const post = (jobId: string, provider: string, claimKeys: string[], dispatch?: unknown) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys, provider,
        ...(dispatch === undefined ? {} : { dispatch }) });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: fleetRoot, now: () => at });
    expect(append('w-post-dev', post('RQ-DEV', 'devin', ['queue:RQ-DEV'], spec('work')), NOW).status).toBe('posted');
    expect(append('w-post-claude', post('RQ-CLAUDE', 'claude', ['queue:RQ-CLAUDE'], spec('fast')), NOW).status).toBe('posted');
    expect(append('w-post-nodisp', post('RQ-NODISP', 'codex-cmp', ['queue:RQ-NODISP']), NOW).status).toBe('posted');
    expect(append('w-status-dev', { kind: 'work.status', jobId: 'RQ-DEV', status: 'running' }, NOW + 30_000).status).toBe('posted');
    expect(append('w-status-nodisp', { kind: 'work.status', jobId: 'RQ-NODISP', status: 'done' }, NOW + 30_000).status).toBe('posted');
    claim('queue:RQ-DEV', 'worker');
    claim('queue:RQ-CLAUDE', 'worker');
    claim('queue:RQ-NODISP', 'worker');
    claim('repo:other/repo', 'worker');

    const page = await read({ provider: 'devin' });
    expect(page['feed']).toBe('ok');
    expect(page['providerJobs']).toBe(1);
    expect(page.claims.map(row => row.key)).toEqual(['queue:RQ-DEV']);
    const byStatus = await read({ status: 'done' });
    expect(byStatus['statusJobs']).toBe(1);
    expect(byStatus.claims.map(row => row.key)).toEqual(['queue:RQ-NODISP']);
    const byTier = await read({ tier: 'fast' });
    expect(byTier['tierJobs']).toBe(1);
    expect(byTier.claims.map(row => row.key)).toEqual(['queue:RQ-CLAUDE']);
    // The attributes compose conjunctively — a claim must overlap a job
    // carrying every requested attribute.
    const composed = await read({ provider: 'devin', status: 'queued' });
    expect(composed['providerJobs']).toBe(1);
    expect(composed['statusJobs']).toBe(1);
    expect(composed.claims).toEqual([]);
    // Without the filters the same table lists every live claim and
    // reports no feed state or attribute counts — the reads never ran.
    const plain = await read({});
    expect(plain['feed']).toBeUndefined();
    expect(plain['providerJobs']).toBeUndefined();
    expect(plain['statusJobs']).toBeUndefined();
    expect(plain['tierJobs']).toBeUndefined();
    expect(plain.claims).toHaveLength(4);
  });

  it('keeps only claims blocking feed jobs the named announcer posted', async () => {
    // agent-1 announces two jobs and agent-2 one; agent-2 is a registered
    // identity carrying the lane-two alias, so a ref naming the alias
    // resolves to the same announcer under the busWorkFeedOwnerMatcher
    // identity-label rule the feed --owner and claim-next --announcer
    // filters share. Each job declares one queue key its own claim blocks.
    registerAgentIdentity({ handle: 'agent-2', aliases: ['lane-two'] }, { root: fleetRoot });
    const post = (jobId: string, claimKeys: string[]) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, from: string, body: unknown, at: number) =>
      appendBusInbox({ id, from, to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: fleetRoot, now: () => at });
    expect(append('w-post-a1', 'agent-1', post('RQ-A1', ['queue:RQ-A1']), NOW).status).toBe('posted');
    expect(append('w-post-a2', 'agent-1', post('RQ-A2', ['queue:RQ-A2']), NOW).status).toBe('posted');
    expect(append('w-post-b1', 'agent-2', post('RQ-B1', ['queue:RQ-B1']), NOW).status).toBe('posted');
    claim('queue:RQ-A1', 'worker');
    claim('queue:RQ-A2', 'worker');
    claim('queue:RQ-B1', 'worker');
    claim('repo:other/repo', 'worker');

    const byAnnouncer = await read({ announcer: 'agent-1' });
    expect(byAnnouncer['feed']).toBe('ok');
    expect(byAnnouncer['announcerJobs']).toBe(2);
    expect(byAnnouncer.claims.map(row => row.key).sort()).toEqual(['queue:RQ-A1', 'queue:RQ-A2']);
    // The alias resolves to agent-2's announced job — never an exact-label
    // guess that would miss it.
    const byAlias = await read({ announcer: 'lane-two' });
    expect(byAlias['announcerJobs']).toBe(1);
    expect(byAlias.claims.map(row => row.key)).toEqual(['queue:RQ-B1']);
    // excludeAnnouncer inverts the same match: only claims blocking jobs a
    // ref OTHER than the excluded one announced survive.
    const excluded = await read({ excludeAnnouncer: 'agent-1' });
    expect(excluded['excludeAnnouncerJobs']).toBe(1);
    expect(excluded.claims.map(row => row.key)).toEqual(['queue:RQ-B1']);
    // Without the filters the same table lists every live claim and
    // reports no feed state or announcer counts — the reads never ran.
    const plain = await read({});
    expect(plain['feed']).toBeUndefined();
    expect(plain['announcerJobs']).toBeUndefined();
    expect(plain['excludeAnnouncerJobs']).toBeUndefined();
    expect(plain.claims).toHaveLength(4);
  });

  it('keeps only claims blocking feed jobs matching the announcement envelope filters', async () => {
    // worker is a registered agent and an ops-channel member; atlas announces
    // every job. Each job declares one queue key its own claim blocks, so
    // every envelope attribute names a known set of feed jobs — the same
    // announcement-envelope verdicts the feed's own --to/--priority/
    // --channel/--topic/--id filters apply.
    registerAgentIdentity({ handle: 'worker' }, { root: fleetRoot });
    registerAgentIdentity({ handle: 'atlas' }, { root: fleetRoot });
    createAgentChannel({ name: 'ops', createdBy: 'atlas', members: ['worker'] }, { root: fleetRoot });
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b',
      claimKeys: [`queue:${jobId}`], provider: 'devin' });
    const append = (id: string, to: string, priority: string, jobId: string) =>
      appendBusInbox({ id, from: 'agent:atlas', to, priority, ttl: 86_400_000,
        body: post(jobId) }, { root: fleetRoot, now: () => NOW });
    // RQ-OP addresses the ops room (worker is a member) at P2; RQ-DM addresses
    // agent:worker directly at P0; RQ-LEAD addresses leaders at P3.
    expect(append('w-post-op', 'group:ops:deploy', 'P2', 'RQ-OP').status).toBe('posted');
    expect(append('w-post-dm', 'agent:worker', 'P0', 'RQ-DM').status).toBe('posted');
    expect(append('w-post-lead', 'leaders', 'P3', 'RQ-LEAD').status).toBe('posted');
    claim('queue:RQ-OP', 'worker-1');
    claim('queue:RQ-DM', 'worker-2');
    claim('queue:RQ-LEAD', 'worker-3');
    claim('repo:other/repo', 'worker-4');

    const keys = (page: ClaimsPage & Record<string, unknown>) => page.claims.map(row => row.key).sort();
    // `to` reaches the ops-channel post (worker is a member) and the direct
    // agent:worker post, not the leaders post.
    const byTo = await read({ to: 'worker' });
    expect(byTo['feed']).toBe('ok');
    expect(byTo['toJobs']).toBe(2);
    expect(keys(byTo)).toEqual(['queue:RQ-DM', 'queue:RQ-OP']);
    expect((await read({ to: 'ghost' }))['toJobs']).toBe(0);
    // priority reads the announcement envelope's own P0..P3 band.
    expect((await read({ priority: 'P0' }))['priorityJobs']).toBe(1);
    expect(keys(await read({ priority: 'P0' }))).toEqual(['queue:RQ-DM']);
    // channel matches the raw group:<channel>: prefix; topic the exact
    // groupAddressTopicOf component — composing into room AND topic.
    expect((await read({ channel: 'ops' }))['channelJobs']).toBe(1);
    expect(keys(await read({ channel: 'ops' }))).toEqual(['queue:RQ-OP']);
    expect((await read({ channel: 'ghost' }))['channelJobs']).toBe(0);
    expect((await read({ topic: 'deploy' }))['topicJobs']).toBe(1);
    expect(keys(await read({ topic: 'deploy' }))).toEqual(['queue:RQ-OP']);
    expect(keys(await read({ channel: 'ops', topic: 'general' }))).toEqual([]);
    // id keeps the claims blocking the job each retained envelope citation
    // belongs to — the work.post announcement's own wire id here.
    expect((await read({ id: 'w-post-op' }))['idJobs']).toBe(1);
    expect(keys(await read({ id: 'w-post-op' }))).toEqual(['queue:RQ-OP']);
    expect(keys(await read({ id: 'w-post-ghost' }))).toEqual([]);
    // The filters compose conjunctively over the same feed read.
    expect(keys(await read({ to: 'worker', priority: 'P0' }))).toEqual(['queue:RQ-DM']);
    // Without the filters the same table lists every live claim and reports
    // no feed state or envelope counts — the reads never ran.
    const plain = await read({});
    expect(plain['feed']).toBeUndefined();
    expect(plain['toJobs']).toBeUndefined();
    expect(plain['priorityJobs']).toBeUndefined();
    expect(plain['channelJobs']).toBeUndefined();
    expect(plain['topicJobs']).toBeUndefined();
    expect(plain['idJobs']).toBeUndefined();
    expect(plain.claims).toHaveLength(4);
  });

  it('keeps unavailable honest — a damaged store never reads as an empty list', async () => {
    populatedClaims();
    mkdirSync(join(fleetRoot, 'coordination'), { recursive: true });
    writeFileSync(join(fleetRoot, 'coordination', 'claims.json'), 'invalid JSON');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['status']).toBe('unavailable');
    expect(page).not.toHaveProperty('claims');
  });
});
