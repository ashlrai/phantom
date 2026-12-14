/** RQ-PHX-CLAIMSTOREDRIFT332 — `ashlr fleet claim-drift` exit codes and
 * --json schema. Readers are faked through deps: nothing touches the real
 * home, ledger, bus or network. Fixtures are plainly fake. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetClaimDrift } from '../src/cli/fleet-claim-drift.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { ClaimDriftDeps, ClaimDriftSource } from '../src/core/fleet/claim-store-drift.js';
import type { BusWorkClaimView } from '../src/core/fleet/bus-work-claims.js';
import type { CoordinationView } from '../src/core/agents/claim-store.js';
import type { BusInboxReceipt, BusInboxScan, scanBusInbox } from '../src/core/fleet/bus-inbox.js';

const NOW = Date.parse('2026-11-13T12:00:00.000Z');
const RECV = NOW - 60_000;
const LEASE = NOW + 600_000;

const busRow: BusWorkClaimView = {
  id: 'fake-request-1', cursor: 7, receivedAt: RECV, owner: 'agent-alpha',
  leaseUntil: LEASE, completedAt: null,
};
const coordRow: CoordinationView = {
  origin: 'message', key: 'queue:fake-request-1', owner: 'agent-alpha',
  leaseUntil: LEASE, sourceId: `fake-request-1:7:${RECV}`, live: true,
  repo: null, branch: null, path: null, started: null,
};

function deps(over: { bus?: BusWorkClaimView[]; coord?: CoordinationView[]; busSource?: ClaimDriftSource; coordSource?: ClaimDriftSource; scanInbox?: typeof scanBusInbox } = {}): ClaimDriftDeps {
  return {
    now: NOW,
    inspectBus: () => ({ source: over.busSource ?? 'available', claims: over.bus ?? [] }),
    listCoord: () => ({ source: over.coordSource ?? 'available', claims: over.coord ?? [], statuses: [] }),
    ...(over.scanInbox === undefined ? {} : { scanInbox: over.scanInbox }),
  };
}

/** A retained-receipt stand-in: the key join reads only `envelope.id` and
 * `envelope.body`, so the fixture carries exactly those fields. */
const receipt = (id: string, body: unknown): BusInboxReceipt =>
  ({ cursor: 1, receivedAt: RECV, envelope: { id, body } }) as unknown as BusInboxReceipt;

const inboxScan = (source: BusInboxScan['source'], rows: BusInboxReceipt[] = [], skipped = 0): typeof scanBusInbox =>
  () => ({ source, rows, skipped, highWater: rows.length });

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  return { out, err };
}

afterEach(() => vi.restoreAllMocks());

describe('cmdFleetClaimDrift', () => {
  it('prints the verdict object with --json and exits 0 when verified', async () => {
    const { out } = capture();
    expect(await cmdFleetClaimDrift(['--json'], deps({ bus: [busRow], coord: [coordRow] }))).toBe(0);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      schema: 'fleet.claim-drift.v1', bus: 'available', coordination: 'available',
      matched: 1, busOnly: [], coordOnly: [], ownerMismatch: [], state: 'VERIFIED', missing: [],
    });
  });

  it('prints one line per drift row then a state line and exits 1 on DRIFT', async () => {
    const { out } = capture();
    expect(await cmdFleetClaimDrift([], deps({ bus: [busRow] }))).toBe(1);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^bus-only id=fake-request-1 cursor=7 received-at=\S+ lease-until=\S+ owner=agent-alpha$/);
    expect(out[1]).toBe('state: DRIFT');
  });

  it('names the unavailable source on the state line and exits 2 on UNKNOWN', async () => {
    const { out } = capture();
    expect(await cmdFleetClaimDrift([], deps({ busSource: 'unavailable' }))).toBe(2);
    expect(out).toEqual(['state: UNKNOWN missing=bus']);
  });

  it('exits 2 on bad arguments and prints nothing to stdout', async () => {
    const { out, err } = capture();
    for (const args of [['--bogus'], ['--json', '--json'], ['extra'], ['--json', 'tail']]) {
      expect(await cmdFleetClaimDrift(args, deps())).toBe(2);
    }
    expect(out).toEqual([]);
    expect(err.length).toBeGreaterThan(0);
  });

  it('--help prints usage and exits 0 without touching readers', async () => {
    const { out } = capture();
    const inspectBus = vi.fn(() => { throw new Error('must not be called'); });
    expect(await cmdFleetClaimDrift(['--help'], deps({ busSource: 'unavailable' }))).toBe(0);
    await cmdFleetClaimDrift(['-h'], { ...deps(), inspectBus });
    expect(out.join('\n')).toContain('Usage: ashlr fleet claim-drift');
    expect(inspectBus).not.toHaveBeenCalled();
  });

  it('flattens control characters in observed ids and owners', async () => {
    const { out } = capture();
    const evil = { ...busRow, id: 'fake\nrequest', owner: 'agent\u001B]8;;evil\u0007' };
    expect(await cmdFleetClaimDrift([], deps({ bus: [evil] }))).toBe(1);
    expect(out).toHaveLength(2);
    expect(out[0]).not.toContain('\u001B');
  });

  it('emits no 64-hex token anywhere in either output mode', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json'], deps({ bus: [busRow], coord: [{ ...coordRow, owner: 'agent-beta' }] }));
    await cmdFleetClaimDrift([], deps({ bus: [busRow] }));
    expect(out.join('\n')).not.toMatch(/[a-f0-9]{64}/);
  });

  it('is registered for dispatch under the convention name', async () => {
    const mod = await FLEET_SUBCOMMAND_LOADERS['claim-drift']!();
    expect(mod.cmdFleetClaimDrift).toBe(cmdFleetClaimDrift);
  });
});

