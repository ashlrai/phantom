import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { consumePeerWork } from '../src/core/agentnet/work-dispatch.js';
import { sendPeerMessage, readPeerInbox, type PeerBusOptions } from '../src/core/agentnet/peer-bus.js';
import { workResultBodySchema } from '../src/core/agents/bus-v2-schema.js';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { acquireCoordination, listCoordination } from '../src/core/agents/claim-store.js';
import { readBusWorkFeed } from '../src/core/agents/bus-work-feed-read.js';
import { readBusWakes } from '../src/core/fleet/bus-wake-queue.js';
import { appendBusInbox, listBusInboxAfter } from '../src/core/fleet/bus-inbox.js';
import { QueueStore } from '../src/core/queue/store.js';
import { cmdAgentnet } from '../src/cli/agentnet.js';

let root: string, now: number, store: QueueStore;
const session = (n = 0) => ({ lane: `lane-${n}`, sessionId: `session-${n}`, token: `synthetic-session-${n}-` + 'a'.repeat(32) });
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const options = () => ({ bindings: join(root, 'bindings.json'), busRoot: root, runsDir: root, now: () => now });
const work = () => ({ kind: 'work.post' as const, jobId: 'RQ-DOCS', title: 'Fix spelling', repo: 'ashlrai/phantom',
  claimKeys: ['queue:RQ-DOCS', 'path:ashlrai/phantom:docs/AGENT-BUS.md'], provider: 'devin',
  dispatch: { tier: 'fast' as const, scope: 'Fix spelling in the bus guide.', acceptance: 'Documentation links pass.' } });
const policy = () => ({ version: 1, enabled: true, peers: ['agent0', 'agent1', 'agent2'],
  repositories: [{ repo: 'ashlrai/phantom', tierCeiling: 'mid', paths: ['docs/AGENT-BUS.md'] }] });
const write = (name: string, value: unknown) => writeFileSync(join(root, name), JSON.stringify(value), { mode: 0o600 });
const journal = () => JSON.parse(readFileSync(join(root, 'agentnet/work-dispatch.json'), 'utf8'));
const peerSlack = (): Pick<PeerBusOptions, 'readPolicy' | 'call'> => ({
  readPolicy: () => ({ config: { bridgeId: 'slack', teamId: 'TTEAM', ownUserId: 'UAGENT0', ownBotId: 'BAGENT0',
    botTokenRef: 'phm_TEST_TOKEN', map: [{ topic: 'mesh', channel: 'CMESH' }] }, confirmedByMason: false,
  teamIdentities: [0, 1, 2].map(n => ({ channel: 'slack' as const, id: `UAGENT${n}` })) }),
  call: async (method, args) => method === 'conversations.info'
    ? { channel: { id: 'CMESH', is_channel: true, is_shared: false, is_ext_shared: false, is_pending_ext_shared: false, context_team_id: 'TTEAM' } }
    : method === 'conversations.members' ? { members: ['UAGENT0', 'UAGENT1', 'UAGENT2'] }
      : { user: { id: args?.user, team_id: 'TTEAM', is_bot: true } },
});
const messages = () => {
  const page = listBusInboxAfter(0, 100, { root, now: () => now });
  if (page.status !== 'ok') throw new Error('fixture bus unavailable');
  return page.messages;
};
const replies = () => messages().filter(m => (m.envelope.body as { kind?: string }).kind === 'work.result');
const resultOutcomes = (read: { status: string; messages?: Array<{ envelope: { body: unknown } }> }) =>
  (read.messages ?? []).filter(m => (m.envelope.body as { kind?: string }).kind === 'work.result')
    .map(m => workResultBodySchema.parse(m.envelope.body).outcome);
// Private admission fixtures also exercise malformed durable messages; raw bus writes alone do not qualify.
function admit(body: unknown = work(), target = 'agent1', peer = 'agent0', authenticated = true) {
  const envelope = { id: `peer-${randomUUID()}`, from: peer, to: target, priority: 'P2' as const, ttl: 86_400_000, body };
  expect(appendBusInbox(envelope, { root, now: () => now }).status).toBe('posted');
  if (authenticated) {
    const name = 'agentnet/coordination.json';
    const rows = existsSync(join(root, name)) ? JSON.parse(readFileSync(join(root, name), 'utf8')) : [];
    write(name, [...rows, { id: envelope.id, fromAgent: peer, target, origin: envelope.id,
      digest: hash(envelope), hopCount: 1, threadId: envelope.id, at: now }]);
  }
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'peer-work-')); now = Date.now();
  vi.stubEnv('HOME', root); vi.stubEnv('ASHLR_HOME', join(root, '.ashlr'));
  mkdirSync(join(root, '.ashlr'), { mode: 0o700 }); mkdirSync(join(root, 'agentnet'), { mode: 0o700 });
  write('bindings.json', { version: 1, peers: Array.from({ length: 3 }, (_, n) => ({ callsign: `agent${n}`,
    lane: session(n).lane, sessionId: session(n).sessionId,
    sessionHash: hash([session(n).lane, session(n).sessionId, session(n).token]), expiresAt: now + 3_600_000,
    teamId: 'TTEAM', userId: `UAGENT${n}`, botId: `BAGENT${n}`, topic: 'mesh' })) });
  write('dispatch.json', policy());
  writeFileSync(join(root, '.ashlr/comms.toml'), 'confirmedByMason = true\n', { mode: 0o600 });
  writeFileSync(join(root, '.ashlr/agent-network.toml'), '[team]\nidentities = [' +
    [0, 1, 2].map(n => `{ channel = "bus", id = "agent${n}" }`).join(',') + ']\n', { mode: 0o600 });
  store = new QueueStore(join(root, 'queue'));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });

