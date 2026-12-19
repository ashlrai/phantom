import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetDotEvidence } from '../src/cli/fleet-dot-evidence.js';
import type { DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const now = Date.parse('2026-12-18T00:00:00Z');
const peer = 'peer\u001b[2J\u009b2J\u007f';
const claim = 'claim\rREWRITTEN\nbridge: fake\u2028missing: none\u2029';
const owner = 'owner\u009dtitle\u009c';

const deps: DotEvidenceDeps = {
  now: () => new Date(now),
  readRuntime: () => ({ host: 'ordinary-host', platform: 'fake', asOf: new Date(now).toISOString(),
    installedVersion: '1', sourceVersion: '1', versionDrift: false, tailnetName: 'node', reasons: [],
    fleetState: { path: 'fake', mtime: new Date(now).toISOString(), ageSeconds: 1, stale: false } }),
  readTailnet: () => ({ asOf: new Date(now).toISOString(), self: 'ordinary-node', reasons: [],
    peers: [{ name: peer, os: 'linux', online: true, lastSeen: 'fake', ageSeconds: 1 }] }),
  readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0, messages: [], proposals: [],
    claims: [{ id: claim, repo: 'fake/repo', task: 'ordinary task', agent: 'ordinary-agent', claimedAt: now - 1000,
      expiresAt: now + 60000, leaseHash: 'fake' } as never] }),
  readSlack: () => ({ asOf: new Date(now).toISOString(), rows: [],
    counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 }, sources: { journal: 'ok', sends: 'ok' } }),
  transport: { phantomToDot: 'fake', teammateTransport: 'fake', hostQualification: 'fake' },
  bridgeOwner: () => owner,
};

afterEach(() => vi.restoreAllMocks());

it('renders untrusted labels safely in text while preserving JSON values', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await cmdFleetDotEvidence([], deps)).toBe(0);
  const text = String(log.mock.calls[0][0]);
  expect(text.split('\n').map(line => line.split(':', 1)[0])).toEqual(['runtime', 'tailnet', 'claims', 'slack', 'bridge', 'missing']);
  // eslint-disable-next-line no-control-regex -- asserting control characters are gone.
  expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/);
  expect(text).toContain('ordinary-host');
  expect(text).toContain('ordinary task');
  expect(text).toContain('\\u001b[2J\\u009b2J\\u007f');
  expect(text).toContain('\\rREWRITTEN\\nbridge: fake\\u2028missing: none\\u2029');
  expect(text).toContain('owner\\u009dtitle\\u009c');
  log.mockClear();
  expect(await cmdFleetDotEvidence(['--json'], deps)).toBe(0);
  const packet = JSON.parse(String(log.mock.calls[0][0]));
  expect(packet.tailnet.peers[0].name).toBe(peer);
  expect(packet.claims.claims[0].id).toBe(claim);
  expect(packet.bridge.owner).toBe(owner);
});
