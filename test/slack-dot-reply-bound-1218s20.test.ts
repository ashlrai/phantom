/** RQ-PHX-SLACKREPLYBOUND1218S20: keep Slack Dot evidence replies structurally honest and bounded even with long labels or Unicode line separators. */
import { describe, expect, it } from 'vitest';
import { buildDotEvidencePacket, type DotEvidencePacket } from '../src/core/comms/dot-evidence-packet.js';
import { formatDotEvidenceReply } from '../src/core/comms/dot-evidence-reply.js';

const withoutOptionalSuggestion = (text: string): string[] => {
  const lines = text.split('\n');
  const suggestion = 'Suggested read-only test (on runtime host): phm fleet bridge-check --json';
  if (lines.at(-2) === suggestion) lines.splice(-2, 1);
  return lines;
};


const long = (label: string, size = 420): string => `${label}-${'x'.repeat(size)}`;
const claim = (n: number) => ({
  id: long(`RQ-FAKE-${n}`),
  repo: long('phantom-repo'),
  task: long('task', 240),
  agent: long('agent'),
  expiresAt: long('2026-12-18T07:30:00.000Z'),
  state: 'RUNNING' as const,
});
const packet = (over: Partial<DotEvidencePacket> = {}): DotEvidencePacket => ({
  schema: 'fleet.dot-evidence.v1',
  asOf: '2026-12-18T07:10:00.000Z',
  runtime: {
    host: 'mac-fake-1',
    installedVersion: '1.2.3',
    sourceVersion: '1.2.3',
    versionDrift: false,
    fleetState: { ageSeconds: 12, stale: false },
  },
  tailnet: { state: 'unavailable' },
  claims: { claims: [claim(1), claim(2)] },
  slack: { state: 'unavailable' },
  bridge: {
    owner: 'agent-fake',
    transport: { phantomToDot: 'fake-transport', teammateTransport: 'team', hostQualification: 'host' },
  },
  missing: [],
  ...over,
});

