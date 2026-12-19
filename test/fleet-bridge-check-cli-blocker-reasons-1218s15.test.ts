import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetBridgeCheck } from '../src/cli/fleet-bridge-check.js';
import type { FleetBridgeCheckDeps } from '../src/mcp/fleet-bridge-check.js';

const AS_OF = '2026-11-15T00:00:00.000Z';
const PRODUCER_AS_OF = '2026-11-14T23:59:00.000Z';
const failure = () => { throw new Error('private-reader-detail'); };

function fixture(overrides: FleetBridgeCheckDeps = {}): FleetBridgeCheckDeps {
  return {
    now: () => Date.parse(AS_OF),
    runtime: async () => ({ lastFleetStateRead: { ageSeconds: 1 } }),
    claims: () => ({ state: 'known', source: 'fake-claims', asOf: PRODUCER_AS_OF, claims: [{
      id: 'fake', repo: 'fake/repo', task: 'fake', agent: 'fake',
      claimedAt: PRODUCER_AS_OF, expiresAt: '2026-11-15T00:01:00.000Z', expiresInSeconds: 60,
    }] }),
    peers: () => ({ status: 'ok', asOf: PRODUCER_AS_OF }),
    ...overrides,
  };
}

function capture() {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => log.mock.calls.flat().join('\n');
}

afterEach(() => vi.restoreAllMocks());

it.each([
  ['claims', { claims: failure }, 'claims: unknown live, newest unknowns (claims-reader-failed)'],
  ['peers', { peers: failure }, 'peers: unavailable (peers-reader-failed)'],
  ['both', { claims: failure, peers: failure }, 'claims: unknown live, newest unknowns (claims-reader-failed)'],
])('prints %s reader failures without exception details', async (which, overrides, expected) => {
  const text = capture();
  expect(await cmdFleetBridgeCheck([], fixture(overrides))).toBe(3);
  expect(text()).toContain(expected);
  if (which === 'both') expect(text()).toContain('peers: unavailable (peers-reader-failed)');
  expect(text()).toContain('Bridge: BLOCKED');
  expect(text()).toContain('Reachability only; grants no claim, dispatch or merge authority.');
  expect(text()).not.toContain('private-reader-detail');
});

it('keeps clean evidence and JSON output intact', async () => {
  const text = capture();
  expect(await cmdFleetBridgeCheck([], fixture())).toBe(0);
  expect(text()).toContain('Bridge: READY');
  expect(text()).toContain(`claims: 1 live, newest 60s [fake-claims ${PRODUCER_AS_OF}]`);
  expect(text()).toContain(`peers: ok [peer-ledger ${PRODUCER_AS_OF}]`);
  expect(text()).not.toContain('reason');
  vi.restoreAllMocks();
  const json = capture();
  expect(await cmdFleetBridgeCheck(['--json'], fixture())).toBe(0);
  expect(JSON.parse(json())).toMatchObject({ verdict: 'READY', asOf: AS_OF,
    claims: { source: 'fake-claims', asOf: PRODUCER_AS_OF, live: 1 },
    peers: { status: 'ok', asOf: PRODUCER_AS_OF } });
});

it('sanitizes and bounds producer reasons while preserving evidence', async () => {
  const text = capture();
  const reason = `bad\u001b[31m\n/Users/fake-person/private ${'x'.repeat(200)}`;
  expect(await cmdFleetBridgeCheck([], fixture({
    claims: () => ({ state: 'unknown', reason, source: 'fake-claims', asOf: PRODUCER_AS_OF }),
    peers: () => ({ status: 'unavailable', reason, asOf: PRODUCER_AS_OF }),
  }))).toBe(3);
  expect(text()).toContain(`[fake-claims ${PRODUCER_AS_OF}]`);
  expect(text()).toContain(`[peer-ledger ${PRODUCER_AS_OF}]`);
  expect(text()).not.toContain('\u001b');
  expect(text()).not.toContain('/Users/fake-person');
  expect(text()).not.toContain('x'.repeat(65));
});
