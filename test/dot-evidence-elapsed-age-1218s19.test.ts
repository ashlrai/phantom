import { describe, expect, it } from 'vitest';
import { buildDotEvidencePacket, type DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';
import { formatDotEvidenceReply } from '../src/core/comms/dot-evidence-reply.js';
import { STALE_AFTER_SECONDS } from '../src/core/fleet/runtime-identity.js';

const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const at = (ms: number): string => new Date(ms).toISOString();

function packet(asOf: string, ageSeconds: number, stale = false) {
  const deps: DotEvidenceDeps = {
    now: () => new Date(NOW),
    readRuntime: () => ({ host: 'fake-host', platform: 'fake', asOf, installedVersion: '1', sourceVersion: '1',
      versionDrift: false, tailnetName: 'fake-node', reasons: [],
      fleetState: { path: 'fake', mtime: 'unknown', ageSeconds, stale } }),
    readTailnet: () => ({ asOf: at(NOW), self: 'fake-node', reasons: [], peers: [] }),
    readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0, messages: [], proposals: [], claims: [] }),
    readSlack: () => ({ asOf: at(NOW), rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'ok', sends: 'ok' } }),
    transport: { phantomToDot: 'unverified', teammateTransport: 'unverified', hostQualification: 'unverified' },
    bridgeOwner: () => 'fake-owner',
  };
  return buildDotEvidencePacket(deps);
}

describe('elapsed fleet-state age in Dot evidence', () => {
  it('accepts recent complete evidence and preserves producer fields', () => {
    const result = packet(at(NOW - 5_000), 30);
    expect(result.missing).toEqual([]);
    expect(result.runtime).toEqual(expect.objectContaining({ fleetState: { ageSeconds: 30, stale: false } }));
  });

  it.each([
    ['day-old observation', 86_400_000, 30],
    ['elapsed time crosses the threshold', 11_000, STALE_AFTER_SECONDS - 10],
    ['one millisecond over the threshold', 10_001, STALE_AFTER_SECONDS - 10],
  ])('blocks %s', (_label, elapsed, age) => {
    const result = packet(at(NOW - elapsed), age);
    expect(result.missing).toEqual(['fleet-state-stale']);
    expect(result.runtime).toEqual(expect.objectContaining({ fleetState: { ageSeconds: age, stale: false } }));
    expect(formatDotEvidenceReply(result)).toContain('Missing: fleet-state-stale');
  });

  it('accepts the exact threshold', () => {
    expect(packet(at(NOW - 10_000), STALE_AFTER_SECONDS - 10).missing).toEqual([]);
  });

  it.each(['unknown', 'invalid', at(NOW + 1)])('fails closed for asOf %s', asOf => {
    expect(packet(asOf, 30).missing).toEqual(['runtime-freshness-unqualified']);
  });

  it('preserves the explicit stale reason without duplication', () => {
    expect(packet(at(NOW - 86_400_000), 30, true).missing).toEqual(['fleet-state-stale']);
  });
});
