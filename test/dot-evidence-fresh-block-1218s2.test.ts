import { describe, expect, it } from 'vitest';
import { buildDotEvidencePacket, type DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';
import type { RuntimeIdentity } from '../src/core/fleet/runtime-identity.js';

const NOW = Date.parse('2026-12-18T00:45:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

function runtime(over: Partial<RuntimeIdentity> = {}): RuntimeIdentity {
  return {
    host: 'fake-host-1218s2',
    platform: 'linux',
    asOf: new Date(NOW - 5_000).toISOString(),
    installedVersion: '9.9.9',
    sourceVersion: '9.9.9',
    versionDrift: false,
    fleetState: {
      path: '~/.ashlr-runs/guardian/state.json',
      mtime: new Date(NOW - 30_000).toISOString(),
      ageSeconds: 30,
      stale: false,
    },
    tailnetName: 'fake-tail-1218s2',
    reasons: [],
    ...over,
  };
}

function deps(over: { readRuntime?: () => RuntimeIdentity } = {}): DotEvidenceDeps {
  return {
    now: () => new Date(NOW),
    readRuntime: over.readRuntime ?? (() => runtime()),
    readTailnet: () => ({
      asOf: NOW_ISO,
      self: 'fake-tail-1218s2',
      reasons: [],
      peers: [{ name: 'peer-a', os: 'linux', online: true, lastSeen: NOW_ISO, ageSeconds: 5 }],
    }),
    readBoard: () => ({
      schema: 'fleet.coordination.v1',
      state: 'known',
      expiredClaims: 0,
      messages: [],
      proposals: [],
      claims: [{
        id: 'claim-1218s2',
        repo: 'ashlrai/phantom',
        task: 'dot freshness blocker',
        agent: 'agent-1218s2',
        claimedAt: NOW - 60_000,
        expiresAt: NOW + 60_000,
        leaseHash: 'lease-1218s2',
      } as never],
    }),
    readSlack: () => ({
      asOf: NOW_ISO,
      rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'ok', sends: 'ok' },
    }),
    transport: { phantomToDot: 'unverified', teammateTransport: 'available-in-source', hostQualification: 'not-observed' },
    bridgeOwner: () => 'owner-1218s2',
  };
}

describe('buildDotEvidencePacket runtime freshness blockers (1218s2)', () => {
  it('blocks unknown stale evidence without laundering it into fresh', () => {
    const packet = buildDotEvidencePacket(deps({
      readRuntime: () => runtime({ fleetState: { ...runtime().fleetState, stale: 'unknown' } }),
    }));

    expect(packet.runtime).toEqual(expect.objectContaining({
      host: 'fake-host-1218s2',
      fleetState: { ageSeconds: 30, stale: 'unknown' },
    }));
    expect(packet.missing).toEqual(['runtime-freshness-unqualified']);
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['negative', -1],
  ])('blocks %s fleet-state age without treating runtime as complete', (_label, ageSeconds) => {
    const packet = buildDotEvidencePacket(deps({
      readRuntime: () => runtime({ fleetState: { ...runtime().fleetState, ageSeconds } }),
    }));

    expect(packet.runtime).toEqual(expect.objectContaining({
      host: 'fake-host-1218s2',
      fleetState: { ageSeconds: 'unknown', stale: false },
    }));
    expect(packet.missing).toEqual(['runtime-freshness-unqualified']);
  });

  it.each([
    ['unknown producer time', 'unknown'],
    ['invalid producer time', 'not-a-date /private/path'],
    ['future producer time', new Date(NOW + 60_000).toISOString()],
  ])('blocks %s with a fixed sanitized reason', (_label, asOf) => {
    const packet = buildDotEvidencePacket(deps({
      readRuntime: () => runtime({ asOf }),
    }));

    expect(packet.runtime).toEqual(expect.objectContaining({
      host: 'fake-host-1218s2',
      fleetState: { ageSeconds: 30, stale: false },
    }));
    expect(packet.missing).toEqual(['runtime-freshness-unqualified']);
    expect(packet.missing.join(' ')).not.toContain('/private/path');
    expect(packet.missing.join(' ')).not.toContain('not-a-date');
  });

  it('preserves the existing stale reason for stale runtime evidence', () => {
    const packet = buildDotEvidencePacket(deps({
      readRuntime: () => runtime({ fleetState: { ...runtime().fleetState, ageSeconds: 901, stale: true } }),
    }));

    expect(packet.runtime).toEqual(expect.objectContaining({
      host: 'fake-host-1218s2',
      fleetState: { ageSeconds: 901, stale: true },
    }));
    expect(packet.missing).toEqual(['fleet-state-stale']);
  });

  it('keeps fresh complete runtime evidence unchanged', () => {
    const packet = buildDotEvidencePacket(deps());

    expect(packet.runtime).toEqual({
      host: 'fake-host-1218s2',
      installedVersion: '9.9.9',
      sourceVersion: '9.9.9',
      versionDrift: false,
      fleetState: { ageSeconds: 30, stale: false },
    });
    expect(packet.missing).toEqual([]);
  });
});
