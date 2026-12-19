import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeSlackDotEvidenceReply, type SlackDotEvidenceReplyDeps } from '../src/core/comms/slack-dot-evidence-reply.js';
import type { DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const NOW = new Date('2026-12-18T05:06:00.000Z');
// Replies complete at NOW too: the packet ages runtime evidence against the completion clock.

const packetDeps = (owner: string | null): DotEvidenceDeps => ({
  now: () => NOW,
  readRuntime: () => ({ host: 'fake-host', platform: 'fakeos', asOf: NOW.toISOString(), installedVersion: '1.2.3', sourceVersion: '1.2.3',
    versionDrift: false, tailnetName: 'fake-node', reasons: [], fleetState: { path: '/fake/state.json', mtime: NOW.toISOString(), ageSeconds: 5, stale: false } }),
  readTailnet: () => ({ asOf: NOW.toISOString(), self: 'fake-node', reasons: [], peers: [] }),
  readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0, messages: [], proposals: [], claims: [] }),
  readSlack: () => ({ asOf: NOW.toISOString(), rows: [], counts: { total: 1, answered: 0, uncertain: 0, busFailed: 0, unanswered: 1 },
    sources: { journal: 'ok', sends: 'ok' } }),
  transport: { phantomToDot: 'unverified', teammateTransport: 'available-in-source', hostQualification: 'not-observed' },
  bridgeOwner: () => owner,
});

function controlledTimeout() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    scheduleTimeout: ((fn: TimerHandler) => {
      const id = nextId++;
      pending.set(id, () => { if (typeof fn === 'function') fn(); });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as SlackDotEvidenceReplyDeps['scheduleTimeout'],
    cancelTimeout: ((id: ReturnType<typeof setTimeout>) => { pending.delete(id as unknown as number); }) as SlackDotEvidenceReplyDeps['cancelTimeout'],
    fireAll: () => { for (const fn of [...pending.values()]) fn(); pending.clear(); },
    pendingCount: () => pending.size,
  };
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('slack dot evidence owner deadline', () => {
  it('times out a stalled owner lookup and preserves the standard missing-owner blocker', async () => {
    const timers = controlledTimeout();
    const pending = composeSlackDotEvidenceReply(NOW, {
      completionNow: () => NOW,
      resolveOwner: () => new Promise<string | null>(() => {}),
      packetDeps,
      ownerLookupTimeoutMs: 1,
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });
    await Promise.resolve();
    expect(timers.pendingCount()).toBe(1);
    timers.fireAll();
    const text = await pending;
    expect(text).toContain('Runtime: fake-host installed 1.2.3 source 1.2.3 fleet-state 5s');
    expect(text).toContain('Bridge owner: unknown');
    expect(text).toContain('Missing: bridge-owner-unknown');
    expect(timers.pendingCount()).toBe(0);
  });

  it('retains a successful owner lookup and clears its timer', async () => {
    const timers = controlledTimeout();
    const text = await composeSlackDotEvidenceReply(NOW, {
      completionNow: () => NOW,
      resolveOwner: async () => 'agent-fake-1', packetDeps, ownerLookupTimeoutMs: 1,
      scheduleTimeout: timers.scheduleTimeout, cancelTimeout: timers.cancelTimeout,
    });
    expect(text).toContain('Bridge owner: agent-fake-1');
    expect(text).toContain('Missing: none');
    expect(timers.pendingCount()).toBe(0);
  });

  it('treats rejection and late rejection as unknown without leaking sentinel text or unhandled rejections', async () => {
    const rejected = await composeSlackDotEvidenceReply(NOW, {
      completionNow: () => NOW,
      resolveOwner: async () => { throw new Error('OWNER_SENTINEL'); }, packetDeps,
    });
    expect(rejected).toContain('Bridge owner: unknown');
    expect(rejected).not.toContain('OWNER_SENTINEL');

    const timers = controlledTimeout();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    let rejectOwner: ((reason?: unknown) => void) | undefined;
    const pending = composeSlackDotEvidenceReply(NOW, {
      completionNow: () => NOW,
      resolveOwner: () => new Promise<string | null>((_resolve, reject) => { rejectOwner = reject; }),
      packetDeps, ownerLookupTimeoutMs: 1, scheduleTimeout: timers.scheduleTimeout, cancelTimeout: timers.cancelTimeout,
    });
    await Promise.resolve();
    timers.fireAll();
    const late = await pending;
    rejectOwner?.(new Error('LATE_OWNER_SENTINEL'));
    await Promise.resolve();
    process.off('unhandledRejection', onUnhandled);
    expect(late).toContain('Bridge owner: unknown');
    expect(late).not.toContain('LATE_OWNER_SENTINEL');
    expect(unhandled).toEqual([]);
  });

  it('wires the real Slack reply path through the bounded helper', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.resetModules();
    const compose = vi.fn(async () => 'fake evidence reply');
    const createAdapter = vi.fn((opts: { statusReply: { evidence?: (runsDir: string, now: Date) => Promise<string> } }) => {
      (globalThis as { __statusReply?: typeof opts.statusReply }).__statusReply = opts.statusReply;
      return {};
    });
    vi.doMock('../src/core/comms/slack-dot-evidence-reply.js', () => ({ composeSlackDotEvidenceReply: compose }));
    vi.doMock('../src/cli/channels-slack-claim-tick.js', () => ({
      createClaimNoticeTick: () => ({ maybeRun: vi.fn().mockResolvedValue({ ran: false, reason: 'interval' }) }),
    }));
    vi.doMock('../src/core/agents/slack-network.js', () => ({
      loadAgentNetworkConfig: () => ({ state: 'ok', slack: { bridgeId: 'fake-bridge', teamId: 'T000FAKE', ownUserId: 'U000FAKE', ownBotId: 'B000FAKE', map: [] }, teamIdentities: [] }),
      loadCommsConfirmation: () => false,
    }));
    vi.doMock('../src/core/agents/slack-credentials.js', () => ({ injectedSlackCredentialResolver: () => () => undefined }));
    vi.doMock('../src/core/agents/slack-transport.js', () => ({
      createSlackApi: () => vi.fn(), verifySlackIdentity: vi.fn(), deliverSlackEnvelope: vi.fn(),
      openSlackSocket: () => ({ addEventListener: vi.fn(), close: vi.fn(), readyState: 1, send: vi.fn() }),
    }));
    vi.doMock('../src/core/agents/slack-leader.js', () => ({ createSlackLeaderAdapter: createAdapter, flushSlackLeaderReplies: vi.fn().mockResolvedValue({ state: 'completed', sent: 0 }), readSlackDeliveryPolicy: vi.fn() }));
    vi.doMock('../src/core/fleet/bus-inbox.js', async importOriginal => ({
      ...await importOriginal<typeof import('../src/core/fleet/bus-inbox.js')>(),
      listBusInboxAfter: () => ({ status: 'ok', messages: [] }),
    }));
    const { cmdChannelsSlack } = await import('../src/cli/channels-slack.js');
    const running = cmdChannelsSlack(['run', '--seconds', '1', '--json']);
    await Promise.resolve();
    const statusReply = (globalThis as { __statusReply?: { evidence?: (runsDir: string, now: Date) => Promise<string> } }).__statusReply;
    expect(await statusReply?.evidence?.('/fake', NOW)).toBe('fake evidence reply');
    expect(compose).toHaveBeenCalledWith(NOW, expect.objectContaining({ packetDeps: expect.any(Function) }));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await running).toBe(0);
  });
});
