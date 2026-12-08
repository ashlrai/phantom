/** RQ-DVL-BUS claim-drift --resolve — `resolveClaimStoreDrift` heals the
 * disagreeing rows `readClaimStoreDrift` reports, through the same
 * owner-authorized store primitives a seat handoff uses, then re-reads the
 * verdict so the report carries what remains. Core cases run against real
 * temp-dir stores (the same fixtures fleet-bus-work-claims-owner-release
 * uses); CLI cases fake the readers and releases through deps. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import {
  inspectBusWorkClaims,
  mutateBusWorkClaim,
} from '../src/core/fleet/bus-work-claims.js';
import {
  acquireCoordination,
  listCoordination,
  releaseCoordinationBySource,
} from '../src/core/agents/claim-store.js';
import { readClaimStoreDrift } from '../src/core/fleet/claim-store-drift.js';
import {
  CLAIM_DRIFT_RESOLVE_SCHEMA,
  resolveClaimStoreDrift,
} from '../src/core/fleet/claim-store-reconcile.js';
import { cmdFleetClaimDrift } from '../src/cli/fleet-claim-drift.js';
import type { ClaimDriftResolveDeps } from '../src/core/fleet/claim-store-reconcile.js';
import type { BusWorkClaimView, BusWorkClaimsInspection } from '../src/core/fleet/bus-work-claims.js';
import type { CoordinationView } from '../src/core/agents/claim-store.js';
import type { ClaimDriftSource } from '../src/core/fleet/claim-store-drift.js';

let root: string, now: number;
function post(id = 'message', ttl = 10_000) {
  expect(appendBusInbox({ id, from: 'fake', to: 'shared', priority: 'P1', ttl, body: 'PRIVATE_BODY' }, { root, now: () => now }).status).toBe('posted');
}
const acquire = (id = 'message', owner = 'worker', leaseMs = 1000) =>
  mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root });
/** The journal coordinates the coordination row's sourceId carries for `id`. */
function coords(id = 'message', owner = 'worker') {
  const row = inspectBusWorkClaims(root).claims.find(c => c.id === id && c.owner === owner);
  expect(row, `journal row for ${id}`).toBeDefined();
  return { id, cursor: row!.cursor, receivedAt: row!.receivedAt, owner };
}
const sourceIdOf = (c: { id: string; cursor: number; receivedAt: number }) => `${c.id}:${c.cursor}:${c.receivedAt}`;
const liveQueueClaims = () => listCoordination(root, now).claims.filter(c => c.live && c.key.startsWith('queue:'));
const journalRows = () => inspectBusWorkClaims(root).claims;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'claim-drift-resolve-'));
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  post();
}, 60_000);
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); }, 60_000);

