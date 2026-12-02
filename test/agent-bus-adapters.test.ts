import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { runAgentsCli } from '../src/cli/agents-bus-contract.js';
import { createBusChannelAdapter, deliverLocalEnvelope, probeBusChannel, readChannel } from '../src/core/agents/adapters/bus.js';
import { probeHandoffChannel } from '../src/core/agents/adapters/handoff.js';
import { listChannelRegistry, probeRegisteredChannel, resetChannelRegistryForTests } from '../src/core/agents/channel-registry.js';
import {
  acquireCoordination, claimBoard, COORDINATION_STATUS_MAX_ROWS, listCoordination, setWorkStatus,
} from '../src/core/agents/claim-store.js';
import { sendProviderBridge } from '../src/core/agents/bridges/dispatch.js';
import { codexQueueArgs } from '../src/core/agents/bridges/codex.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { mutateBusWorkClaim } from '../src/core/fleet/bus-work-claims.js';
import { killSwitchPath } from '../src/core/sandbox/policy.js';
import { setPause } from '../src/core/comms/pause.js';
import { acquireClaim, releaseClaim } from '../src/core/teams/state.js';
import type { TeamIdentity } from '../src/core/agents/channel-policy.js';

const roots: string[] = [];
const temp = () => {
  const root = mkdtempSync(join(tmpdir(), 'agent-bus-adapters-'));
  roots.push(root);
  return root;
};
const team: TeamIdentity[] = [{ channel: 'bus', id: 'agent-codex' }];
const allowed = { teamIdentities: team, confirmedByMason: true, external: false as const };
afterEach(() => {
  resetChannelRegistryForTests();
  setPause(false);
  rmSync(killSwitchPath(), { force: true });
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]!;
}

