import { describe, expect, it } from 'vitest';
import { formatBridgeCheckReply } from '../src/core/fleet/bridge-check-reply.js';
import type { FleetBridgeCheck } from '../src/mcp/fleet-bridge-check.js';

const stamp = '2026-11-13T12:34:56.000Z';
const footer = 'Reachability only; this is not an assignment or claim.';
const check = (): FleetBridgeCheck => ({
  verdict: 'READY', asOf: stamp, missing: [],
  runtime: { status: 'ok', source: 'fleet-runtime', asOf: stamp, lastFleetStateRead: { ageSeconds: 12 } },
  claims: { status: 'ok', source: 'coordination-ledger', asOf: stamp, state: 'known', live: 3, newestAgeSec: 45 },
  peers: { status: 'ok', source: 'peer-ledger', asOf: stamp },
});
const render = (value: FleetBridgeCheck) => formatBridgeCheckReply(value, new Date('2026-12-18T00:00:00Z'));

describe('bridge reply blocker reasons', () => {
  it('retains each producer reader failure beside its section', () => {
    const value = check();
    value.verdict = 'BLOCKED';
    value.missing = ['runtime', 'claims', 'peers'];
    value.runtime.status = 'unavailable'; value.runtime.reason = 'runtime-reader-timeout';
    value.claims.status = 'unavailable'; value.claims.live = null; value.claims.reason = 'claims-reader-failed';
    value.peers.status = 'unavailable'; value.peers.reason = 'peers-reader-failed';
    const reply = render(value);
    expect(reply).toContain('Runtime: unavailable · fleet-state age 12s · reason runtime-reader-timeout');
    expect(reply).toContain('Claims: unknown · reason claims-reader-failed');
    expect(reply).toContain('Peers: unavailable · reason peers-reader-failed');
    expect(reply).toContain(`Bridge: BLOCKED as of ${stamp} · missing runtime, claims, peers`);
    expect(reply.endsWith(footer)).toBe(true);
  });

  it('shows stale fleet state even when the runtime status itself is ok', () => {
    const value = check();
    value.verdict = 'BLOCKED'; value.missing = ['runtime.fleet-state-stale'];
    value.runtime.reason = 'fleet-state-stale'; value.runtime.lastFleetStateRead = { ageSeconds: 301 };
    expect(render(value)).toContain('Runtime: ok · fleet-state age 301s · reason fleet-state-stale');
  });

  it('preserves ordinary ready wording and omits absent reasons', () => {
    expect(render(check())).toBe([
      `Bridge: READY as of ${stamp}`, 'Runtime: ok · fleet-state age 12s',
      'Claims: 3 live, newest 45s', 'Peers: ok', footer,
    ].join('\n'));
    const value = check(); value.verdict = 'BLOCKED'; value.missing = ['claims'];
    value.claims.status = 'unavailable'; value.claims.live = null;
    expect(render(value)).toContain('Claims: unknown\n');
  });

  it('bounds and sanitizes long hostile producer fields while preserving the observation and footer', () => {
    const value = check(); value.verdict = 'BLOCKED'; value.missing = ['runtime', 'claims', 'peers'];
    const hostile = '\u001b[31m/Users/fake/private\n/home/fake/x\u0007' + 'x'.repeat(500);
    for (const section of [value.runtime, value.claims, value.peers]) {
      section.status = 'unavailable'; section.reason = hostile; section.source = hostile; section.asOf = hostile;
    }
    value.runtime.host = hostile; value.runtime.stateRoot = hostile;
    const reply = render(value);
    expect(reply.length).toBeLessThanOrEqual(600);
    expect(reply).toContain(`Bridge: BLOCKED as of ${stamp} · missing runtime, claims, peers`);
    expect(reply).toContain('Runtime: unavailable'); expect(reply).toContain('Claims: 3 live');
    expect(reply).toContain('Peers: unavailable'); expect(reply.endsWith(footer)).toBe(true);
    expect(reply).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f]/);
    expect(reply).not.toContain('/Users/fake'); expect(reply).not.toContain('/home/fake');
    expect(reply.split('\n')).toHaveLength(5);
  });
});