describe('resolveClaimStoreDrift', () => {
  it('releases a bus-only journal lease and re-verifies the pair', () => {
    expect(acquire().status).toBe('acquired');
    const partner = liveQueueClaims()[0]!;
    expect(releaseCoordinationBySource({ root, origin: 'message', sourceId: partner.sourceId,
      owner: partner.owner, leaseUntil: partner.leaseUntil, now }).status).toBe('released');
    expect(readClaimStoreDrift({ root, now }).state).toBe('DRIFT');

    const report = resolveClaimStoreDrift({ root, now });
    expect(report.schema).toBe(CLAIM_DRIFT_RESOLVE_SCHEMA);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]).toMatchObject({
      kind: 'bus-only', id: 'message', owner: 'worker', outcome: 'released',
    });
    expect(report.drift.state).toBe('VERIFIED');
    expect(journalRows()).toEqual([]);
    // The freed message is claimable again — the heal really settled the store.
    expect(acquire('message', 'other').status).toBe('acquired');
  }, 60_000);

  it('releases a coord-only orphaned coordination lease by its stored sourceId', () => {
    expect(acquire().status).toBe('acquired');
    const partner = liveQueueClaims()[0]!;
    // The journal row vanishes while the coordination lease stays live —
    // the crash-between-writes shape the verdict calls coordOnly.
    writeFileSync(join(root, 'bus-work-claims', 'claims.json'), '[]');
    const drift = readClaimStoreDrift({ root, now });
    expect(drift.state).toBe('DRIFT');
    expect(drift.coordOnly).toHaveLength(1);
    expect(drift.coordOnly[0]!.sourceId).toBe(partner.sourceId);

    const report = resolveClaimStoreDrift({ root, now });
    expect(report.results[0]).toMatchObject({ kind: 'coord-only', outcome: 'released' });
    expect(report.drift.state).toBe('VERIFIED');
    expect(liveQueueClaims()).toEqual([]);
  }, 60_000);

  it('releases BOTH sides of an owner-mismatch pair', () => {
    expect(acquire().status).toBe('acquired');
    const target = coords();
    const partner = liveQueueClaims()[0]!;
    expect(releaseCoordinationBySource({ root, origin: 'message', sourceId: partner.sourceId,
      owner: partner.owner, leaseUntil: partner.leaseUntil, now }).status).toBe('released');
    // A different owner re-acquires the SAME receipt coordinates — the
    // journal still shows 'worker', coordination now shows 'other'.
    expect(acquireCoordination({ root, origin: 'message', key: `queue:${target.id}`, owner: 'other',
      leaseMs: 1000, leaseUntil: now + 1000, sourceId: sourceIdOf(target), now }).status).toBe('acquired');
    const drift = readClaimStoreDrift({ root, now });
    expect(drift.state).toBe('DRIFT');
    expect(drift.ownerMismatch).toHaveLength(1);
    expect(drift.ownerMismatch[0]).toMatchObject({ busOwner: 'worker', coordOwner: 'other' });

    const report = resolveClaimStoreDrift({ root, now });
    expect(report.results[0]).toMatchObject({
      kind: 'owner-mismatch', outcome: 'released', coordOutcome: 'released', journalOutcome: 'released',
    });
    expect(report.drift.state).toBe('VERIFIED');
    expect(journalRows()).toEqual([]);
    expect(liveQueueClaims()).toEqual([]);
  }, 60_000);

  it('reports each row honestly when one heal refuses and converges on re-run', () => {
    expect(acquire().status).toBe('acquired');
    const target = coords();
    const partner = liveQueueClaims()[0]!;
    expect(releaseCoordinationBySource({ root, origin: 'message', sourceId: partner.sourceId,
      owner: partner.owner, leaseUntil: partner.leaseUntil, now }).status).toBe('released');
    // A DIFFERENT lease now holds queue:message — the orphaned journal row
    // must not splice over it, and that lease is itself coord-only drift.
    expect(acquireCoordination({ root, origin: 'message', key: `queue:${target.id}`, owner: 'other',
      leaseMs: 1000, leaseUntil: now + 1000, sourceId: 'message:2:2', now }).status).toBe('acquired');
    const drift = readClaimStoreDrift({ root, now });
    expect(drift.busOnly).toHaveLength(1);
    expect(drift.coordOnly).toHaveLength(1);

    const first = resolveClaimStoreDrift({ root, now });
    expect(first.results.map(r => [r.kind, r.outcome])).toEqual([
      ['bus-only', 'mismatched-token'],
      ['coord-only', 'released'],
    ]);
    // The journal row survived the refused settle; the orphaned coord lease
    // is gone — disagreement remains, reported not hidden.
    expect(first.drift.state).toBe('DRIFT');
    expect(first.drift.busOnly).toHaveLength(1);
    expect(first.drift.coordOnly).toEqual([]);
    expect(journalRows()).toHaveLength(1);

    const second = resolveClaimStoreDrift({ root, now });
    expect(second.results).toEqual([expect.objectContaining({ kind: 'bus-only', outcome: 'released' })]);
    expect(second.drift.state).toBe('VERIFIED');
    expect(journalRows()).toEqual([]);
  }, 60_000);

  it('is an idempotent no-op on a verified pair and never throws on UNKNOWN', () => {
    expect(acquire().status).toBe('acquired');
    const clean = resolveClaimStoreDrift({ root, now });
    expect(clean.results).toEqual([]);
    expect(clean.drift.state).toBe('VERIFIED');

    // A damaged claims table is UNKNOWN, not DRIFT: nothing is attempted.
    writeFileSync(join(root, 'bus-work-claims', 'claims.json'), 'not json');
    const unknown = resolveClaimStoreDrift({ root, now });
    expect(unknown.results).toEqual([]);
    expect(unknown.drift.state).toBe('UNKNOWN');
    expect(unknown.drift.missing).toContain('bus');
  }, 60_000);
});

const NOW = Date.parse('2026-11-13T12:00:00.000Z');
const RECV = NOW - 60_000;
const LEASE = NOW + 600_000;

const busView: BusWorkClaimView = {
  id: 'fake-request-1', cursor: 7, receivedAt: RECV, owner: 'agent-alpha',
  leaseUntil: LEASE, completedAt: null,
};

