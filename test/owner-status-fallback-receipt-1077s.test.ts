import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import {
  composeOwnerStatusReply, composeOwnerRecheckReply, composeOwnerOrdersReply,
  composeOwnerReviewReply, composeOwnerOwnersReply, composeOwnerBridgeReply,
  ownerStatusReply, type OwnerStatusDeps,
} from '../src/core/agents/owner-status-reply.js';
import type { RuntimeSnapshot } from '../src/core/fleet/runtime-snapshot.js';

const now = new Date('2026-11-28T12:00:00Z');
const snapshot: RuntimeSnapshot = {
  host: 'fake-host', tailnetName: 'fake-tailnet', installedVersion: '1.0.0',
  pid: 1, uptimeSeconds: 1, platform: 'fake', arch: 'fake', stateRoot: '/fake',
  lastFleetStateRead: { mtime: now.toISOString(), ageSeconds: 0 },
  coordination: { state: 'known', activeClaims: 0, newestReturnAgeSeconds: 1 },
  asOf: now.toISOString(), reasons: [],
};
const cases = [
  ['brief', 'status', 'Phantom status: the status read failed.', composeOwnerStatusReply],
  ['recheck', 'recheck', 'Phantom recheck: the recheck read failed.', composeOwnerRecheckReply],
  ['orders', 'orders', 'Phantom orders: the orders read failed.', composeOwnerOrdersReply],
  ['review', 'review', 'Phantom review pick: the read failed.', composeOwnerReviewReply],
  ['owners', 'owners', 'Phantom owners: the ownership read failed.', composeOwnerOwnersReply],
  ['bridge', 'bridge', 'Phantom bridge: the bridge check failed.', composeOwnerBridgeReply],
] as const;

describe('owner reader failure evidence', () => {
  it.each(cases)('%s failure stays in its branch', async (key, ask, fallback, compose) => {
    const readers = {
      brief: vi.fn(async () => 'Morning leader brief\nfake'),
      recheck: vi.fn(async () => 'fake'), orders: vi.fn(async () => 'fake'),
      review: vi.fn(async () => 'fake'), owners: vi.fn(async () => 'fake'), bridge: vi.fn(async () => 'fake'),
    };
    readers[key].mockRejectedValue(new Error('fake failure'));
    const deps: OwnerStatusDeps = { ...readers, snapshot: async () => snapshot,
      board: () => ({ items: [], inbox: 'ok', truncated: false }) };
    const direct = key === 'brief'
      ? await composeOwnerStatusReply('/fake', now, deps)
      : await (compose as typeof composeOwnerRecheckReply)(now, deps);
    expect(direct).toBe(fallback);
    Object.values(readers).forEach(reader => reader.mockClear());
    const answer = await ownerStatusReply(deps).compose('/fake', now, ask);
    expect(answer.split('\n')[0]).toBe(fallback);
    expect(answer.split('\n')[0]).not.toMatch(/inbox|deliver|rout|assign|execut|running/i);
    expect(readers[key]).toHaveBeenCalledOnce();
    for (const [name, reader] of Object.entries(readers)) if (name !== key) expect(reader).not.toHaveBeenCalled();
  });

  it('returns the evidence fallback from the injected callback', async () => {
    const evidence = vi.fn(async () => { throw new Error('fake'); });
    const reply = ownerStatusReply({ evidence });
    expect(await reply.evidence!('/fake', now)).toBe('Phantom evidence: the evidence read failed.');
    expect(evidence).toHaveBeenCalledOnce();
  });

  it('retains snapshot evidence within the status cap', async () => {
    const reply = ownerStatusReply({ brief: async () => `Morning leader brief\n${'x'.repeat(3000)}`,
      board: () => ({ items: [], inbox: 'ok', truncated: false }), snapshot: async () => snapshot });
    const answer = await reply.compose('/fake', now, 'status');
    expect(answer).toHaveLength(1500);
    expect(answer).toContain('Runtime: fake-host (fake-tailnet) v1.0.0');
    expect(answer).toContain('Fleet state: last write 0s ago');
  });

  it('retains the real receipt callback for persisted status ingress', () => {
    const root = mkdtempSync(join(tmpdir(), 'fake-receipt-'));
    try {
      const id = 'fake-request';
      expect(appendBusInbox({ id, from: 'fake-peer', to: 'leader', priority: 'P2', ttl: 600_000,
        channel: 'slack', channel_ref: 'fake-ref', external: false,
        sender: { agent_id: 'fake-peer', vendor: 'fake', human: true, team: true },
        body: { text: 'status' } }, { root, now: () => now.getTime() }).status).toBe('posted');
      const receipt = ownerStatusReply().receipt!(id, root, now.getTime(), 'status');
      expect(receipt).toContain(`RECEIVED · receipt ${id}`);
      expect(ownerStatusReply().receipt!(id, root, now.getTime(), 'orders')).toBe('');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
