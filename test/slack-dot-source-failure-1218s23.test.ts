import { describe, expect, it } from 'vitest';
import { composeSlackDotEvidenceReply } from '../src/core/comms/slack-dot-evidence-reply.js';
import type { DotEvidenceDeps } from '../src/core/comms/dot-evidence-packet.js';

const REQUEST_NOW = new Date('2026-12-18T05:06:00.000Z');
const COMPLETION_NOW = new Date('2026-12-18T05:06:05.000Z');

const packetDeps = (owner: string | null): DotEvidenceDeps => ({
  now: () => REQUEST_NOW,
  readRuntime: () => ({ host: 'fake-host', platform: 'fakeos', asOf: REQUEST_NOW.toISOString(), installedVersion: '1.2.3', sourceVersion: '1.2.3',
    versionDrift: false, tailnetName: 'fake-node', reasons: [], fleetState: { path: '/fake/state.json', mtime: REQUEST_NOW.toISOString(), ageSeconds: 5, stale: false } }),
  readTailnet: () => ({ asOf: REQUEST_NOW.toISOString(), self: 'fake-node', reasons: [], peers: [] }),
  readBoard: () => ({ schema: 'fleet.coordination.v1', state: 'known', expiredClaims: 0, messages: [], proposals: [], claims: [] }),
  readSlack: () => ({ asOf: REQUEST_NOW.toISOString(), rows: [], counts: { total: 1, answered: 0, uncertain: 0, busFailed: 0, unanswered: 1 },
    sources: { journal: 'ok', sends: 'ok' } }),
  transport: { phantomToDot: 'unverified', teammateTransport: 'available-in-source', hostQualification: 'not-observed' },
  bridgeOwner: () => owner,
});

describe('slack dot evidence source failure guard (1218s23)', () => {
  it('returns a bounded blocked reply with the resolved owner when packetDeps throws', async () => {
    const text = await composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: async () => 'agent-fake-1',
      packetDeps: () => { throw new Error('SENTINEL /secret/path token=abc'); },
      completionNow: () => COMPLETION_NOW,
    });
    expect(text).toContain(`Phantom evidence as of ${COMPLETION_NOW.toISOString()} (read-only, grants nothing)`);
    expect(text).toContain('Status: BLOCKED');
    expect(text).toContain('Runtime: UNAVAILABLE');
    expect(text).toContain('Claims: UNAVAILABLE');
    expect(text).toContain('Bridge owner: agent-fake-1');
    expect(text).toContain('Transport: unknown');
    expect(text).toContain('Missing: evidence-source-initialization-failed');
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).not.toContain('SENTINEL');
    expect(text).not.toContain('/secret/path');
  });

  it('keeps owner lookup fallback semantics when owner resolution rejects before packetDeps throws', async () => {
    const text = await composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: async () => { throw new Error('OWNER_SENTINEL'); },
      packetDeps: () => { throw new Error('FACTORY_SENTINEL /tmp/source'); },
      completionNow: () => COMPLETION_NOW,
    });
    expect(text).toContain('Status: BLOCKED');
    expect(text).toContain('Bridge owner: unknown');
    expect(text).toContain('Missing: bridge-owner-unknown, evidence-source-initialization-failed');
    expect(text).toContain(`Phantom evidence as of ${COMPLETION_NOW.toISOString()} (read-only, grants nothing)`);
    expect(text).not.toContain('OWNER_SENTINEL');
    expect(text).not.toContain('FACTORY_SENTINEL');
    expect(text).not.toContain('/tmp/source');
  });

  it('preserves the existing formatted reply when packetDeps succeeds', async () => {
    const text = await composeSlackDotEvidenceReply(REQUEST_NOW, {
      resolveOwner: async () => 'agent-fake-1',
      packetDeps,
      completionNow: () => COMPLETION_NOW,
    });
    expect(text).toContain(`Phantom evidence as of ${COMPLETION_NOW.toISOString()} (read-only, grants nothing)`);
    expect(text).toContain('Runtime: fake-host installed 1.2.3 source 1.2.3 fleet-state 5s');
    expect(text).toContain('Claims: 0 live');
    expect(text).toContain('Bridge owner: agent-fake-1');
    expect(text).toContain('Transport: unverified');
    expect(text).toContain('Missing: none');
  });
});
