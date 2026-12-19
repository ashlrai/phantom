import { describe, expect, it } from 'vitest';
import { resolveDotBridgeOwner } from '../src/core/comms/dot-bridge-owner.js';
import type { SurfaceOwnerReport } from '../src/core/fleet/surface-owner.js';

const AS_OF = '2026-12-18T06:00:00.000Z';
const AS_OF_MS = Date.parse(AS_OF);

const report = (over: Partial<SurfaceOwnerReport>): SurfaceOwnerReport => ({
  schemaVersion: 1,
  authority: 'none',
  surface: 'dot-handoff',
  asOf: AS_OF,
  owner: 'agent-synthetic-1',
  ownerSource: 'advisory-claim',
  liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: 60 }],
  lastLanded: null,
  scannedPaths: [],
  reasons: [],
  ...over,
});

describe('resolveDotBridgeOwner receipt binding', () => {
  it('returns null for malformed or ambiguous receipt evidence', async () => {
    const cases: Array<[string, SurfaceOwnerReport | null]> = [
      ['empty claims despite populated owner', report({ liveClaims: [] })],
      ['wrong surface', report({ surface: 'slack-bridge' })],
      ['agent mismatch', report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-2', expiresInSeconds: 60 }] })],
      ['multiple rows', report({ liveClaims: [
        { id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: 60 },
        { id: 'claim-synthetic-2', agent: 'agent-synthetic-1', expiresInSeconds: 60 },
      ] })],
      ['bad id', report({ liveClaims: [{ id: 'claim synthetic 1', agent: 'agent-synthetic-1', expiresInSeconds: 60 }] })],
      ['blank owner', report({ owner: '' })],
      ['UNKNOWN owner', report({ owner: 'UNKNOWN' })],
      ['malformed owner', report({ owner: 'agent/synthetic/1' })],
      ['zero ttl', report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: 0 }] })],
      ['negative ttl', report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: -1 }] })],
      ['nonfinite ttl', report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: Number.POSITIVE_INFINITY }] })],
      ['malformed asOf', report({ asOf: 'not-a-time' })],
      ['future asOf', report({ asOf: new Date(AS_OF_MS + 1_000).toISOString() })],
      ['wrong schema', report({ schemaVersion: 2 as 1 })],
      ['wrong authority', report({ authority: 'owner' as 'none' })],
      ['wrong source', report({ ownerSource: 'none' })],
      ['null report', null],
    ];

    for (const [, fixture] of cases) {
      const owner = await resolveDotBridgeOwner(async () => fixture, { now: () => AS_OF_MS + 500 });
      expect(owner).toBeNull();
    }
  });

  it('rejects receipts that expire before async resolution completes and keeps still-live receipts', async () => {
    const clock = { now: AS_OF_MS + 500 };
    const expired = await resolveDotBridgeOwner(async () => {
      clock.now = AS_OF_MS + 1_500;
      return report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: 1 }] });
    }, { now: () => clock.now });
    expect(expired).toBeNull();

    clock.now = AS_OF_MS + 500;
    const live = await resolveDotBridgeOwner(async () => {
      clock.now = AS_OF_MS + 1_500;
      return report({ liveClaims: [{ id: 'claim-synthetic-1', agent: 'agent-synthetic-1', expiresInSeconds: 3 }] });
    }, { now: () => clock.now });
    expect(live).toBe('agent-synthetic-1');
  });

  it('returns null when the completion clock is invalid', async () => {
    const owner = await resolveDotBridgeOwner(async () => report({}), { now: () => Number.NaN });
    expect(owner).toBeNull();
  });
});