describe('formatDotEvidenceReply bounds and line integrity (1218s20)', () => {
  it('keeps mandatory lines recognizable and total output <= 1500 with long source labels', () => {
    const text = formatDotEvidenceReply(packet({
      runtime: {
        host: long('host', 700),
        installedVersion: long('installed', 520),
        sourceVersion: long('source', 520),
        versionDrift: true,
        fleetState: { ageSeconds: 987654, stale: true },
      },
      claims: { claims: Array.from({ length: 12 }, (_, i) => claim(i)) },
      bridge: {
        owner: long('owner', 650),
        transport: { phantomToDot: long('transport', 700), teammateTransport: 'team', hostQualification: 'host' },
      },
      missing: ['runtime-freshness-unqualified', 'claims-store-unreadable', 'bridge-owner-unknown'],
    }));

    const lines = text.split('\n');
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(lines[0]).toMatch(/^Phantom evidence as of .*\(read-only, grants nothing\)$/);
    expect(lines.some(line => line.startsWith('Runtime: '))).toBe(true);
    expect(lines.some(line => line.startsWith('Claims: 12 live'))).toBe(true);
    expect(lines.some(line => line.startsWith('Bridge owner: '))).toBe(true);
    expect(lines.some(line => line.startsWith('Transport: '))).toBe(true);
    expect(lines.at(-1)).toContain('Missing: runtime-freshness-unqualified, claims-store-unreadable');
    expect(lines.at(-1)).toContain('bridge-owner-unknown');
    expect(lines.filter(line => line.startsWith('- ')).length).toBeLessThanOrEqual(5);
  });

  it('omits claims when necessary while preserving blocker evidence and required labels', () => {
    const text = formatDotEvidenceReply(packet({
      asOf: long('2026-12-18T07:10:00.000Z', 800),
      runtime: {
        host: long('host', 1600),
        installedVersion: long('installed', 1200),
        sourceVersion: long('source', 1200),
        versionDrift: true,
        fleetState: { ageSeconds: 444444, stale: true },
      },
      claims: { claims: Array.from({ length: 20 }, (_, i) => claim(i)) },
      bridge: {
        owner: long('owner', 1800),
        transport: { phantomToDot: long('transport', 1800), teammateTransport: 'team', hostQualification: 'host' },
      },
      missing: ['tailnet-unavailable', 'slack-trace-unreadable', 'bridge-owner-unknown'],
    }));

    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).toContain('Runtime: ');
    expect(text).toContain('Claims: 20 live');
    expect(text).toContain('Bridge owner: ');
    expect(text).toContain('Transport: ');
    expect(text).toContain('Missing: tailnet-unavailable, slack-trace-unreadable, bridge-owner-unknown');
    expect(text.split('\n').filter(line => line.startsWith('- '))).toHaveLength(0);
  });

  it('normalizes Unicode line separators so labels cannot masquerade as extra evidence lines', () => {
    const text = formatDotEvidenceReply(packet({
      bridge: {
        owner: 'owner\u2028fake\u2029reply\nline',
        transport: { phantomToDot: 'transport\u2028fake\u2029hop', teammateTransport: 'team', hostQualification: 'host' },
      },
    }));

    const lines = withoutOptionalSuggestion(text);
    expect(text).not.toContain('\u2028');
    expect(text).not.toContain('\u2029');
    expect(lines).toHaveLength(8);
    expect(lines[0]).toBe('Phantom evidence as of 2026-12-18T07:10:00.000Z (read-only, grants nothing)');
    expect(lines[1]).toBe('Runtime: mac-fake-1 installed 1.2.3 source 1.2.3 fleet-state 12s');
    expect(lines[2]).toBe('Claims: 2 live');
    expect(lines[3]).toMatch(/^- RQ-FAKE-1-.* RUNNING until 2026-12-18T07:30:00\.000Z.*$/);
    expect(lines[4]).toMatch(/^- RQ-FAKE-2-.* RUNNING until 2026-12-18T07:30:00\.000Z.*$/);
    expect(lines[5]).toBe('Bridge owner: owner fake reply line');
    expect(lines[6]).toBe('Transport: transport fake hop');
    expect(lines[7]).toBe('Missing: none');
  });

  it('retains useful normal output for a real packet built by the exporter', () => {
    const built = buildDotEvidencePacket({
      now: () => new Date('2026-12-18T07:10:00.000Z'),
      readRuntime: () => ({
        host: 'mac-fake-2',
        installedVersion: '2.3.4',
        sourceVersion: '2.3.4',
        versionDrift: false,
        fleetState: { ageSeconds: 33, stale: false },
        asOf: '2026-12-18T07:09:50.000Z',
      }),
      readTailnet: () => ({ self: 'unknown', peers: [], reasons: ['synthetic'] }),
      readBoard: () => ({
        state: 'known',
        claims: [{
          id: 'RQ-FAKE-9', repo: 'phantom', task: 'safe task', agent: 'claude', claimedAt: Date.parse('2026-12-18T07:00:00.000Z'),
          expiresAt: Date.parse('2026-12-18T08:00:00.000Z'), parentId: null,
        }],
      }),
      readSlack: () => ({
        counts: { byChannel: {}, total: 0 },
        sources: { journal: 'ok', sends: 'ok' },
      }),
      transport: { phantomToDot: 'slack-thread-reply', teammateTransport: 'agent-bus', hostQualification: 'local' },
      bridgeOwner: () => 'agent-fake',
    });

    const text = formatDotEvidenceReply(built);
    expect(text).toContain('Runtime: mac-fake-2 installed 2.3.4 source 2.3.4 fleet-state 33s');
    expect(text).toContain('Claims: 1 live');
    expect(text).toContain('- RQ-FAKE-9 phantom claude ASSIGNED until 2026-12-18T08:00:00.000Z');
    expect(text).toContain('Bridge owner: agent-fake');
    expect(text).toContain('Transport: slack-thread-reply');
    expect(text).toContain('Missing: tailnet-unavailable');
    expect(text.length).toBeLessThanOrEqual(1500);
  });
});