describe('bounded peer work feed dispatch', () => {
  it('posts through authenticated peer admission, previews without writes, then exclusively claims and replies', async () => {
    const posted = await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(),
      { ...options(), ...peerSlack() });
    expect(posted.status).toBe('drafted');
    expect(await consumePeerWork(session(1), {}, options())).toMatchObject({ dryRun: true, results: [{ status: 'proposed' }] });
    expect(existsSync(store.path)).toBe(false); expect(existsSync(join(root, 'agentnet/work-dispatch.json'))).toBe(false);
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ results: [{ status: 'admitted' }] });
    expect((await store.read()).jobs).toMatchObject([{ status: 'CLAIMED', exclusive: true, claims: [{ owner: 'peer:agent0' }] }]);
    expect(replies().map(m => workResultBodySchema.parse(m.envelope.body).outcome)).toEqual(['reserved', 'admitted']);
    expect(replies().every(m => m.envelope.to === 'agent0')).toBe(true);
    expect(JSON.stringify(journal())).not.toContain(work().dispatch.scope);
  });
  it('refuses work proposals the shared feed cannot attribute or deduplicate', async () => {
    const { provider: _provider, ...providerless } = work();
    // No provider and no registered runtime for the callsign: the feed would refuse missing-provider.
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: providerless }, session(), options()))
      .toMatchObject({ status: 'refused', reason: 'work-provider-required' });
    expect(messages()).toHaveLength(0);
    // A registered callsign runtime is the provider hint the feed resolves.
    expect(registerAgentIdentity({ handle: 'agent0', runtime: { cli: 'codex', provider: 'codex-cmp', model: null } },
      { root, now: () => now }).status).toBe('created');
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: providerless }, session(),
      { ...options(), ...peerSlack() })).toMatchObject({ status: 'drafted' });
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'ok',
      jobs: [{ id: 'RQ-DOCS', owner: 'agent0', provider: 'codex-cmp' }] });
    // The same job id cannot be announced twice: the feed would refuse duplicate-job.
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), options()))
      .toMatchObject({ status: 'refused', reason: 'work-job-exists' });
    expect(messages()).toHaveLength(1);
  });
  it('refuses work proposals while the feed projection is refused, but not peer mail', async () => {
    // A raw bus write bypasses the peer guard and poisons the shared projection.
    expect(appendBusInbox({ id: `peer-${randomUUID()}`, from: 'ghost', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'work.post', jobId: 'RQ-POISON', title: 'x', repo: 'a/b',
        claimKeys: ['repo:a/b'] } }, { root, now: () => now }).status).toBe('posted');
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'refused', reason: 'missing-provider' });
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), options()))
      .toMatchObject({ status: 'refused', reason: 'work-feed-refused' });
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'query', text: 'ping' }, session(),
      { ...options(), ...peerSlack() })).toMatchObject({ status: 'drafted' });
  });
  it('admits owner work.status on the peer path and refuses foreign, unknown or malformed updates', async () => {
    const opts = { ...options(), ...peerSlack() };
    const status = (jobId: string, value: string, extra: Record<string, unknown> = {}) =>
      ({ kind: 'work.status' as const, jobId, status: value, ...extra });
    // Schema and audience rules still bind: a bad status value or a channel target never parses.
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: status('RQ-DOCS', 'bogus') }, session(), opts)).toMatchObject({ status: 'refused', reason: 'invalid-peer-message' });
    expect(await sendPeerMessage({ channel: 'CMESH', kind: 'task', text: 'Status',
      work: status('RQ-DOCS', 'running') }, session(), opts)).toMatchObject({ status: 'refused', reason: 'invalid-peer-message' });
    // A status naming no announced job refuses before any write.
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: status('RQ-DOCS', 'running') }, session(), opts))
      .toMatchObject({ status: 'refused', reason: 'work-job-unknown' });
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), opts))
      .toMatchObject({ status: 'drafted' });
    // Only the announcing callsign may move the job; peers cannot forge progress.
    for (const n of [1, 2]) {
      expect(await sendPeerMessage({ toAgent: 'agent0', kind: 'task', text: 'Status',
        work: status('RQ-DOCS', 'done') }, session(n), opts))
        .toMatchObject({ status: 'refused', reason: 'work-status-not-owner' });
    }
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'ok', jobs: [{ id: 'RQ-DOCS', status: 'queued' }] });
    // The owner reports progress; the addressed peer's read admits the status envelope.
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status update',
      work: status('RQ-DOCS', 'running', { detail: 'Claimed.' }) }, session(), opts))
      .toMatchObject({ status: 'drafted' });
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'ok', jobs: [{ id: 'RQ-DOCS', status: 'running' }] });
    const inbox = readPeerInbox(session(1), 0, options());
    if (inbox.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(inbox.messages.map(m => (m.envelope.body as { kind?: string }).kind)).toContain('work.status');
  });
  it('runs the shared work.status post-accept effects on the peer path', async () => {
    const opts = { ...options(), ...peerSlack() };
    const announce = await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), opts);
    expect(announce).toMatchObject({ status: 'drafted' });
    // A work.post carries no status effects.
    expect('statusRecorded' in announce).toBe(false);
    // A non-terminal status records the durable registry row but never fans out.
    const running = await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'running' } }, session(), opts);
    expect(running).toMatchObject({ status: 'drafted', statusRecorded: true });
    expect('claimHoldersWoken' in running).toBe(false);
    expect(listCoordination(root, now).statuses).toMatchObject([
      { jobId: 'RQ-DOCS', owner: 'agent0', provider: 'devin', repo: 'ashlrai/phantom', status: 'running' }]);
    // The poster's callsign is a registered identity here, so its own claims —
    // under any of its labels — never wake; unrelated keys never count.
    expect(registerAgentIdentity({ handle: 'agent0', aliases: ['boss-lane'] }, { root, now: () => now }).status).toBe('created');
    const hold = (key: string, owner: string) => {
      const result = acquireCoordination({ root, origin: 'resource', key, owner,
        leaseMs: 600_000, leaseUntil: now + 600_000, sourceId: `test:${key}`, now });
      expect(result.status).toBe('acquired');
    };
    hold('queue:RQ-DOCS', 'agent1');
    hold('path:ashlrai/phantom:docs/AGENT-BUS.md', 'boss-lane');
    hold('queue:RQ-OTHER', 'agent2');
    const done = await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'done' } }, session(), opts);
    expect(done).toMatchObject({ status: 'drafted', statusRecorded: true, claimHoldersWoken: 1, claimHolders: 1 });
    expect(listCoordination(root, now).statuses).toMatchObject([{ jobId: 'RQ-DOCS', status: 'done' }]);
    const wakes = readBusWakes({ root });
    expect(wakes.state).toBe('ok');
    expect(wakes.wakes).toEqual([expect.objectContaining({ kind: 'bus.send', from: 'agent0', to: 'agent1' })]);
  });
  it('reports peer work.status effects unknown when the coordination table is unreadable', async () => {
    const opts = { ...options(), ...peerSlack() };
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), opts))
      .toMatchObject({ status: 'drafted' });
    mkdirSync(join(root, 'coordination'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'coordination', 'claims.json'), '{broken', { mode: 0o600 });
    const done = await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'done' } }, session(), opts);
    // The accepted post still lands; both effects report unknown, never a guessed count.
    expect(done).toMatchObject({ status: 'drafted', statusRecorded: null, claimHoldersWoken: null, claimHolders: null });
    expect(readBusWakes({ root }).wakes).toHaveLength(0);
  });
  it('refuses peer work.status while the shared feed projection is refused', async () => {
    // A raw foreign status already poisons the projection; peer sends must not add to it.
    expect(appendBusInbox({ id: `peer-${randomUUID()}`, from: 'agent0', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'work.post', jobId: 'RQ-DOCS', title: 'x', repo: 'ashlrai/phantom',
        claimKeys: ['queue:RQ-DOCS'], provider: 'devin' } }, { root, now: () => now }).status).toBe('posted');
    expect(appendBusInbox({ id: `peer-${randomUUID()}`, from: 'agent2', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'done' } }, { root, now: () => now }).status).toBe('posted');
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'refused', reason: 'owner-mismatch' });
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status',
      work: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'running' } }, session(), { ...options(), ...peerSlack() }))
      .toMatchObject({ status: 'refused', reason: 'work-feed-refused' });
  });
  it('closes the peer work lifecycle: dispatch result then owner work.status done', async () => {
    const opts = { ...options(), ...peerSlack() };
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Proposed work', work: work() }, session(), opts))
      .toMatchObject({ status: 'drafted' });
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ results: [{ status: 'admitted' }] });
    const job = (await store.read()).jobs[0]!;
    await store.finish(job.id, 'peer:agent0', {});
    await consumePeerWork(session(1), { apply: true }, options());
    // work.result proves queue completion; the owner's status still moves the feed job.
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'ok', jobs: [{ id: 'RQ-DOCS', status: 'queued' }] });
    expect(await sendPeerMessage({ toAgent: 'agent1', kind: 'task', text: 'Status update',
      work: { kind: 'work.status', jobId: 'RQ-DOCS', status: 'done' } }, session(), opts))
      .toMatchObject({ status: 'drafted' });
    expect(readBusWorkFeed({ root, now: () => now })).toMatchObject({ status: 'ok', jobs: [{ id: 'RQ-DOCS', status: 'done' }] });
  });
  it('deduplicates replays and competing consumers across different message ids', async () => {
    admit(); admit(work(), 'agent2');
    await Promise.all([1, 2].map(n => consumePeerWork(session(n), { apply: true }, options())));
    for (const n of [1, 2]) await consumePeerWork(session(n), { apply: true }, options());
    const jobs = (await store.read()).jobs;
    expect(jobs).toHaveLength(1); expect(jobs[0]!.claims).toHaveLength(1); expect(journal().receipts).toHaveLength(1);
    expect(replies()).toHaveLength(2);
    admit({ ...work(), title: 'Changed identity contents' });
    expect((await consumePeerWork(session(1), { apply: true }, options())).results).toContainEqual(expect.objectContaining({ reason: 'claim-conflict' }));
  });
  it.each([
    [{ repo: 'other/repo' }, 'repo-not-allowed'],
    [{ dispatch: { ...work().dispatch, tier: 'frontier' } }, 'tier-ceiling'],
    [{ claimKeys: ['queue:RQ-DOCS', 'path:ashlrai/phantom:src/core/authority/policy.ts'] }, 'paths-not-allowed'],
    [{ claimKeys: ['queue:RQ-DOCS', 'path:ashlrai/phantom:docs/**'] }, 'paths-not-allowed'],
    [{ dispatch: { ...work().dispatch, scope: 'x'.repeat(4001) } }, 'invalid-work-post'],
    [{ dispatch: { ...work().dispatch, scope: 'x'.repeat(4000) } }, 'invalid-prompt'],
    [{ dispatch: { ...work().dispatch, command: 'touch /tmp/peer-must-not-run' } }, 'invalid-work-post'],
    [{ dispatch: { ...work().dispatch, scope: 'bad\0text' } }, 'invalid-prompt'],
    [{ dispatch: { ...work().dispatch, acceptance: 'ghp_' + 'a'.repeat(30) } }, 'invalid-prompt'],
  ])('refuses unsafe work %j with a bounded reason', async (patch, reason) => {
    admit({ ...work(), ...patch });
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ results: [{ status: reason === 'invalid-work-post' ? 'refused' : 'failed', reason }] });
    expect((await store.read()).jobs).toHaveLength(0);
    for (const reply of replies()) expect(workResultBodySchema.safeParse(reply.envelope.body).success).toBe(true);
  });
  it.each(['kill', 'comms', 'allowlist', 'disabled'])('%s blocks every claim and result send', async gate => {
    admit();
    if (gate === 'kill') writeFileSync(join(root, '.ashlr/KILL'), 'halt');
    if (gate === 'comms') writeFileSync(join(root, '.ashlr/comms.toml'), 'confirmedByMason = false\n');
    if (gate === 'allowlist') writeFileSync(join(root, '.ashlr/agent-network.toml'), '[team]\nidentities = []\n');
    if (gate === 'disabled') write('dispatch.json', { ...policy(), enabled: false });
    expect((await consumePeerWork(session(1), { apply: true }, options())).status).toBe('refused');
    expect((await store.read()).jobs).toHaveLength(0); expect(replies()).toHaveLength(0);
    expect(existsSync(join(root, 'agentnet/work-dispatch.json'))).toBe(false);
  });
  it('ignores unauthenticated labels and peer status claims', async () => {
    admit(work(), 'agent1', 'agent0', false);
    admit({ kind: 'work.status', jobId: work().jobId, status: 'done' });
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ results: [] });
    expect((await store.read()).jobs).toHaveLength(0); expect(replies()).toHaveLength(0);
  });
  it('recovers a crash after the queue commit without taking a second claim', async () => {
    admit(); const original = QueueStore.prototype.claim;
    const crash = vi.spyOn(QueueStore.prototype, 'claim').mockImplementationOnce(async function (this: QueueStore, ...args) {
      await original.apply(this, args); throw new Error('simulated crash');
    });
    expect((await consumePeerWork(session(1), { apply: true }, options())).status).toBe('refused'); crash.mockRestore();
    expect(journal().receipts[0].outcome).toBe('reserved');
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ results: [{ status: 'duplicate' }] });
    expect(journal().receipts[0].outcome).toBe('admitted');
    expect((await store.read()).jobs[0]!.claims).toHaveLength(1); expect(replies()).toHaveLength(2);
  });
  it('rechecks KILL inside the queue lock and leaves no READY job behind', async () => {
    admit(); const original = QueueStore.prototype.claim;
    vi.spyOn(QueueStore.prototype, 'claim').mockImplementationOnce(async function (this: QueueStore, ...args) {
      writeFileSync(join(root, '.ashlr/KILL'), 'halt'); return original.apply(this, args);
    });
    expect((await consumePeerWork(session(1), { apply: true }, options())).status).toBe('refused');
    expect((await store.read()).jobs).toHaveLength(0);
    expect(replies().map(m => workResultBodySchema.parse(m.envelope.body).outcome)).toEqual(['reserved']);
  });
  it.each([false, true])('reports terminal queue state after cursor advance (failure=%s)', async failed => {
    admit(); await consumePeerWork(session(1), { apply: true }, options());
    const job = (await store.read()).jobs[0]!;
    await store.finish(job.id, 'peer:agent0', failed ? { reason: 'Execution failed' } : {});
    // Cursor advance cannot hide terminal reconciliation.
    await consumePeerWork(session(1), { apply: true, after: messages().at(-1)!.cursor }, options());
    expect(workResultBodySchema.parse(replies().at(-1)!.envelope.body).outcome).toBe(failed ? 'failed' : 'complete');
    await consumePeerWork(session(1), { apply: true }, options()); expect(replies()).toHaveLength(3);
  });
  it('recovers reserved queue evidence after the original feed and admission receipt expire', async () => {
    admit(); const original = QueueStore.prototype.claim;
    const crash = vi.spyOn(QueueStore.prototype, 'claim').mockImplementationOnce(async function (this: QueueStore, ...args) {
      await original.apply(this, args); throw new Error('simulated crash');
    });
    expect((await consumePeerWork(session(1), { apply: true }, options())).status).toBe('refused'); crash.mockRestore();
    now += 86_400_001;
    const bindings = JSON.parse(readFileSync(join(root, 'bindings.json'), 'utf8'));
    for (const peer of bindings.peers) peer.expiresAt = now + 3_600_000;
    write('bindings.json', bindings);
    expect(await consumePeerWork(session(1), { apply: true }, options())).toMatchObject({ status: 'ok', results: [] });
    expect(journal().receipts[0].outcome).toBe('admitted');
    expect((await store.read()).jobs[0]!.claims).toHaveLength(1);
    expect(replies()).toHaveLength(1);
  });
  it('wires CLI preview/apply and refuses message-selected policy flags', async () => {
    admit(); const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdAgentnet(['peers', 'dispatch', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string).dryRun).toBe(true);
    expect(await cmdAgentnet(['peers', 'dispatch', '--apply', '--json'], options(), session(1))).toBe(0);
    expect((await store.read()).jobs).toHaveLength(1);
    expect(await cmdAgentnet(['peers', 'dispatch', '--policy', 'untrusted'], options(), session(1))).toBe(2);
  });
  it('keeps legacy work posts coordination-only and rejects secret-shaped or malformed job ids', async () => {
    const { dispatch: _dispatch, ...legacy } = work();
    admit(legacy); admit({ ...work(), jobId: 'RQ-DOCS\n' }); admit({ ...work(), jobId: 'ghp_' + 'a'.repeat(30) });
    expect((await consumePeerWork(session(1), { apply: true }, options())).results.map(r => r.status)).toEqual(['ignored', 'refused', 'refused']);
    expect((await store.read()).jobs).toHaveLength(0); expect(replies()).toHaveLength(0);
  });
  it('uses the queue lock itself to reject competing atomic intakes without replacing an existing job', async () => {
    const job = { id: 'atomic-peer', status: 'READY' as const, priority: 'P2', repo: 'ashlrai/phantom', tier: 'fast',
      scope: 'Bounded task', acceptance: 'Pass', claims: [], deps: [] };
    const results = await Promise.allSettled([0, 1].map(n => store.claim(job.id, `peer:agent${n}`, { job, guard: () => {} })));
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect((await store.read()).jobs[0]!.claims).toHaveLength(1);
    await expect(store.claim('other', 'peer:agent0', { job, guard: () => {} })).rejects.toThrow('Invalid claim intake');
    expect((await store.read()).jobs).toHaveLength(1);
  });
  it('surfaces only the journal-proven latest work.result to the addressed peer', async () => {
    admit();
    expect(readPeerInbox(session(0), 0, options())).toMatchObject({ workResults: 'missing' });
    await consumePeerWork(session(1), { apply: true }, options());
    const admitted = readPeerInbox(session(0), 0, options());
    expect(admitted).toMatchObject({ status: 'ok', workResults: 'available' });
    if (admitted.status !== 'ok') throw new Error('fixture inbox unavailable');
    // Only the latest sent outcome is admitted; the superseded reserved reply and the work.post stay off this peer's read.
    expect(resultOutcomes(admitted)).toEqual(['admitted']);
    expect(admitted.messages).toHaveLength(1);
    const other = readPeerInbox(session(2), 0, options());
    if (other.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(other.messages).toHaveLength(0);
    const job = (await store.read()).jobs[0]!;
    await store.finish(job.id, 'peer:agent0', {});
    await consumePeerWork(session(1), { apply: true }, options());
    const complete = readPeerInbox(session(0), 0, options());
    if (complete.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(resultOutcomes(complete)).toEqual(['complete']);
    expect(complete.messages).toHaveLength(1);
  });
  it('never admits forged, misoutcomed or misaddressed work.result envelopes', async () => {
    admit();
    await consumePeerWork(session(1), { apply: true }, options());
    const key = hash(['ashlrai/phantom', 'RQ-DOCS']).slice(0, 32);
    const receiptId = `pw-${key}`, queueId = `peer-work-${key}`;
    const forged = (id: string, body: unknown) => appendBusInbox(
      { id, from: 'agent1', to: 'agent0', priority: 'P2' as const, ttl: 86_400_000, body }, { root, now: () => now });
    // An unknown receipt id and a real receipt id at an outcome the journal never sent are both refused.
    expect(forged(`pw-${'f'.repeat(32)}-complete`, { kind: 'work.result', jobId: 'RQ-DOCS',
      claimKey: `queue:${queueId}`, queueId, receiptId: `pw-${'f'.repeat(32)}`, outcome: 'complete' }).status).toBe('posted');
    expect(forged(`${receiptId}-failed`, { kind: 'work.result', jobId: 'RQ-DOCS',
      claimKey: `queue:${queueId}`, queueId, receiptId, outcome: 'failed', reason: 'repo-not-allowed' }).status).toBe('posted');
    const read = readPeerInbox(session(0), 0, options());
    if (read.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(resultOutcomes(read)).toEqual(['admitted']);
  });
  it('a squatting forged result id cannot vouch for false content', async () => {
    admit();
    const key = hash(['ashlrai/phantom', 'RQ-DOCS']).slice(0, 32);
    // A local writer squats the future complete id with wrong content before dispatch publishes it.
    expect(appendBusInbox({ id: `pw-${key}-complete`, from: 'agent1', to: 'agent0', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'work.result', jobId: 'RQ-FORGED', claimKey: `queue:peer-work-${key}`,
        queueId: `peer-work-${key}`, receiptId: `pw-${key}`, outcome: 'complete' } }, { root, now: () => now }).status).toBe('posted');
    await consumePeerWork(session(1), { apply: true }, options());
    const job = (await store.read()).jobs[0]!;
    await store.finish(job.id, 'peer:agent0', {});
    await consumePeerWork(session(1), { apply: true }, options());
    expect(journal().receipts[0].outcome).toBe('complete');
    const read = readPeerInbox(session(0), 0, options());
    if (read.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(resultOutcomes(read)).toEqual([]);
  });
  it('keeps peer admission while reporting an unreadable dispatch journal', async () => {
    admit({ kind: 'note', text: 'plain peer note' });
    writeFileSync(join(root, 'agentnet/work-dispatch.json'), 'not-json', { mode: 0o600 });
    const read = readPeerInbox(session(1), 0, options());
    expect(read).toMatchObject({ workResults: 'unavailable' });
    if (read.status !== 'ok') throw new Error('fixture inbox unavailable');
    expect(read.messages).toHaveLength(1);
    expect((read.messages[0]!.envelope.body as { kind?: string }).kind).toBe('note');
  });
  it('answers unavailable — never a thrown read — when the coordination ledger cannot be read', async () => {
    admit({ kind: 'note', text: 'plain peer note' });
    // The ledger is the admission proof for every non-work.result message;
    // corrupting it makes the admitted set unprovable, so the read reports
    // the same unavailable verdict its fleet-wide siblings give.
    writeFileSync(join(root, 'agentnet/coordination.json'), 'not-json', { mode: 0o600 });
    const read = readPeerInbox(session(1), 0, options());
    expect(read).toEqual({ status: 'unavailable', callsign: 'agent1', workResults: 'missing', coordination: 'unavailable' });
    // The consumer maps the same typed verdict to its refusal — the apply
    // pass claims nothing: no queue job, no journaled receipt, no reply.
    expect(await consumePeerWork(session(1), { apply: true }, options()))
      .toMatchObject({ status: 'refused' });
    expect(existsSync(store.path)).toBe(false);
    expect(journal().receipts).toHaveLength(0);
    expect(replies()).toHaveLength(0);
    // The CLI prints the typed page itself, not the generic catch-all a
    // thrown store read used to collapse into; the refused apply pass above
    // already persisted its empty journal, so workResults reads available.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdAgentnet(['peers', 'read', '--json'], options(), session(1))).toBe(1);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string))
      .toEqual({ status: 'unavailable', callsign: 'agent1', workResults: 'available', coordination: 'unavailable' });
  });
  it('narrows the work.post candidate set with the shared peer read filters', async () => {
    admit();
    admit({ ...work(), jobId: 'RQ-TEST', title: 'Add coverage',
      claimKeys: ['queue:RQ-TEST', 'path:ashlrai/phantom:docs/AGENT-BUS.md'],
      dispatch: { tier: 'fast' as const, scope: 'Add coverage.', acceptance: 'Tests pass.' } });
    // Unfiltered still sees both proposals; `admitted`/`matched` report the page's
    // pre-filter and post-filter candidate totals — here they agree.
    expect(await consumePeerWork(session(1), {}, options())).toMatchObject({ dryRun: true, admitted: 2, matched: 2 });
    // --job selects exactly the named proposal through the same citation peers read uses;
    // admitted stays the pre-filter total while matched narrows to the one kept.
    expect(await consumePeerWork(session(1), { filters: { job: 'RQ-DOCS' } }, options()))
      .toMatchObject({ dryRun: true, admitted: 2, matched: 1, results: [{ status: 'proposed' }] });
    // --contains reads the same scrubbed body summary every bus read's filter does.
    expect(await consumePeerWork(session(1), { filters: { contains: 'coverage' } }, options()))
      .toMatchObject({ admitted: 2, matched: 1 });
    // A --from filter naming a sender the page carried no proposals from matches
    // nothing yet still reports admitted 2 — "work arrived, your filter held it
    // back" is never the same lie as a genuinely dry admitted 0 page.
    expect(await consumePeerWork(session(1), { filters: { from: 'agent2' } }, options()))
      .toMatchObject({ admitted: 2, matched: 0, results: [] });
    // --key keeps only proposals whose declared claimKeys overlap the query
    // under the shared claimKeysOverlap verdict peers read applies: a repo:
    // query matches each proposal's declared path: key in that repo, a path:
    // glob overlaps the declared docs glob, and queue: selects one proposal —
    // kinds never cross, so a foreign repo or unmatched queue id holds both back.
    expect(await consumePeerWork(session(1), { filters: { key: 'repo:ashlrai/phantom' } }, options()))
      .toMatchObject({ admitted: 2, matched: 2 });
    expect(await consumePeerWork(session(1), { filters: { key: 'path:ashlrai/phantom:docs/**' } }, options()))
      .toMatchObject({ admitted: 2, matched: 2 });
    expect(await consumePeerWork(session(1), { filters: { key: 'queue:RQ-DOCS' } }, options()))
      .toMatchObject({ admitted: 2, matched: 1 });
    expect(await consumePeerWork(session(1), { filters: { key: 'repo:other/repo' } }, options()))
      .toMatchObject({ admitted: 2, matched: 0, results: [] });
    // A malformed filter refuses the whole call before the lock, journal or queue write.
    expect(await consumePeerWork(session(1), { apply: true, filters: { priority: 'P9' } }, options()))
      .toMatchObject({ status: 'refused', reason: 'invalid-filter' });
    expect(await consumePeerWork(session(1), { apply: true, filters: { key: 'not-a-key' } }, options()))
      .toMatchObject({ status: 'refused', reason: 'invalid-filter' });
    expect(existsSync(store.path)).toBe(false);
    expect(existsSync(join(root, 'agentnet/work-dispatch.json'))).toBe(false);
  });
  it('narrows the work.post candidate set by repo scope like every other bus read', async () => {
    admit();
    admit({ ...work(), jobId: 'RQ-TEST', title: 'Add coverage', repo: 'other/repo',
      claimKeys: ['queue:RQ-TEST', 'path:other/repo:docs/AGENT-BUS.md'],
      dispatch: { tier: 'fast' as const, scope: 'Add coverage.', acceptance: 'Tests pass.' } });
    // Unfiltered still sees both proposals; --repo keeps only the proposals
    // whose body provably scopes to it — the work.post's own slug or a
    // repo-scoped declared claim key — under the same busBodyRepoMatch
    // verdict `peers read --repo` and every other bus read's --repo apply.
    expect(await consumePeerWork(session(1), {}, options())).toMatchObject({ dryRun: true, admitted: 2, matched: 2 });
    expect(await consumePeerWork(session(1), { filters: { repo: 'ashlrai/phantom' } }, options()))
      .toMatchObject({ dryRun: true, admitted: 2, matched: 1 });
    expect(await consumePeerWork(session(1), { filters: { repo: 'ASHLRai/Phantom' } }, options()))
      .toMatchObject({ dryRun: true, admitted: 2, matched: 1 });
    expect(await consumePeerWork(session(1), { filters: { repo: 'other/repo' } }, options()))
      .toMatchObject({ dryRun: true, admitted: 2, matched: 1 });
    expect(await consumePeerWork(session(1), { filters: { repo: 'missing/repo' } }, options()))
      .toMatchObject({ dryRun: true, admitted: 2, matched: 0, results: [] });
    // --repo composes with the job filter and never widens the candidate set.
    expect(await consumePeerWork(session(1), { filters: { repo: 'ashlrai/phantom', job: 'RQ-DOCS' } }, options()))
      .toMatchObject({ admitted: 2, matched: 1 });
    expect(await consumePeerWork(session(1), { filters: { repo: 'other/repo', job: 'RQ-DOCS' } }, options()))
      .toMatchObject({ admitted: 2, matched: 0, results: [] });
    // A malformed repo slug refuses the whole call before the lock, journal
    // or queue write — the same invalid-filter verdict every filter gives.
    expect(await consumePeerWork(session(1), { apply: true, filters: { repo: 'not-a-repo' } }, options()))
      .toMatchObject({ status: 'refused', reason: 'invalid-filter' });
    expect(existsSync(store.path)).toBe(false);
    expect(existsSync(join(root, 'agentnet/work-dispatch.json'))).toBe(false);
    // The CLI wires the same flag through the shared subset: a matching repo
    // narrows the page, a foreign one empties it, and a bad slug refuses.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdAgentnet(['peers', 'dispatch', '--repo', 'ashlrai/phantom', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 1 });
    expect(await cmdAgentnet(['peers', 'dispatch', '--repo', 'missing/repo', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 0 });
    expect(await cmdAgentnet(['peers', 'dispatch', '--repo', 'not-a-repo', '--json'], options(), session(1))).toBe(1);
  });
  it('applies the filters to selective consume: the match admits, the rest stay pending', async () => {
    admit();
    admit({ ...work(), jobId: 'RQ-TEST', title: 'Add coverage',
      claimKeys: ['queue:RQ-TEST', 'path:ashlrai/phantom:docs/AGENT-BUS.md'],
      dispatch: { tier: 'fast' as const, scope: 'Add coverage.', acceptance: 'Tests pass.' } });
    expect(await consumePeerWork(session(1), { apply: true, filters: { job: 'RQ-DOCS' } }, options()))
      .toMatchObject({ matched: 1, results: [{ status: 'admitted' }] });
    // Only the matched proposal became a queue job — the filtered-out one was never a candidate.
    const jobs = (await store.read()).jobs;
    expect(jobs).toHaveLength(1);
    // The queue job wraps the peer's scope in the untrusted-work envelope; the RQ-DOCS
    // text is present and the filtered-out RQ-TEST proposal's is not.
    expect(jobs[0]!.scope).toContain('Fix spelling in the bus guide.');
    expect(jobs[0]!.scope).not.toContain('Add coverage');
    // The unmatched proposal is still pending on the bus: an unfiltered apply admits it next,
    // and the already-journaled match reports duplicate rather than claiming twice.
    expect((await consumePeerWork(session(1), { apply: true }, options())).results.map(r => r.status))
      .toEqual(['duplicate', 'admitted']);
    expect((await store.read()).jobs).toHaveLength(2);
  });
  it('wires the dispatch read-filter subset through the CLI and refuses the rest', async () => {
    admit();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdAgentnet(['peers', 'dispatch', '--job', 'RQ-DOCS', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 1 });
    // --key rides the same subset: the work.post's declared claimKeys overlap
    // the query under the shared verdict, and a value parseClaimKey rejects
    // refuses the call rather than narrowing after mutations.
    expect(await cmdAgentnet(['peers', 'dispatch', '--key', 'queue:RQ-DOCS', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 1 });
    expect(await cmdAgentnet(['peers', 'dispatch', '--key', 'repo:ashlrai/phantom', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 1 });
    expect(await cmdAgentnet(['peers', 'dispatch', '--key', 'repo:other/repo', '--json'], options(), session(1))).toBe(0);
    expect(JSON.parse(log.mock.calls.at(-1)![0] as string)).toMatchObject({ dryRun: true, matched: 0 });
    expect(await cmdAgentnet(['peers', 'dispatch', '--key', 'not-a-key', '--json'], options(), session(1))).toBe(1);
    // kind/peer-kind/result/thread are dimensions a work.post never carries — refused, not silently empty.
    for (const flag of [['--kind', 'work.post'], ['--peer-kind', 'task'], ['--result', 'admitted'], ['--thread', 't1']]) {
      expect(await cmdAgentnet(['peers', 'dispatch', ...flag, '--json'], options(), session(1))).toBe(2);
    }
  });
  it('reports the skipped damaged-row coverage the tolerant bus scan proved', async () => {
    admit();
    // A second retained row that is never admitted — the row corrupted below.
    expect(appendBusInbox({ id: `peer-${randomUUID()}`, from: 'agent0', to: 'agent1',
      priority: 'P2' as const, ttl: 86_400_000, body: { kind: 'note', text: 'unadmitted filler' } },
      { root, now: () => now }).status).toBe('posted');
    // Clean store: the verified zero rides the same ok page.
    expect(await consumePeerWork(session(1), {}, options()))
      .toMatchObject({ status: 'ok', skipped: 0, admitted: 1, matched: 1 });
    const file = join(root, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows[1].envelope = {};
    writeFileSync(file, JSON.stringify(snapshot));
    // The damaged row is skipped and counted, never fatal: the surviving
    // work.post still proposes and `skipped` reports the verified coverage.
    expect(await consumePeerWork(session(1), {}, options()))
      .toMatchObject({ status: 'ok', dryRun: true, skipped: 1, admitted: 1, matched: 1,
        results: [{ status: 'proposed' }] });
  });
});
