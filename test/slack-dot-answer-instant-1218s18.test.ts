import { describe, expect, it } from 'vitest';
import { composeSlackDotEvidenceReply, type SlackDotEvidenceReplyDeps } from '../src/core/comms/slack-dot-evidence-reply.js';
import type { DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const REQUEST_NOW = new Date('2026-12-18T05:06:00.000Z');
const REQUEST_MS = REQUEST_NOW.getTime();
const baseDeps = {
  now: () => REQUEST_NOW,
  readRuntime: () => ({ host: 'fake-host', platform: 'fakeos', asOf: REQUEST_NOW.toISOString(), installedVersion: '1.2.3', sourceVersion: '1.2.3',
    versionDrift: false, tailnetName: 'fake-node', reasons: [], fleetState: { path: '/fake/state.json', mtime: REQUEST_NOW.toISOString(), ageSeconds: 5, stale: false } }),
  readTailnet: () => ({ asOf: REQUEST_NOW.toISOString(), self: 'fake-node', reasons: [], peers: [] }),
  readSlack: () => ({ asOf: REQUEST_NOW.toISOString(), rows: [], counts: { total: 1, answered: 0, uncertain: 0, busFailed: 0, unanswered: 1 }, sources: { journal: 'ok', sends: 'ok' } }),
  transport: { phantomToDot: 'unverified', teammateTransport: 'available-in-source', hostQualification: 'not-observed' },
};
const packetDeps = (expiresAt: number[], owner: string | null): DotEvidenceDeps => ({
  ...baseDeps,
  readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0, messages: [], proposals: [], claims: expiresAt.map((at, i) => ({
    id: `RQ-CLAIM-${i + 1}`, repo: 'phantom', task: `fake task ${i}`, agent: 'claude', claimedAt: REQUEST_MS - 60_000, expiresAt: at,
  })) }),
  bridgeOwner: () => owner,
});
const claimLine = (id: string, until: string) => `${id} phantom claude ASSIGNED until ${until}`;
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(res => { resolve = res; }); return { promise, resolve }; };
function controlledTimeout() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    scheduleTimeout: ((fn: TimerHandler) => (pending.set(nextId, () => { if (typeof fn === 'function') fn(); }), nextId++)) as SlackDotEvidenceReplyDeps['scheduleTimeout'],
    cancelTimeout: ((id: ReturnType<typeof setTimeout>) => { pending.delete(id as unknown as number); }) as SlackDotEvidenceReplyDeps['cancelTimeout'],
    fireAll: () => { for (const fn of [...pending.values()]) fn(); pending.clear(); },
  };
}

describe('slack dot answer completion instant (1218s18)', () => {
  it('drops claims that expire during owner lookup at the post-lookup completion instant', async () => {
    const owner = deferred<string | null>();
    let completionMs = REQUEST_MS;
    const pending = composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: () => owner.promise,
      packetDeps: resolvedOwner => packetDeps([REQUEST_MS + 2_000], resolvedOwner),
      completionNow: () => new Date(completionMs),
    });
    completionMs = REQUEST_MS + 5_000;
    owner.resolve('agent-fake-1');
    const text = await pending;
    expect(text).toContain('Bridge owner: agent-fake-1');
    expect(text).toContain('Claims: 0 live');
    expect(text).not.toContain('RQ-CLAIM-1');
  });

  it('keeps a still-valid claim visible at the completion instant', async () => {
    const text = await composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: async () => 'agent-fake-1',
      packetDeps: owner => packetDeps([REQUEST_MS + 60_000], owner),
      completionNow: () => new Date(REQUEST_MS + 5_000),
    });
    expect(text).toContain('Claims: 1 live');
    expect(text).toContain(claimLine('RQ-CLAIM-1', '2026-12-18T05:07:00.000Z'));
  });

  it('keeps owner timeout bounded and never revives claims when the completion clock rolls back', async () => {
    const timers = controlledTimeout();
    const pending = composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: () => new Promise<string | null>(() => {}),
      packetDeps: owner => packetDeps([REQUEST_MS + 5_000], owner),
      ownerLookupTimeoutMs: 1,
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
      completionNow: () => new Date(REQUEST_MS - 60_000),
    });
    await Promise.resolve();
    timers.fireAll();
    const text = await pending;
    expect(text).toContain('Bridge owner: unknown');
    expect(text).toContain('Missing: bridge-owner-unknown');
    expect(text).toContain('Claims: 1 live');
    expect(text).toContain(claimLine('RQ-CLAIM-1', '2026-12-18T05:06:05.000Z'));
  });

  it('handles an invalid completion clock conservatively without extending stale evidence', async () => {
    const text = await composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: async () => 'agent-fake-1',
      packetDeps: owner => packetDeps([REQUEST_MS - 1], owner),
      completionNow: () => new Date(Number.NaN),
    });
    expect(text).toContain('Claims: 0 live');
    expect(text).not.toContain('RQ-CLAIM-1');
    expect(text).toContain('Bridge owner: agent-fake-1');
  });
});