describe('channel adapter registry', () => {
  it('reports bus and handoff as registered and probes them into a temp store', async () => {
    const root = temp();
    const listed = listChannelRegistry();
    expect(listed.map(row => row.id)).toEqual(['bus', 'slack', 'imessage', 'email', 'telegram', 'handoff']);
    expect(listed.filter(row => row.adapterRegistered).map(row => row.id)).toEqual(['bus', 'handoff']);
    expect(listed.find(row => row.id === 'email')).toMatchObject({ adapterRegistered: false, healthy: 'unknown' });
    // A scoped root reports that store's health: missing is usable, unreadable is down.
    expect(listChannelRegistry({ root }).find(row => row.id === 'bus')?.healthy).toBe(true);
    const corrupt = temp();
    mkdirSync(join(corrupt, 'bus-inbox'), { recursive: true });
    writeFileSync(join(corrupt, 'bus-inbox', 'messages.json'), 'not json');
    expect(listChannelRegistry({ root: corrupt }).find(row => row.id === 'bus')?.healthy).toBe(false);
    const bus = await probeRegisteredChannel('bus', { root });
    const handoff = await probeHandoffChannel({ root });
    expect(bus).toMatchObject({ dryRun: false, status: 'sent' });
    expect(handoff.status).toBe('sent');
    const seen: string[] = [];
    for await (const message of readChannel('bus', { root })) seen.push(message.channel ?? 'bus');
    expect(seen).toContain('bus');
    const out: string[] = [];
    const code = await runAgentsCli(['bus', 'channels', 'test', 'bus', '--root', root, '--json'], line => out.push(line));
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ id: 'bus', dryRun: false, status: 'sent' });
  });

  it('exits nonzero only when a registered channel probe ran and was refused', async () => {
    const root = temp();
    // An unregistered channel has no probe path: the refused verdict is the
    // documented answer, so the command exits 0 like `channels list`.
    const unregistered: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'test', 'slack', '--root', root, '--json'], line => unregistered.push(line))).toBe(0);
    expect(JSON.parse(unregistered.join('\n'))).toMatchObject({ id: 'slack', dryRun: true, status: 'refused' });

    // A probe that runs and is refused — the kill switch here, the comms
    // pause for handoff — exits 1 so a script gating on $? never reads a
    // dead probe as healthy; the JSON still carries the honest verdict.
    mkdirSync(join(killSwitchPath(), '..'), { recursive: true });
    writeFileSync(killSwitchPath(), 'on\n', { mode: 0o600 });
    const refused: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'test', 'bus', '--root', root, '--json'], line => refused.push(line))).toBe(1);
    expect(JSON.parse(refused.join('\n'))).toMatchObject({ id: 'bus', dryRun: false, status: 'refused' });
    rmSync(killSwitchPath(), { force: true });
    setPause(true);
    const paused: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'test', 'handoff', '--root', root, '--json'], line => paused.push(line))).toBe(1);
    expect(JSON.parse(paused.join('\n'))).toMatchObject({ id: 'handoff', dryRun: false, status: 'refused' });
    setPause(false);

    // A healthy probe still exits 0.
    const sent: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'test', 'bus', '--root', root, '--json'], line => sent.push(line))).toBe(0);
    expect(JSON.parse(sent.join('\n'))).toMatchObject({ id: 'bus', dryRun: false, status: 'sent' });
  });

  it('lists each adapter with its health verdict and honors --root on the read', async () => {
    const root = temp();
    const corrupt = temp();
    mkdirSync(join(corrupt, 'bus-inbox'), { recursive: true });
    writeFileSync(join(corrupt, 'bus-inbox', 'messages.json'), 'not json');

    // Text output names the same tri-state verdict the JSON row carries:
    // ok, down or unknown — an unregistered adapter is never guessed healthy.
    const text: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'list', '--root', root], line => text.push(line))).toBe(0);
    const lines = text.join('\n').split('\n');
    expect(lines).toHaveLength(6);
    expect(lines[0]).toBe('bus: adapter registered, health ok');
    expect(lines[1]).toBe('slack: no adapter registered, health unknown');
    expect(lines[5]).toBe('handoff: adapter registered, health ok');

    // --root selects the store the health verdict reads: a corrupt inbox
    // reports down for the two local adapters while the rest stay unknown.
    const down: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'list', '--root', corrupt, '--json'], line => down.push(line))).toBe(0);
    const listed = JSON.parse(down.join('\n')) as { channels: Array<{ id: string; healthy: unknown }> };
    expect(listed.channels.find(row => row.id === 'bus')?.healthy).toBe(false);
    expect(listed.channels.find(row => row.id === 'handoff')?.healthy).toBe(false);
    expect(listed.channels.find(row => row.id === 'slack')?.healthy).toBe('unknown');

    const downText: string[] = [];
    expect(await runAgentsCli(['bus', 'channels', 'list', '--root', corrupt], line => downText.push(line))).toBe(0);
    expect(downText.join('\n')).toContain('bus: adapter registered, health down');
    expect(downText.join('\n')).toContain('slack: no adapter registered, health unknown');
  });

  it('measures a local bus round trip under 2 seconds at p95', async () => {
    const root = temp();
    const adapter = createBusChannelAdapter({ root });
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const envelope = {
        id: `rt-${i}`, from: 'local-probe', to: 'local-probe', priority: 'P3' as const, ttl: 60_000,
        body: { kind: 'note', text: 'round trip' }, channel: 'bus' as const, channel_ref: 'local-probe',
        sender: { agent_id: 'local-probe', vendor: 'phantom', human: false, team: true },
        external: false, origin_bridge: 'channel-probe',
      };
      const started = performance.now();
      const sent = await deliverLocalEnvelope(envelope, 'bus', { root, enforcePolicy: false });
      let found = false;
      for await (const message of adapter.ingest()) {
        if (message.id === envelope.id) found = true;
      }
      samples.push(performance.now() - started);
      expect(sent.status).toBe('sent');
      expect(found).toBe(true);
    }
    expect((await adapter.deliver({
      id: 'policy-blocked', from: 'local-probe', to: 'local-probe', priority: 'P3', ttl: 60_000,
      body: { kind: 'note', text: 'round trip' }, channel: 'bus', channel_ref: 'local-probe',
      sender: { agent_id: 'local-probe', vendor: 'phantom', human: false, team: true },
      external: false, origin_bridge: 'channel-probe',
    })).status).toBe('refused');
    const measured = p95(samples);
    console.log(`local bus round trip p95 ${measured.toFixed(2)} ms`);
    expect(measured).toBeLessThan(2_000);
  });

  it('drains every retained live envelope instead of stopping at a page cap', async () => {
    const root = temp();
    // 1300 handoff receipts fill the first pages; five bus receipts sit at the
    // tail beyond the old twelve-page bound. Channel filtering happens after
    // the page read, so a capped drain reports an empty channel while live
    // bus mail waits unread — the bound must cover the store's own row ceiling.
    const now = 1_800_000_000_000;
    const handoff = (n: number) => ({
      id: `handoff-${n}`, from: 'agent-a', to: 'agent-b', priority: 'P2' as const,
      ttl: 86_400_000, body: { kind: 'note', text: 'filler' },
      channel: 'handoff' as const, channel_ref: 'handoff-ref',
      sender: { agent_id: 'agent-a', vendor: 'phantom', human: false, team: true },
      external: false,
    });
    const bus = (n: number) => ({
      id: `bus-tail-${n}`, from: 'agent-a', to: 'agent-b', priority: 'P2' as const,
      ttl: 86_400_000, body: { kind: 'note', text: 'tail' },
    });
    const rows = [
      ...Array.from({ length: 1300 }, (_, n) => ({ cursor: n + 1, receivedAt: now, envelope: handoff(n) })),
      ...Array.from({ length: 5 }, (_, n) => ({ cursor: 1301 + n, receivedAt: now, envelope: bus(n) })),
    ];
    mkdirSync(join(root, 'bus-inbox'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'bus-inbox', 'messages.json'),
      JSON.stringify({ version: 2, highWater: rows.length, rows }), { mode: 0o600 });

    const busSeen: string[] = [];
    for await (const message of readChannel('bus', { root, now: () => now })) busSeen.push(message.id);
    expect(busSeen).toEqual([0, 1, 2, 3, 4].map(n => `bus-tail-${n}`));

    const handoffSeen: string[] = [];
    for await (const message of readChannel('handoff', { root, now: () => now })) handoffSeen.push(message.id);
    expect(handoffSeen).toHaveLength(1300);
    expect(handoffSeen[0]).toBe('handoff-0');
    expect(handoffSeen[1299]).toBe('handoff-1299');
  });

  it('refuses a probe while the kill switch or communications pause is on', async () => {
    const root = temp();
    mkdirSync(join(killSwitchPath(), '..'), { recursive: true });
    writeFileSync(killSwitchPath(), 'on\n', { mode: 0o600 });
    expect((await probeBusChannel({ root })).status).toBe('refused');
    rmSync(killSwitchPath(), { force: true });
    setPause(true);
    expect((await probeHandoffChannel({ root })).reason).toBe('Communications are paused.');
  });
});