describe('cmdFleetClaimDrift --key', () => {
  const scopedPost = { kind: 'work.post', claimKeys: ['repo:acme/widgets'] };
  const secondBusRow: BusWorkClaimView = { ...busRow, id: 'fake-request-2', cursor: 8, owner: 'agent-beta' };

  it('keeps only drift rows whose envelope declares an overlapping claim key', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--key', 'repo:acme/widgets'], deps({
      bus: [busRow, secondBusRow],
      scanInbox: inboxScan('available', [
        receipt('fake-request-1', scopedPost),
        receipt('fake-request-2', { kind: 'note', text: 'no claim keys here' }),
      ]),
    }));
    // state stays the unfiltered two-store verdict: both bus rows drift.
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      schema: 'fleet.claim-drift.v1', key: 'repo:acme/widgets', keySource: 'available', keySkippedRows: 0,
      state: 'DRIFT', matched: 0,
      busOnly: [{ id: 'fake-request-1' }], coordOnly: [], ownerMismatch: [],
    });
  });

  it('matches a coord-only row through its recovered envelope id', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--key', 'repo:acme/widgets'], deps({
      coord: [{ ...coordRow, key: 'queue:fake-req-9', sourceId: 'fake-req-9:3:1', owner: 'agent-gamma' }],
      scanInbox: inboxScan('available', [
        receipt('fake-req-9', { kind: 'work.claim', claimKey: 'repo:acme/widgets' }),
      ]),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      keySource: 'available', state: 'DRIFT',
      busOnly: [], ownerMismatch: [],
    });
    expect(parsed.coordOnly).toHaveLength(1);
    expect(parsed.coordOnly[0].id).toBe('fake-req-9');
  });

  it('empties the row lists under keySource unavailable when the retained store cannot be read', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--key', 'repo:acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('unavailable'),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      keySource: 'unavailable', state: 'DRIFT',
      busOnly: [], coordOnly: [], ownerMismatch: [],
    });
    expect(parsed.keySkippedRows).toBeUndefined();
  });

  it('reports keySource missing on a verified-absent bus inbox', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json', '--key', 'repo:acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('missing'),
    }));
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({ keySource: 'missing', keySkippedRows: 0, busOnly: [], state: 'DRIFT' });
  });

  it('answers keySource invalid for a value the claim-key grammar rejects', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json', '--key', 'bogus'], deps({ bus: [busRow] }));
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({ key: 'bogus', keySource: 'invalid', busOnly: [], state: 'DRIFT' });
  });

  it('prints the key qualifiers on the state line in text mode', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--key', 'repo:acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('available', [receipt('fake-request-1', scopedPost)], 2),
    }));
    expect(out.at(-1)).toBe('state: DRIFT key=repo:acme/widgets keySource=available keySkipped=2');
  });

  it('refuses --key combined with --resolve', async () => {
    const { out, err } = capture();
    expect(await cmdFleetClaimDrift(['--key', 'repo:acme/widgets', '--resolve'], deps())).toBe(2);
    expect(out).toEqual([]);
    expect(err.length).toBeGreaterThan(0);
  });
});

