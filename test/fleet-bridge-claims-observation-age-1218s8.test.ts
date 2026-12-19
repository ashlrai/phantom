import { describe, expect, it } from 'vitest';
import { PROCESS_SNAPSHOT_MAX_AGE_MS } from '../src/core/fleet/claim-execution-evidence.js';
import { readFleetBridgeCheck } from '../src/mcp/fleet-bridge-check.js';

const now = Date.parse('2026-12-18T12:00:00.000Z');
const stamp = (time: number) => new Date(time).toISOString();
const row = { id: 'claim', repo: 'example/repo', task: 'task', agent: 'agent',
  claimedAt: stamp(now - 10_000), expiresAt: stamp(now + 600_000), expiresInSeconds: 600 };
const runtime = async () => ({ lastFleetStateRead: { ageSeconds: 1 } });
const peers = () => ({ status: 'ok' });

async function check(asOf: unknown, claims: unknown[] = []) {
  return readFleetBridgeCheck({ now: () => now, runtime, peers,
    claims: () => ({ state: 'known', source: 'synthetic-ledger', asOf, claims }) });
}

describe('claims observation freshness', () => {
  it.each([[], [row]])('blocks stale projections with %s rows', async claims => {
    const asOf = stamp(now - PROCESS_SNAPSHOT_MAX_AGE_MS - 1);
    const result = await check(asOf, claims);
    expect(result).toMatchObject({ verdict: 'BLOCKED', missing: ['claims'],
      claims: { status: 'unavailable', state: 'unknown', live: null, newestAgeSec: null,
        asOf, reason: 'claims-observation-unreadable-or-stale' } });
  });

  it.each([undefined, 'invalid', stamp(now + 1)])('blocks invalid observation %s', async asOf => {
    const result = await check(asOf);
    expect(result).toMatchObject({ verdict: 'BLOCKED', missing: ['claims'],
      claims: { status: 'unavailable', live: null, newestAgeSec: null,
        reason: 'claims-observation-unreadable-or-stale' } });
  });

  it.each([[[], 0], [[row], 1]] as const)('accepts fresh projections, case %#', async (claims, live) => {
    const result = await check(stamp(now - PROCESS_SNAPSHOT_MAX_AGE_MS), [...claims]);
    expect(result).toMatchObject({ verdict: 'READY', missing: [], claims: { status: 'ok', live } });
  });

  it('rechecks the observation after a slow peer completes', async () => {
    let clock = now;
    const result = await readFleetBridgeCheck({ now: () => clock, runtime,
      claims: () => ({ state: 'known', asOf: stamp(now), claims: [row] }),
      peers: async () => { clock += PROCESS_SNAPSHOT_MAX_AGE_MS + 1; return { status: 'ok' }; } });
    expect(result).toMatchObject({ verdict: 'BLOCKED', missing: ['claims'],
      claims: { asOf: stamp(now), live: null, newestAgeSec: null,
        reason: 'claims-observation-unreadable-or-stale' } });
  });
});