describe('provider bridges', () => {
  it('builds the codex queue command and sends only after the gate', async () => {
    const calls: string[][] = [];
    const exec = async (_file: string, args: readonly string[]) => { calls.push([...args]); return { code: 0 }; };
    expect(codexQueueArgs('thread-1', 'hello')).toEqual(['queue', '--thread', 'thread-1', '--message', 'hello']);
    const sent = await sendProviderBridge({
      provider: 'codex', recipientId: 'agent-codex', text: 'hello', threadId: 'thread-1', ...allowed,
    }, { exec });
    expect(sent).toMatchObject({ status: 'sent' });
    expect(calls).toEqual([['queue', '--thread', 'thread-1', '--message', 'hello']]);
    calls.length = 0;
    const drafted = await sendProviderBridge({
      provider: 'codex', recipientId: 'agent-codex', text: 'hello', threadId: 'thread-1',
      teamIdentities: team, confirmedByMason: false,
    }, { exec });
    expect(drafted.status).toBe('drafted');
    expect(calls).toEqual([]);
    const refused = await sendProviderBridge({
      provider: 'codex', recipientId: 'someone-else', text: 'hello', threadId: 'thread-1', ...allowed,
    }, { exec });
    expect(refused.status).toBe('refused');
    expect(calls).toEqual([]);
  });

  it('calls the Devin REST client or the tracked task sender and stubs the others', async () => {
    const rest: string[] = [];
    const tracked: string[] = [];
    const client = { sendMessage: async (orgId: string, sessionId: string, message: string) => { rest.push(`${orgId}:${sessionId}:${message}`); } };
    const sent = await sendProviderBridge({
      provider: 'devin', recipientId: 'agent-codex', text: 'ping', orgId: 'org-acme', sessionId: 'devin-session', ...allowed,
    }, { client });
    expect(sent.status).toBe('sent');
    expect(rest).toEqual(['org-acme:devin-session:ping']);
    const task = await sendProviderBridge({
      provider: 'devin', recipientId: 'agent-codex', text: 'ping', taskId: 'task-1', ...allowed,
    }, { sendTracked: async (taskId, text) => { tracked.push(`${taskId}:${text}`); return { ok: true }; } });
    expect(task.status).toBe('sent');
    expect(tracked).toEqual(['task-1:ping']);
    expect((await sendProviderBridge({ provider: 'devin', recipientId: 'agent-codex', text: 'ping', ...allowed })).status).toBe('refused');
    expect((await sendProviderBridge({ provider: 'grok', recipientId: 'agent-codex', text: 'ping', ...allowed })).reason).toContain('grok');
    expect((await sendProviderBridge({ provider: 'claude', recipientId: 'agent-codex', text: 'ping', ...allowed })).reason).toContain('claude');
    const secret = `ghp_${'a'.repeat(36)}`;
    const exec = async () => { throw new Error('must not send'); };
    expect((await sendProviderBridge({
      provider: 'codex', recipientId: 'agent-codex', text: secret, threadId: 'thread-1', ...allowed,
    }, { exec })).status).toBe('refused');
  });

  it('does not call an executor while paused', async () => {
    setPause(true);
    let called = false;
    const result = await sendProviderBridge({
      provider: 'codex', recipientId: 'agent-codex', text: 'hello', threadId: 'thread-1', ...allowed,
    }, { exec: async () => { called = true; return { code: 0 }; } });
    expect(result.reason).toBe('Communications are paused.');
    expect(called).toBe(false);
  });
});