function cliDeps(over: {
  bus?: BusWorkClaimsInspection;
  coord?: { source: ClaimDriftSource; claims: CoordinationView[] };
} = {}): ClaimDriftResolveDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    now: NOW,
    calls,
    inspectBus: () => over.bus ?? { source: 'available', claims: [] },
    listCoord: () => ({ ...(over.coord ?? { source: 'available' as const, claims: [] }), statuses: [] }),
    releaseJournal: (input) => {
      calls.push(`journal:${input.id}:${input.cursor}:${input.receivedAt}:${input.owner}`);
      return { status: 'released' };
    },
    releaseCoordination: (input) => {
      calls.push(`coord:${input.origin}:${input.sourceId}:${input.owner}`);
      return { status: 'released' };
    },
  };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
  return { out, err };
}

describe('cmdFleetClaimDrift --resolve', () => {
  it('prints one outcome line per row then the post-resolve state and exits on it', async () => {
    const deps = cliDeps({ bus: { source: 'available', claims: [busView] } });
    const { out } = capture();
    // Static readers keep reporting the same bus-only row after the heal, so
    // the honest post-resolve verdict is still DRIFT.
    expect(await cmdFleetClaimDrift(['--resolve'], deps)).toBe(1);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^bus-only id=fake-request-1 cursor=7 received-at=\S+ owner=agent-alpha outcome=released$/);
    expect(out[1]).toBe('state: DRIFT');
    expect(deps.calls).toEqual([`journal:fake-request-1:7:${RECV}:agent-alpha`]);
  }, 60_000);

  it('reports the resolve schema under --json with per-row outcomes', async () => {
    const deps = cliDeps({ bus: { source: 'available', claims: [busView] } });
    const { out } = capture();
    expect(await cmdFleetClaimDrift(['--resolve', '--json'], deps)).toBe(1);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.schema).toBe('fleet.claim-drift-resolve.v1');
    expect(parsed.results).toEqual([expect.objectContaining({
      kind: 'bus-only', id: 'fake-request-1', cursor: 7, owner: 'agent-alpha', outcome: 'released',
    })]);
    expect(parsed.drift).toMatchObject({ schema: 'fleet.claim-drift.v1', state: 'DRIFT' });
    expect(JSON.stringify(parsed)).not.toMatch(/[a-f0-9]{64}/);
  }, 60_000);

  it('exits 0 when the heal converges the verdict to VERIFIED', async () => {
    let released = false;
    const deps = cliDeps({
      bus: { source: 'available', claims: [busView] },
    });
    deps.inspectBus = () => ({ source: 'available', claims: released ? [] : [busView] });
    deps.releaseJournal = (input) => { released = true; deps.calls.push(`journal:${input.id}`); return { status: 'released' }; };
    const { out } = capture();
    expect(await cmdFleetClaimDrift(['--resolve', '--json'], deps)).toBe(0);
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.results[0].outcome).toBe('released');
    expect(parsed.drift.state).toBe('VERIFIED');
  }, 60_000);

  it('attempts nothing and exits 2 on an UNKNOWN verdict', async () => {
    const deps = cliDeps({ bus: { source: 'unavailable', claims: [] } });
    const { out } = capture();
    expect(await cmdFleetClaimDrift(['--resolve'], deps)).toBe(2);
    expect(out).toEqual(['state: UNKNOWN missing=bus']);
    expect(deps.calls).toEqual([]);
  }, 60_000);

  it('is a no-op on VERIFIED and refuses bad arguments', async () => {
    const deps = cliDeps();
    const { out, err } = capture();
    expect(await cmdFleetClaimDrift(['--resolve'], deps)).toBe(0);
    expect(out).toEqual(['state: VERIFIED']);
    expect(deps.calls).toEqual([]);
    expect(await cmdFleetClaimDrift(['--resolve', '--bogus'], deps)).toBe(2);
    expect(await cmdFleetClaimDrift(['--resolve', '--resolve'], deps)).toBe(2);
    expect(err.length).toBeGreaterThan(0);
  }, 60_000);

  it('frames the resolve lines under the claim-drift markers', async () => {
    const deps = cliDeps({ bus: { source: 'available', claims: [busView] } });
    const { out } = capture();
    expect(await cmdFleetClaimDrift(['--resolve', '--frame', 'claude'], deps)).toBe(1);
    const text = out.join('\n');
    expect(text).toContain('BEGIN UNTRUSTED FLEET CLAIM DRIFT');
    expect(text).toContain('END UNTRUSTED FLEET CLAIM DRIFT');
    expect(text).toContain('outcome=released');
    expect(text).toContain('state: DRIFT');
  }, 60_000);
});
