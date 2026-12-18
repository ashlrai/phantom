import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetDotEvidence, type FleetDotEvidenceCliDeps } from '../src/cli/fleet-dot-evidence.js';
import type { DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const NOW = new Date('2026-12-18T03:30:00.000Z');

function deps(over: Partial<DotEvidenceDeps> = {}): DotEvidenceDeps {
  return {
    now: () => NOW,
    readRuntime: () => ({
      host: 'fake-host',
      platform: 'fakeos',
      asOf: NOW.toISOString(),
      installedVersion: '1.2.3',
      sourceVersion: '1.2.3',
      versionDrift: false,
      tailnetName: 'fake-node',
      reasons: [],
      fleetState: { path: '/fake/state.json', mtime: NOW.toISOString(), ageSeconds: 5, stale: false },
    }),
    readTailnet: () => ({
      asOf: NOW.toISOString(),
      self: 'fake-node',
      reasons: [],
      peers: [{ name: 'peer-a', os: 'linux', online: true, lastSeen: 'x', ageSeconds: 2 }],
    }),
    readBoard: () => ({
      schema: 'fleet.coordination.v1',
      state: 'known',
      expiredClaims: 0,
      messages: [],
      proposals: [],
      claims: [{
        id: 'claim-1',
        repo: 'ashlrai/phantom',
        task: 'dot-handoff evidence',
        agent: 'agent-a',
        claimedAt: NOW.getTime() - 1_000,
        expiresAt: NOW.getTime() + 60_000,
        leaseHash: 'lease-FAKE-1234',
      } as never],
    }),
    readSlack: () => ({
      asOf: NOW.toISOString(),
      rows: [],
      counts: { total: 2, answered: 1, uncertain: 0, busFailed: 0, unanswered: 1 },
      sources: { journal: 'ok', sends: 'ok' },
    }),
    transport: { phantomToDot: 'unverified', teammateTransport: 'available-in-source', hostQualification: 'not-observed' },
    bridgeOwner: () => 'owner-fake',
    ...over,
  };
}

function createControlledTimeout() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    scheduleTimeout: ((fn: TimerHandler) => {
      const id = nextId++;
      pending.set(id, () => {
        if (typeof fn === 'function') fn();
      });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as FleetDotEvidenceCliDeps['scheduleTimeout'],
    cancelTimeout: ((id: ReturnType<typeof setTimeout>) => {
      pending.delete(id as unknown as number);
    }) as FleetDotEvidenceCliDeps['cancelTimeout'],
    fireAll() {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback();
    },
    pendingCount() {
      return pending.size;
    },
  };
}

async function run(args: string[], cliDeps: FleetDotEvidenceCliDeps = {}, packetDeps?: DotEvidenceDeps) {
  const logs: string[] = [];
  const errors: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { logs.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a.join(' ')); });
  const code = await cmdFleetDotEvidence(args, packetDeps, cliDeps);
  const text = logs.join('\n');
  return { code, text, errors, json: args.includes('--json') && text !== '' ? JSON.parse(text) : null };
}

afterEach(() => vi.restoreAllMocks());

describe('fleet dot-evidence CLI owner deadline', () => {
  it('help and invalid args return before starting owner lookup', async () => {
    const resolveOwner = vi.fn(async () => 'agent-fake');
    const packetDeps = vi.fn((owner: string | null) => deps({ bridgeOwner: () => owner }));
    expect((await run(['--help'], { resolveOwner, packetDeps })).code).toBe(0);
    expect((await run(['--bogus'], { resolveOwner, packetDeps })).code).toBe(2);
    expect(resolveOwner).not.toHaveBeenCalled();
    expect(packetDeps).not.toHaveBeenCalled();
  });

  it('times out a stalled owner read, keeps runtime evidence readable, and exits 1', async () => {
    const timers = createControlledTimeout();
    const resolveOwner = vi.fn(() => new Promise<string | null>(() => {}));
    const packetDeps = vi.fn((owner: string | null) => deps({ bridgeOwner: () => owner }));
    const pending = run(['--json'], {
      resolveOwner,
      packetDeps,
      ownerLookupTimeoutMs: 1,
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(timers.pendingCount()).toBe(1);
    timers.fireAll();

    const result = await pending;
    expect(packetDeps).toHaveBeenCalledWith(null);
    expect(result.code).toBe(1);
    expect(result.json.bridge.owner).toBe('unknown');
    expect(result.json.missing).toContain('bridge-owner-unknown');
    expect(result.json.runtime.host).toBe('fake-host');
    expect(result.json.claims.claims).toEqual([expect.objectContaining({ id: 'claim-1', state: 'ASSIGNED' })]);
    expect(result.json.slack.counts).toEqual({ total: 2, answered: 1, uncertain: 0, busFailed: 0, unanswered: 1 });
    expect(timers.pendingCount()).toBe(0);
  });

  it('treats rejecting owner reads as unknown without echoing the thrown sentinel', async () => {
    const packetDeps = vi.fn((owner: string | null) => deps({ bridgeOwner: () => owner }));
    const result = await run(['--json'], {
      resolveOwner: async () => { throw new Error('OWNER_SENTINEL_SHOULD_NOT_LEAK'); },
      packetDeps,
    });

    expect(packetDeps).toHaveBeenCalledWith(null);
    expect(result.code).toBe(1);
    expect(result.text).not.toContain('OWNER_SENTINEL_SHOULD_NOT_LEAK');
    expect(result.json.bridge.owner).toBe('unknown');
    expect(result.json.missing).toContain('bridge-owner-unknown');
    expect(result.json.runtime.host).toBe('fake-host');
  });

  it('keeps successful owner resolution unchanged', async () => {
    const result = await run(['--json'], {
      resolveOwner: async () => 'agent-fake-1',
      packetDeps: owner => deps({ bridgeOwner: () => owner }),
    });

    expect(result.code).toBe(0);
    expect(result.json.bridge.owner).toBe('agent-fake-1');
    expect(result.json.missing).toEqual([]);
  });

  it('consumes a late owner rejection after the timeout without an unhandled rejection', async () => {
    const timers = createControlledTimeout();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    let rejectOwner: ((reason?: unknown) => void) | null = null;
    const packetDeps = vi.fn((owner: string | null) => deps({ bridgeOwner: () => owner }));
    const pending = run(['--json'], {
      resolveOwner: () => new Promise<string | null>((_resolve, reject) => { rejectOwner = reject; }),
      packetDeps,
      ownerLookupTimeoutMs: 1,
      scheduleTimeout: timers.scheduleTimeout,
      cancelTimeout: timers.cancelTimeout,
    });

    await Promise.resolve();
    await Promise.resolve();
    timers.fireAll();
    const result = await pending;
    expect(packetDeps).toHaveBeenCalledWith(null);
    rejectOwner?.(new Error('LATE_OWNER_SENTINEL'));
    await Promise.resolve();
    await Promise.resolve();
    process.off('unhandledRejection', onUnhandled);

    expect(result.code).toBe(1);
    expect(result.json.bridge.owner).toBe('unknown');
    expect(result.text).not.toContain('LATE_OWNER_SENTINEL');
    expect(unhandled).toEqual([]);
  });
});
