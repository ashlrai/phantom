import { describe, expect, it } from 'vitest';
import { formatDotEvidenceReply } from '../src/core/comms/dot-evidence-reply.js';
import type { DotEvidencePacket } from '../src/core/comms/dot-evidence-packet.js';

const suggestion = 'Suggested read-only test (on runtime host): phm fleet bridge-check --json';
const packet: DotEvidencePacket = {
  schema: 'fleet.dot-evidence.v1', asOf: '2026-12-18T07:10:00.000Z',
  runtime: { host: 'fake-host', installedVersion: '1', sourceVersion: '1', versionDrift: false, fleetState: { ageSeconds: 12, stale: false } },
  tailnet: { state: 'unavailable' }, claims: { claims: [{ id: 'RQ-FAKE', repo: 'fake-repo', task: 'fake', agent: 'fake-agent', expiresAt: '2026-12-18T08:00:00.000Z', state: 'RUNNING' }] },
  slack: { state: 'unavailable' },
  bridge: { owner: 'fake-owner', transport: { phantomToDot: 'fake-transport', teammateTransport: 'fake', hostQualification: 'fake' } },
  missing: [],
};

function assertLayout(text: string, expected: string[]): void {
  expect(text.length).toBeLessThanOrEqual(1500);
  const lines = text.split('\n');
  if (lines.at(-2) === suggestion) lines.splice(-2, 1);
  expect(lines).toEqual(expected);
}

const head = 'Phantom evidence as of 2026-12-18T07:10:00.000Z (read-only, grants nothing)';
const tail = ['Bridge owner: fake-owner', 'Transport: fake-transport'];

describe('Slack evidence layout qualification', () => {
  it('preserves ordered normal evidence with at most the fixed suggestion', () => {
    const expected = [head, 'Runtime: fake-host installed 1 source 1 fleet-state 12s', 'Claims: 1 live',
      '- RQ-FAKE fake-repo fake-agent RUNNING until 2026-12-18T08:00:00.000Z', ...tail, 'Missing: none'];
    const text = formatDotEvidenceReply(packet);
    assertLayout(text, expected);
    expect(() => assertLayout(text.replace('\nMissing:', '\narbitrary extra line\nMissing:'), expected)).toThrow();
    expect(() => assertLayout([...expected.slice(0, -1), suggestion, suggestion, expected.at(-1)].join('\n'), expected)).toThrow();
  });

  it('preserves unavailable evidence and its final missing reasons', () => {
    const text = formatDotEvidenceReply({ ...packet, runtime: { state: 'unavailable' }, claims: { state: 'unavailable' },
      missing: ['runtime-identity-unavailable', 'claims-store-unreadable'] });
    assertLayout(text, [head, 'Runtime: UNAVAILABLE', 'Claims: UNAVAILABLE', ...tail,
      'Missing: runtime-identity-unavailable, claims-store-unreadable']);
  });
});
