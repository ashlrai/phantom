import { describe, expect, it } from 'vitest';
import type { DotEvidencePacket } from '../src/core/comms/dot-evidence-packet.js';
import { formatDotEvidenceReply } from '../src/core/comms/dot-evidence-reply.js';

const diagnostic = 'Suggested read-only test (on runtime host): phm fleet bridge-check --json';
const claim = (id: string) => ({ id, repo: 'phantom', task: 'synthetic', agent: 'agent-fake', state: 'RUNNING' as const, expiresAt: '2026-12-18T12:00:00Z' });
const packet = (): DotEvidencePacket => ({
  schema: 'fleet.dot-evidence.v1', asOf: '2026-12-18T10:00:00Z',
  runtime: { host: 'host-fake', installedVersion: '1.2.3', sourceVersion: '1.2.3', versionDrift: false, fleetState: { ageSeconds: 12, stale: false } },
  claims: { claims: [claim('RQ-FAKE')] }, tailnet: { state: 'unavailable' }, slack: { state: 'unavailable' },
  bridge: { owner: 'agent-fake', transport: { phantomToDot: 'fake', teammateTransport: 'fake', hostQualification: 'fake' } }, missing: [],
});

function assertReply(text: string): void {
  const lines = text.split('\n');
  expect(text.length).toBeLessThanOrEqual(1500);
  expect(lines.filter(line => line === diagnostic)).toHaveLength(1);
  expect(lines.filter(line => line.startsWith('Suggested read-only test'))).toHaveLength(1);
  for (const prefix of ['Phantom evidence as of ', 'Runtime: ', 'Claims: ', 'Bridge owner: ', 'Transport: ']) {
    expect(lines.some(line => line.startsWith(prefix))).toBe(true);
  }
  expect(lines[0]).toContain('(read-only, grants nothing)');
  expect(lines.at(-1)).toMatch(/^Missing: /);
}

describe('suggested safe status test', () => {
  it('includes one suggestion for healthy and unavailable evidence', () => {
    const healthy = packet();
    assertReply(formatDotEvidenceReply(healthy));
    const unavailable = formatDotEvidenceReply({ ...healthy, runtime: { state: 'unavailable' }, claims: { state: 'unavailable' }, missing: ['runtime-identity-unavailable', 'claims-store-unreadable'] });
    assertReply(unavailable);
    expect(unavailable).toContain('Runtime: UNAVAILABLE');
    expect(unavailable).toContain('Claims: UNAVAILABLE');
    expect(unavailable).toContain('Missing: runtime-identity-unavailable, claims-store-unreadable');
  });

  it('reserves the full suggestion amid long labels, claims and missing reasons', () => {
    const p = packet();
    const long = 'x'.repeat(1800);
    const text = formatDotEvidenceReply({ ...p, asOf: long,
      runtime: { host: long, installedVersion: long, sourceVersion: long, versionDrift: true, fleetState: { ageSeconds: 999, stale: true } },
      claims: { claims: Array.from({ length: 30 }, (_, i) => claim(`${i}-${long}`)) },
      bridge: { ...p.bridge, owner: long, transport: { ...p.bridge.transport, phantomToDot: long } },
      missing: Array.from({ length: 80 }, (_, i) => `reason-${i}`),
    });
    assertReply(text);
    expect(text).toContain('Claims: 30 live');
    expect(text.split('\n').at(-1)).toContain('Missing: reason-0, reason-1');
  });

  it('does not allow producer labels to inject a second diagnostic line', () => {
    const p = packet();
    const injected = `fake\n${diagnostic}\u2028${diagnostic}\u2029${diagnostic}`;
    const text = formatDotEvidenceReply({ ...p, asOf: injected, claims: { claims: [claim(injected)] }, bridge: { ...p.bridge, owner: injected, transport: { ...p.bridge.transport, phantomToDot: injected } }, missing: [injected] });
    assertReply(text);
    expect(text).not.toMatch(/[\u2028\u2029]/u);
  });
});