describe('coordination claim store', () => {
  it('is the overlap authority for message claims and team leases', () => {
    const root = temp();
    expect(appendBusInbox({ id: 'message', from: 'fake', to: 'shared', priority: 'P1', ttl: 10_000, body: 'body' }, { root }).status).toBe('posted');
    const acquired = mutateBusWorkClaim({ action: 'acquire', id: 'message', owner: 'worker', leaseMs: 1_000, root });
    expect(acquired.status).toBe('acquired');
    expect(listCoordination(root).claims.filter(row => row.live).map(row => row.key)).toEqual(['queue:message']);
    expect(acquireCoordination({
      root, origin: 'resource', key: 'queue:message', owner: 'other', leaseMs: 1_000,
      leaseUntil: Date.now() + 1_000, sourceId: 'resource-1',
    }).status).toBe('conflict');
    expect(mutateBusWorkClaim({ action: 'release', id: 'message', token: acquired.token, root }).status).toBe('released');
    expect(listCoordination(root).claims.filter(row => row.live)).toEqual([]);

    const actor = { kind: 'agent' as const, id: 'agent:codex/adapters', provider: 'codex' };
    const other = { kind: 'agent' as const, id: 'agent:grok/adapters', provider: 'grok' };
    const teamName = `adapters-${Date.now().toString(36)}`;
    const first = acquireClaim(teamName, actor, { repo: 'example/adapters', branch: 'feat/x' }, 'feature');
    const second = acquireClaim(teamName, other, { repo: 'example/adapters', branch: 'feat/y' }, 'other');
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    const blocked = acquireCoordination({
      origin: 'resource', key: 'repo:example/adapters', owner: 'other-worker', leaseMs: 60_000,
      leaseUntil: Date.now() + 60_000, sourceId: 'repo-1',
    });
    expect(blocked.status).toBe('conflict');
    if (first.ok) releaseClaim(teamName, actor, first.claimId);
    if (second.ok) releaseClaim(teamName, other, second.claimId);
    const status = setWorkStatus({
      root, jobId: 'job-1', owner: 'worker', provider: 'devin', repo: 'example/adapters',
      claimKeys: ['repo:example/adapters'], status: 'running',
    });
    expect(status.status).toBe('acquired');
    const board = claimBoard({
      root, queued: new Map([['src/a.ts', ['RQ-PHX-ABC']]]), repo: 'example/adapters',
    });
    expect(board.statuses.map(row => row.jobId)).toEqual(['job-1']);
    expect(board.observations.map(row => row.key)).toEqual(['path:example/adapters:src/a.ts']);
    expect(board.claims.map(row => row.origin)).not.toContain('queue');
  });

  it('bounds the statuses registry so a chatty job history cannot wedge claim writes', () => {
    const root = temp();
    // Seed the accumulated state a busy fleet reaches: more status rows than
    // the registry's own share of the table, each stamped so the eviction
    // order is deterministic (seed-i was last written at i).
    const directory = join(root, 'coordination');
    mkdirSync(directory, { mode: 0o700 });
    const seeded = Array.from({ length: COORDINATION_STATUS_MAX_ROWS + 88 }, (_, i) => ({
      jobId: `seed-${i}`, owner: 'worker', provider: 'devin', repo: 'example/adapters',
      claimKeys: [], status: 'running', updatedAt: i,
    }));
    writeFileSync(join(directory, 'claims.json'), JSON.stringify({ version: 1, claims: [], statuses: seeded }));
    // The next status write persists through boundStatuses: the registry
    // trims to its own cap instead of pushing the shared table over budget.
    expect(setWorkStatus({
      root, jobId: 'probe-1', owner: 'worker', provider: 'devin', repo: 'example/adapters',
      claimKeys: ['repo:example/adapters'], status: 'running',
    }).status).toBe('acquired');
    const listed = listCoordination(root);
    expect(listed.statuses).toHaveLength(COORDINATION_STATUS_MAX_ROWS);
    const ids = listed.statuses.map(row => row.jobId);
    expect(ids).toContain('probe-1');
    expect(ids).toContain(`seed-${COORDINATION_STATUS_MAX_ROWS + 87}`);
    expect(ids).not.toContain('seed-0');
    // The registry yields, never the leases: claim writes still succeed where
    // the shared row budget used to answer 'full' forever.
    expect(acquireCoordination({
      root, origin: 'resource', key: 'repo:example/adapters', owner: 'other-worker',
      leaseMs: 60_000, leaseUntil: Date.now() + 60_000, sourceId: 'lease-1',
    }).status).toBe('acquired');
    // A status move on a surviving job still upserts in place.
    const survivor = `seed-${COORDINATION_STATUS_MAX_ROWS + 87}`;
    expect(setWorkStatus({
      root, jobId: survivor, owner: 'worker', provider: 'devin', repo: 'example/adapters',
      claimKeys: ['repo:example/adapters'], status: 'done',
    }).status).toBe('acquired');
    expect(listCoordination(root).statuses.find(row => row.jobId === survivor)).toMatchObject({ status: 'done' });
    expect(listCoordination(root).statuses).toHaveLength(COORDINATION_STATUS_MAX_ROWS);
  });

  it('lets statuses yield the byte budget to live claims', () => {
    const root = temp();
    // Fat but schema-valid rows: max-size labels plus sixteen near-maximum
    // path globs put each status over 5 KB, so ~120 rows overflow the
    // store's 512 KB byte budget long before the row caps engage.
    const claimKeys = Array.from({ length: 16 },
      (_, i) => `path:example/adapters:${String(i).padStart(3, '0')}/${'g'.repeat(240)}`);
    const fat = {
      owner: 'w'.repeat(256), provider: 'p'.repeat(256), repo: `${'a'.repeat(190)}/${'b'.repeat(190)}`,
      claimKeys, status: 'running' as const,
    };
    for (let i = 0; i < 120; i += 1) {
      expect(setWorkStatus({ ...fat, root, jobId: `fat-${String(i).padStart(3, '0')}` }).status).toBe('acquired');
    }
    const listed = listCoordination(root);
    // Byte pressure evicted the oldest rows well under both row caps — the
    // file stayed inside its budget instead of refusing every write 'full'.
    expect(listed.statuses.length).toBeLessThan(120);
    expect(listed.statuses.length).toBeGreaterThan(0);
    expect(listed.statuses.map(row => row.jobId)).toContain('fat-119');
    expect(listed.statuses.map(row => row.jobId)).not.toContain('fat-000');
    expect(statSync(join(root, 'coordination', 'claims.json')).size).toBeLessThanOrEqual(512 * 1024);
    expect(acquireCoordination({
      root, origin: 'resource', key: 'repo:example/adapters', owner: 'other-worker',
      leaseMs: 60_000, leaseUntil: Date.now() + 60_000, sourceId: 'lease-1',
    }).status).toBe('acquired');
  }, 60_000);
});