describe('cmdFleetClaimDrift --repo', () => {
  const scopedPost = { kind: 'work.post', repo: 'acme/widgets', claimKeys: ['repo:acme/widgets'] };
  const keyedClaim = { kind: 'work.claim', claimKey: 'repo:acme/widgets' };
  const secondBusRow: BusWorkClaimView = { ...busRow, id: 'fake-request-2', cursor: 8, owner: 'agent-beta' };

  it('keeps only drift rows whose envelope body provably scopes to the repo', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--repo', 'acme/widgets'], deps({
      bus: [busRow, secondBusRow],
      scanInbox: inboxScan('available', [
        receipt('fake-request-1', scopedPost),
        receipt('fake-request-2', { kind: 'note', text: 'no repo here' }),
      ]),
    }));
    // state stays the unfiltered two-store verdict: both bus rows drift.
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      schema: 'fleet.claim-drift.v1', repo: 'acme/widgets', repoSource: 'available', repoSkippedRows: 0,
      state: 'DRIFT', matched: 0,
      busOnly: [{ id: 'fake-request-1' }], coordOnly: [], ownerMismatch: [],
    });
    expect(parsed.key).toBeUndefined();
  });

  it('matches through a declared repo-scoped claim key and normalizes the slug', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--repo', 'ACME/Widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('available', [receipt('fake-request-1', keyedClaim)]),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      repo: 'ACME/Widgets', repoSource: 'available', state: 'DRIFT',
      busOnly: [{ id: 'fake-request-1' }],
    });
  });

  it('matches a coord-only row through its recovered envelope id', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--repo', 'acme/widgets'], deps({
      coord: [{ ...coordRow, key: 'queue:fake-req-9', sourceId: 'fake-req-9:3:1', owner: 'agent-gamma' }],
      scanInbox: inboxScan('available', [
        receipt('fake-req-9', { kind: 'work.result', claimKey: 'repo:acme/widgets', outcome: 'complete' }),
      ]),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      repoSource: 'available', state: 'DRIFT',
      busOnly: [], ownerMismatch: [],
    });
    expect(parsed.coordOnly).toHaveLength(1);
    expect(parsed.coordOnly[0].id).toBe('fake-req-9');
  });

  it('empties the row lists under repoSource unavailable when the retained store cannot be read', async () => {
    const { out } = capture();
    const code = await cmdFleetClaimDrift(['--json', '--repo', 'acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('unavailable'),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      repoSource: 'unavailable', state: 'DRIFT',
      busOnly: [], coordOnly: [], ownerMismatch: [],
    });
    expect(parsed.repoSkippedRows).toBeUndefined();
  });

  it('reports repoSource missing on a verified-absent bus inbox', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json', '--repo', 'acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('missing'),
    }));
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({ repoSource: 'missing', repoSkippedRows: 0, busOnly: [], state: 'DRIFT' });
  });

  it('answers repoSource invalid for a value the repo-slug grammar rejects', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json', '--repo', 'bad repo'], deps({ bus: [busRow] }));
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({ repo: 'bad repo', repoSource: 'invalid', busOnly: [], state: 'DRIFT' });
  });

  it('composes conjunctively with --key over the one retained-store scan', async () => {
    const thirdBusRow: BusWorkClaimView = { ...busRow, id: 'fake-request-3', cursor: 9, owner: 'agent-gamma' };
    const { out } = capture();
    // `queue:` keys name no repo, so the repo predicate — not the key —
    // decides which of the key-matching rows survives.
    const code = await cmdFleetClaimDrift(['--json', '--key', 'queue:fake-Q', '--repo', 'acme/widgets'], deps({
      bus: [busRow, secondBusRow, thirdBusRow],
      scanInbox: inboxScan('available', [
        // Both predicates: own repo slug AND an overlapping declared key.
        receipt('fake-request-1', { kind: 'work.post', repo: 'acme/widgets', claimKeys: ['queue:fake-Q'] }),
        // Key overlaps but the body names no repo — drops out.
        receipt('fake-request-2', { kind: 'work.claim', claimKey: 'queue:fake-Q' }),
        // Repo matches but the declared key never overlaps — drops out.
        receipt('fake-request-3', { kind: 'work.post', repo: 'acme/widgets', claimKeys: ['queue:other'] }),
      ]),
    }));
    expect(code).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      key: 'queue:fake-Q', keySource: 'available', keySkippedRows: 0,
      repo: 'acme/widgets', repoSource: 'available', repoSkippedRows: 0,
      state: 'DRIFT',
      busOnly: [{ id: 'fake-request-1' }], coordOnly: [], ownerMismatch: [],
    });
  });

  it('empties the rows when a valid sibling filter meets an invalid one', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--json', '--key', 'repo:acme/widgets', '--repo', 'bad repo'], deps({
      bus: [busRow],
      scanInbox: inboxScan('available', [receipt('fake-request-1', scopedPost)]),
    }));
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed).toMatchObject({
      keySource: 'available', repo: 'bad repo', repoSource: 'invalid',
      busOnly: [], coordOnly: [], ownerMismatch: [], state: 'DRIFT',
    });
  });

  it('prints the repo qualifiers on the state line in text mode', async () => {
    const { out } = capture();
    await cmdFleetClaimDrift(['--repo', 'acme/widgets'], deps({
      bus: [busRow],
      scanInbox: inboxScan('available', [receipt('fake-request-1', scopedPost)], 2),
    }));
    expect(out.at(-1)).toBe('state: DRIFT repo=acme/widgets repoSource=available repoSkipped=2');
  });

  it('refuses --repo combined with --resolve', async () => {
    const { out, err } = capture();
    expect(await cmdFleetClaimDrift(['--repo', 'acme/widgets', '--resolve'], deps())).toBe(2);
    expect(out).toEqual([]);
    expect(err.length).toBeGreaterThan(0);
  });
});
