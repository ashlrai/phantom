import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { claimBusWorkJob, claimNextBusWorkJob, executeBusClaimBody, listBusClaims, waitClaimNextBusWorkJob, type BusClaimResult } from '../src/core/agents/bus-claims.js';
import { acquireCoordination, listCoordination, releaseLiveClaimByOwner, renewCoordination, settleCoordination, teamClaimKey, upsertBoardLease } from '../src/core/agents/claim-store.js';
import { createAgentChannel, registerAgentIdentity, stableAgentId } from '../src/core/agents/bus-identity.js';
import { appendBusInbox } from '../src/core/fleet/bus-inbox.js';
import { runAgentsBusUnified } from '../src/cli/agents-bus-unified.js';
import { handleAgentBusApi } from '../src/core/verse/agent-bus-api.js';
import type { VerseApiContext } from '../src/core/verse/verse-api.js';

const NOW = 1_800_000_000_000;
const TOKEN_RE = /^[a-f0-9]{64}$/;

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

/** Tear one retained inbox row's envelope — valid JSON, valid snapshot header,
 * one damaged row: exactly what the tolerant scan skips and counts. */
function damageBusInboxRow(root: string, index: number): void {
  const file = join(root, 'bus-inbox', 'messages.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8')) as { rows: Array<{ envelope: unknown }> };
  snapshot.rows[index]!.envelope = {};
  writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
}

const acquire = (claimKey: string, owner = 'dot-main', leaseMs = 600_000, opId = 'op-1', root = tempDir('v2claim-'), now = NOW) =>
  executeBusClaimBody({ kind: 'work.claim', op: 'acquire', claimKey, owner, leaseMs }, opId, { root, now });
const renew = (claimKey: string, token: string, leaseMs = 600_000, root?: string, now = NOW) =>
  executeBusClaimBody({ kind: 'work.claim', op: 'renew', claimKey, token, leaseMs }, 'op-renew', { root, now });
const release = (claimKey: string, token: string, outcome: 'released' | 'completed' = 'released', root?: string, now = NOW) =>
  executeBusClaimBody({ kind: 'work.release', claimKey, token, outcome }, 'op-release', { root, now });
const tokenOf = (result: BusClaimResult | undefined): string => {
  if (result?.status !== 'acquired') throw new Error(`expected acquired, got ${JSON.stringify(result)}`);
  return result.claim.token;
};

describe('executeBusClaimBody', () => {
  it('ignores non-claim bodies so opaque mail still appends', () => {
    const root = tempDir('v2claim-');
    for (const body of [
      { kind: 'note', text: 'hi' },
      { kind: 'work.post', jobId: 'J1', title: 't', repo: 'a/b', claimKeys: ['queue:J1'] },
      { kind: 'work.status', jobId: 'J1', status: 'running' },
      { kind: 'wake', target: 'x', reason: 'r' },
      { kind: 'bogus' }, 'plain', 42, null, [],
    ]) {
      expect(executeBusClaimBody(body, 'op-x', { root, now: NOW })).toBeUndefined();
    }
  });

  it('acquires a resource claim and lands it in the one coordination table', () => {
    const root = tempDir('v2claim-');
    const result = acquire('path:ashlrai/phantom:docs/**', 'dot-main', 600_000, 'op-1', root);
    expect(result).toMatchObject({ v: 2, status: 'acquired', claim: { claimKey: 'path:ashlrai/phantom:docs/**', owner: 'dot-main', leaseMs: 600_000, leaseUntil: NOW + 600_000 } });
    expect(tokenOf(result)).toMatch(TOKEN_RE);
    const listed = listCoordination(root, NOW);
    expect(listed.source).toBe('available');
    expect(listed.claims).toHaveLength(1);
    expect(listed.claims[0]).toMatchObject({ origin: 'resource', key: 'path:ashlrai/phantom:docs/**', owner: 'dot-main', live: true });
  });

  it('refuses an overlapping live claim with the holder and never the token', () => {
    const root = tempDir('v2claim-');
    const first = acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    const token = tokenOf(first);
    const second = acquire('path:ashlrai/phantom:docs/**', 'other-seat', 600_000, 'op-2', root);
    expect(second).toEqual({ v: 2, status: 'conflict', holder: { owner: 'dot-main', claimKey: 'repo:ashlrai/phantom', leaseUntil: NOW + 600_000 } });
    expect(JSON.stringify(second)).not.toContain(token);
    // A different op id on the same key conflicts; the same op id retries cleanly.
    expect(acquire('repo:ashlrai/phantom', 'other-seat', 600_000, 'op-3', root)).toMatchObject({ status: 'conflict' });
    const retry = acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    expect(retry).toMatchObject({ status: 'acquired' });
    expect(tokenOf(retry)).not.toBe(token);
  });

  it('binds a retried operation id to its owner instead of replacing a live lease', () => {
    const root = tempDir('v2claim-');
    const token = tokenOf(acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root));
    // A different owner reusing the operation id conflicts with the live holder —
    // never a silent replacement that kills dot-main's fencing token.
    const stolen = acquire('repo:ashlrai/phantom', 'other-seat', 600_000, 'op-1', root);
    expect(stolen).toEqual({ v: 2, status: 'conflict', holder: { owner: 'dot-main', claimKey: 'repo:ashlrai/phantom', leaseUntil: NOW + 600_000 } });
    expect(JSON.stringify(stolen)).not.toContain(token);
    // The holder's token still works and the same owner retrying the id re-acquires.
    expect(renew('repo:ashlrai/phantom', token, 600_000, root, NOW))
      .toEqual({ v: 2, status: 'renewed', claim: { claimKey: 'repo:ashlrai/phantom', leaseUntil: NOW + 600_000 } });
    expect(acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root)).toMatchObject({ status: 'acquired' });
    // Once the lease expires the operation id is free for any owner to reuse.
    expect(acquire('repo:ashlrai/phantom', 'other-seat', 600_000, 'op-1', root, NOW + 600_001))
      .toMatchObject({ status: 'acquired', claim: { owner: 'other-seat' } });
  });

  it('refuses wildcard path claims that share a concrete path', () => {
    const root = tempDir('v2claim-');
    // '**/*.ts' and 'src/*.ts' both match src/x.ts; the literal-prefix rule missed this.
    expect(acquire('path:ashlrai/phantom:**/*.ts', 'dot-main', 600_000, 'op-1', root)).toMatchObject({ status: 'acquired' });
    const second = acquire('path:ashlrai/phantom:src/*.ts', 'other-seat', 600_000, 'op-2', root);
    expect(second).toMatchObject({ status: 'conflict', holder: { owner: 'dot-main', claimKey: 'path:ashlrai/phantom:**/*.ts' } });
    // Provably disjoint globs still coordinate independently.
    expect(acquire('path:ashlrai/phantom:docs/*.md', 'third-seat', 600_000, 'op-3', root)).toMatchObject({ status: 'acquired' });
  });

  it('conflicts with a live team claim whose concrete path covers the glob subtree', () => {
    const root = tempDir('v2claim-');
    // A team lease on path 'src' is a prefix claim — it covers 'src' and
    // everything beneath it — so a bus glob matching any of those paths must
    // conflict even though 'src/**' cannot match the bare 'src' string.
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW });
    expect(team.status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:src/**', 'bus-lane', 600_000, 'op-1', root))
      .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-lane' } });
    expect(acquire('path:ashlrai/phantom:**/*.ts', 'bus-lane', 600_000, 'op-2', root))
      .toMatchObject({ status: 'conflict' });
    // The reverse order conflicts the same way: the bus glob blocks the team claim.
    const root2 = tempDir('v2claim-');
    expect(acquire('path:ashlrai/phantom:src/**', 'bus-lane', 600_000, 'op-1', root2)).toMatchObject({ status: 'acquired' });
    expect(acquireCoordination({ root: root2, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-2',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW }).status).toBe('conflict');
    // Provably disjoint scopes still coordinate independently.
    const root3 = tempDir('v2claim-');
    expect(acquireCoordination({ root: root3, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-3',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW }).status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:docs/**', 'bus-lane', 600_000, 'op-1', root3)).toMatchObject({ status: 'acquired' });
    expect(acquire('path:ashlrai/phantom:src2/**', 'bus-lane', 600_000, 'op-2', root3)).toMatchObject({ status: 'acquired' });
  });

  it('conflicts with a live team claim whose wildcard path covers the glob subtree', () => {
    const root = tempDir('v2claim-');
    // A team lease on 'src/*/foo' is still a prefix claim — `*`/`?` are legal
    // filename characters — so a bus glob matching anything beneath it must
    // conflict even though the two bare globs' languages never intersect.
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src/*/foo' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-w1',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src/*/foo' }, now: NOW });
    expect(team.status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:src/*/foo/bar', 'bus-lane', 600_000, 'op-1', root))
      .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-lane' } });
    expect(acquire('path:ashlrai/phantom:src/*/foo/**', 'bus-lane', 600_000, 'op-2', root))
      .toMatchObject({ status: 'conflict' });
    // The reverse order conflicts the same way: the bus glob blocks the team claim.
    const root2 = tempDir('v2claim-');
    expect(acquire('path:ashlrai/phantom:src/*/foo/bar', 'bus-lane', 600_000, 'op-1', root2)).toMatchObject({ status: 'acquired' });
    expect(acquireCoordination({ root: root2, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src/*/foo' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-w2',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src/*/foo' }, now: NOW }).status).toBe('conflict');
    // Provably disjoint scopes still coordinate independently.
    const root3 = tempDir('v2claim-');
    expect(acquireCoordination({ root: root3, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src/*/foo' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-w3',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src/*/foo' }, now: NOW }).status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:docs/**', 'bus-lane', 600_000, 'op-1', root3)).toMatchObject({ status: 'acquired' });
    expect(acquire('path:ashlrai/phantom:src/*/bar/**', 'bus-lane', 600_000, 'op-2', root3)).toMatchObject({ status: 'acquired' });
  });

  it('conflicts across claim paths that differ only by dot or empty segments', () => {
    // 'src/./core' and 'src//core' name the same files as 'src/core', so a
    // team lease on either spelling is the same prefix claim — the overlap
    // check canonicalizes before comparing rather than missing the conflict.
    for (const [index, spelling] of ['src/./core', 'src//core'].entries()) {
      const root = tempDir('v2claim-');
      const team = acquireCoordination({ root, origin: 'team',
        key: teamClaimKey({ repo: 'ashlrai/phantom', path: spelling }), owner: 'agent:team-lane',
        leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: `team-ev-${index}`,
        teamTarget: { repo: 'ashlrai/phantom', path: spelling }, now: NOW });
      expect(team.status).toBe('acquired');
      expect(acquire('path:ashlrai/phantom:src/core/**', 'bus-lane', 600_000, `op-${index}`, root))
        .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-lane' } });
      expect(acquire('path:ashlrai/phantom:src/./core/x.ts', 'bus-lane', 600_000, `op-b-${index}`, root))
        .toMatchObject({ status: 'conflict' });
    }
    // Provably disjoint scopes still coordinate independently.
    const root2 = tempDir('v2claim-');
    expect(acquireCoordination({ root: root2, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src/./core' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-d1',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src/./core' }, now: NOW }).status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:src/./docs/**', 'bus-lane', 600_000, 'op-1', root2)).toMatchObject({ status: 'acquired' });
  });

  it('conflicts with a live team claim whose path canonicalizes to the repo root', () => {
    // '.', '/', './' and '//' normalize to an empty path — the same
    // whole-repo prefix scope claimsOverlap's `pa === ''` rule gives a team
    // claim — so every bus path glob in the repo must conflict.
    for (const [index, spelling] of ['.', '/', './', '//'].entries()) {
      const root = tempDir('v2claim-');
      const team = acquireCoordination({ root, origin: 'team',
        key: teamClaimKey({ repo: 'ashlrai/phantom', path: spelling }), owner: 'agent:team-lane',
        leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: `team-ev-r${index}`,
        teamTarget: { repo: 'ashlrai/phantom', path: spelling }, now: NOW });
      expect(team.status).toBe('acquired');
      expect(acquire('path:ashlrai/phantom:src/**', 'bus-lane', 600_000, `op-r${index}`, root))
        .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-lane' } });
      expect(acquire('path:ashlrai/phantom:docs/x.md', 'bus-lane', 600_000, `op-rb${index}`, root))
        .toMatchObject({ status: 'conflict' });
    }
    // The reverse order conflicts the same way: the bus glob blocks the team claim.
    const root2 = tempDir('v2claim-');
    expect(acquire('path:ashlrai/phantom:src/**', 'bus-lane', 600_000, 'op-1', root2)).toMatchObject({ status: 'acquired' });
    expect(acquireCoordination({ root: root2, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: '.' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-r9',
      teamTarget: { repo: 'ashlrai/phantom', path: '.' }, now: NOW }).status).toBe('conflict');
    // Provably disjoint scopes still coordinate independently.
    const root3 = tempDir('v2claim-');
    expect(acquireCoordination({ root: root3, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: '.' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-r10',
      teamTarget: { repo: 'ashlrai/phantom', path: '.' }, now: NOW }).status).toBe('acquired');
    expect(acquire('repo:ashlrai/other', 'bus-lane', 600_000, 'op-1', root3)).toMatchObject({ status: 'acquired' });
    expect(acquire('queue:RQ-OTHER', 'bus-lane', 600_000, 'op-2', root3)).toMatchObject({ status: 'acquired' });
  });

  it('errs toward conflict when a team claim path carries dot-dot segments', () => {
    // `..` cannot be resolved against the bus side — claim keys reject it —
    // so coverage is unprovable and the overlap check must conflict, never miss.
    const root = tempDir('v2claim-');
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'a/../b' }), owner: 'agent:team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-dd',
      teamTarget: { repo: 'ashlrai/phantom', path: 'a/../b' }, now: NOW });
    expect(team.status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:b/x', 'bus-lane', 600_000, 'op-1', root))
      .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-lane' } });
    expect(acquire('path:ashlrai/phantom:**', 'bus-lane', 600_000, 'op-2', root))
      .toMatchObject({ status: 'conflict' });
  });

  it('errs toward conflict between team leases when either path carries dot-dot segments', () => {
    // Team-vs-bus conflicts on `..` because pathsOverlap checks it before its
    // wildcard-free return; team-vs-team must reach the same verdict —
    // 'a/../b' vs 'x/y' is wildcard-free on both sides but its coverage is
    // unprovable, so the pair conflicts rather than slipping through as
    // disjoint.
    const teamLease = (root: string, path: string, owner: string, sourceId: string) =>
      acquireCoordination({ root, origin: 'team',
        key: teamClaimKey({ repo: 'ashlrai/phantom', path }), owner,
        leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId,
        teamTarget: { repo: 'ashlrai/phantom', path }, now: NOW });
    const root = tempDir('v2claim-');
    expect(teamLease(root, 'a/../b', 'agent:team-a', 'team-ev-dd1').status).toBe('acquired');
    expect(teamLease(root, 'x/y', 'agent:team-b', 'team-ev-dd2'))
      .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-a' } });
    // The reverse order conflicts the same way.
    const root2 = tempDir('v2claim-');
    expect(teamLease(root2, 'x/y', 'agent:team-b', 'team-ev-dd3').status).toBe('acquired');
    expect(teamLease(root2, 'a/../b', 'agent:team-a', 'team-ev-dd4').status).toBe('conflict');
    // `..` on either side errs toward conflict — wildcard-free or not.
    const root3 = tempDir('v2claim-');
    expect(teamLease(root3, 'a/../b', 'agent:team-a', 'team-ev-dd5').status).toBe('acquired');
    expect(teamLease(root3, 'x/../y', 'agent:team-b', 'team-ev-dd6').status).toBe('conflict');
    expect(teamLease(root3, 'x/*', 'agent:team-c', 'team-ev-dd7').status).toBe('conflict');
    // Provably disjoint wildcard-free paths still coordinate independently.
    const root4 = tempDir('v2claim-');
    expect(teamLease(root4, 'docs/a.md', 'agent:team-a', 'team-ev-dd8').status).toBe('acquired');
    expect(teamLease(root4, 'src/b.ts', 'agent:team-b', 'team-ev-dd9').status).toBe('acquired');
  });

  it('conflicts between team leases whose wildcard path scopes intersect', () => {
    // A team path is a prefix claim read as a glob on top — the same scope
    // rule the table applies team-vs-bus — so two team leases must reach the
    // verdict the bus side already reaches: `src/*` covers `src/foo` and
    // everything beneath it, including `src/foo/bar`.
    const teamLease = (root: string, path: string, owner: string, sourceId: string, branch?: string) =>
      acquireCoordination({ root, origin: 'team',
        key: teamClaimKey({ repo: 'ashlrai/phantom', ...(branch ? { branch } : {}), path }), owner,
        leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId,
        teamTarget: { repo: 'ashlrai/phantom', ...(branch ? { branch } : {}), path }, now: NOW });
    const root = tempDir('v2claim-');
    expect(teamLease(root, 'src/*', 'agent:team-a', 'team-ev-wa').status).toBe('acquired');
    expect(teamLease(root, 'src/foo/bar', 'agent:team-b', 'team-ev-wb'))
      .toMatchObject({ status: 'conflict', holder: { owner: 'agent:team-a' } });
    // The reverse order conflicts the same way.
    const root2 = tempDir('v2claim-');
    expect(teamLease(root2, 'src/foo/bar', 'agent:team-b', 'team-ev-wc').status).toBe('acquired');
    expect(teamLease(root2, 'src/*', 'agent:team-a', 'team-ev-wd').status).toBe('conflict');
    // Two wildcard leases intersect through glob scope, not literal prefix:
    // `src/*/foo` covers `src/x/foo` and its subtree.
    const root3 = tempDir('v2claim-');
    expect(teamLease(root3, 'src/*/foo', 'agent:team-a', 'team-ev-we').status).toBe('acquired');
    expect(teamLease(root3, 'src/x/foo/bar', 'agent:team-b', 'team-ev-wf').status).toBe('conflict');
    // Provably disjoint scopes still coordinate independently.
    const root4 = tempDir('v2claim-');
    expect(teamLease(root4, 'src/*', 'agent:team-a', 'team-ev-wg').status).toBe('acquired');
    expect(teamLease(root4, 'docs/**', 'agent:team-b', 'team-ev-wh').status).toBe('acquired');
    expect(teamLease(root4, 'src2/*', 'agent:team-c', 'team-ev-wi').status).toBe('acquired');
    // Branch narrowing still applies before path scopes are compared.
    const root5 = tempDir('v2claim-');
    expect(teamLease(root5, 'src/*', 'agent:team-a', 'team-ev-wj', 'main').status).toBe('acquired');
    expect(teamLease(root5, 'src/foo/bar', 'agent:team-b', 'team-ev-wk', 'dev').status).toBe('acquired');
    expect(teamLease(root5, 'src/foo/bar', 'agent:team-c', 'team-ev-wl', 'main').status).toBe('conflict');
    // The same owner's team leases stay exempt — soft coordination never
    // self-conflicts, wildcard scopes included.
    const root6 = tempDir('v2claim-');
    expect(teamLease(root6, 'src/*', 'agent:team-a', 'team-ev-wm').status).toBe('acquired');
    expect(teamLease(root6, 'src/foo/bar', 'agent:team-a', 'team-ev-wn').status).toBe('acquired');
  });

  it('exempts same-owner team leases in both acquisition orders', () => {
    // A team lease is the soft coordination class: the same owner's other
    // claims never block it and it never blocks the same owner's claims.
    // Resource claim first — the team lease still acquires beside it.
    const root = tempDir('v2claim-');
    expect(acquire('path:ashlrai/phantom:src/x', 'alice', 600_000, 'op-1', root)).toMatchObject({ status: 'acquired' });
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'alice',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW }).status).toBe('acquired');
    // The reverse order must agree — before the fix this answered conflict
    // naming the owner's own team lease as the holder.
    const root2 = tempDir('v2claim-');
    expect(acquireCoordination({ root: root2, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'alice',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-2',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW }).status).toBe('acquired');
    expect(acquire('path:ashlrai/phantom:src/x', 'alice', 600_000, 'op-1', root2)).toMatchObject({ status: 'acquired' });
    // Mutual exclusion across principals is untouched: a different owner's
    // claim still conflicts with the live team lease.
    expect(acquire('path:ashlrai/phantom:src/x', 'bob', 600_000, 'op-2', root2))
      .toMatchObject({ status: 'conflict', holder: { owner: 'alice' } });
  });

  it('lets non-overlapping keys coexist across claim forms', () => {
    const root = tempDir('v2claim-');
    expect(acquire('repo:ashlrai/phantom', 'a', 600_000, 'op-1', root)).toMatchObject({ status: 'acquired' });
    expect(acquire('queue:RQ-OTHER', 'b', 600_000, 'op-2', root)).toMatchObject({ status: 'acquired' });
    expect(acquire('pr:ashlrai/phantom#12', 'c', 600_000, 'op-3', root)).toMatchObject({ status: 'acquired' });
  });

  it('renews, rejects wrong tokens, and frees expired claims', () => {
    const root = tempDir('v2claim-');
    const key = 'queue:RQ-V2-1';
    const token = tokenOf(acquire(key, 'dot-main', 1_000, 'op-1', root));
    expect(renew(key, token, 1_000, root, NOW + 500)).toEqual({ v: 2, status: 'renewed', claim: { claimKey: key, leaseUntil: NOW + 1_500 } });
    expect(renew(key, 'f'.repeat(64), 1_000, root, NOW + 500)).toEqual({ v: 2, status: 'mismatched-token' });
    // A renewal longer than the acquired lease is refused by the store.
    expect(renew(key, token, 2_000, root, NOW + 500)).toEqual({ v: 2, status: 'invalid' });
    expect(release(key, token, 'released', root, NOW + 1_500)).toEqual({ v: 2, status: 'expired' });
    // Expired claims are free: a new owner can acquire the same key.
    const again = acquire(key, 'other-seat', 1_000, 'op-2', root, NOW + 1_500);
    expect(again).toMatchObject({ status: 'acquired', claim: { owner: 'other-seat' } });
    expect(release(key, tokenOf(again), 'completed', root, NOW + 1_600)).toEqual({ v: 2, status: 'completed', claimKey: key });
    expect(release(key, 'e'.repeat(64), 'released', root, NOW + 1_600)).toEqual({ v: 2, status: 'lost' });
  });

  it('rejects malformed claim and release bodies as invalid', () => {
    const root = tempDir('v2claim-');
    for (const body of [
      { kind: 'work.claim', op: 'acquire', claimKey: 'bogus', owner: 'a', leaseMs: 1 },
      { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', owner: 'a', leaseMs: 0 },
      { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', owner: 'a', leaseMs: 3_600_001 },
      { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', leaseMs: 1 },
      { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', owner: 'a', leaseMs: 1, extra: 1 },
      { kind: 'work.claim', op: 'bogus', claimKey: 'queue:Q', owner: 'a', leaseMs: 1 },
      { kind: 'work.claim', op: 'renew', claimKey: 'queue:Q', token: 'not-hex', leaseMs: 1 },
      { kind: 'work.release', claimKey: 'queue:Q', token: 'a'.repeat(64), outcome: 'bogus' },
      { kind: 'work.release', claimKey: 'queue:Q', token: 'a'.repeat(64) },
    ]) {
      expect(executeBusClaimBody(body, 'op-bad', { root, now: NOW })).toEqual({ v: 2, status: 'invalid' });
    }
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });
});

describe('claim origin scoping', () => {
  it('keeps v2 renew and release verbs off message-origin queue claims', () => {
    const root = tempDir('v2claim-origin-');
    // A message claim dual-writes a `queue:<envelope-id>` coordination row
    // beside its own journal; the v2 verbs manage resource claims only, so
    // aimed at that key they answer lost and the row stays untouched —
    // settling it here would leave the journal lease live and report drift.
    const message = acquireCoordination({ root, origin: 'message', key: 'queue:env-1',
      owner: 'agent:atlas', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-1:1:123', now: NOW });
    expect(message.status).toBe('acquired');
    if (message.status !== 'acquired' || !message.token) throw new Error('expected acquired');
    expect(renew('queue:env-1', message.token, 600_000, root, NOW)).toEqual({ v: 2, status: 'lost' });
    expect(release('queue:env-1', message.token, 'released', root, NOW)).toEqual({ v: 2, status: 'lost' });
    expect(release('queue:env-1', message.token, 'completed', root, NOW)).toEqual({ v: 2, status: 'lost' });
    expect(listCoordination(root, NOW).claims.find(claim => claim.key === 'queue:env-1'))
      .toMatchObject({ origin: 'message', owner: 'agent:atlas', live: true, leaseUntil: NOW + 600_000 });
    // The owning path still settles the same row.
    expect(settleCoordination({ root, origin: 'message', key: 'queue:env-1',
      token: message.token, outcome: 'released', now: NOW }).status).toBe('released');
  });

  it('keeps v2 verbs off board leases that share the queue key form', () => {
    const root = tempDir('v2claim-origin-');
    // A board lease on an item id that parses as a queue claim key lands as
    // origin 'board' under the same `queue:` spelling a v2 claim uses.
    const board = upsertBoardLease({ root, sourceId: 'item-7', owner: 'peer-1',
      leaseUntil: NOW + 600_000, now: NOW });
    expect(board.status).toBe('acquired');
    if (board.status !== 'acquired' || !board.token) throw new Error('expected acquired');
    expect(listCoordination(root, NOW).claims[0]).toMatchObject({ origin: 'board', key: 'queue:item-7', live: true });
    expect(renew('queue:item-7', board.token, 600_000, root, NOW)).toEqual({ v: 2, status: 'lost' });
    expect(release('queue:item-7', board.token, 'released', root, NOW)).toEqual({ v: 2, status: 'lost' });
    expect(listCoordination(root, NOW).claims[0]).toMatchObject({ origin: 'board', live: true });
  });

  it('scopes releaseLiveClaimByOwner to the caller\'s own claim class', () => {
    const root = tempDir('v2claim-origin-');
    const message = acquireCoordination({ root, origin: 'message', key: 'queue:env-2',
      owner: 'agent:atlas', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-2:1:124', now: NOW });
    expect(message.status).toBe('acquired');
    // A resource-class release by the same owner label cannot splice the
    // message row — its journal would stay live and drift forever.
    expect(releaseLiveClaimByOwner({ root, origin: 'resource', key: 'queue:env-2',
      owner: 'agent:atlas', now: NOW }).status).toBe('lost');
    expect(listCoordination(root, NOW).claims[0]).toMatchObject({ origin: 'message', live: true });
    expect(releaseLiveClaimByOwner({ root, origin: 'message', key: 'queue:env-2',
      owner: 'agent:atlas', now: NOW }).status).toBe('released');
    // A resource row answers the same way in reverse.
    const resource = acquireCoordination({ root, origin: 'resource', key: 'repo:a/b',
      owner: 'lane-1', leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 's-1', now: NOW });
    expect(resource.status).toBe('acquired');
    expect(releaseLiveClaimByOwner({ root, origin: 'message', key: 'repo:a/b',
      owner: 'lane-1', now: NOW }).status).toBe('lost');
    expect(releaseLiveClaimByOwner({ root, origin: 'resource', key: 'repo:a/b',
      owner: 'lane-1', now: NOW }).status).toBe('released');
  });

  it('addresses each same-key team lease by its fencing token', () => {
    const root = tempDir('v2claim-teamdup-');
    const key = teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' });
    const teamTarget = { repo: 'ashlrai/phantom', path: 'src' };
    // The same-owner team exemption admits several live leases on one key,
    // each operation id its own row and fencing token.
    const lease = (sourceId: string) => acquireCoordination({ root, origin: 'team', key,
      owner: 'agent:seat', leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId,
      teamTarget, now: NOW });
    const first = lease('team-ev-1'), second = lease('team-ev-2');
    expect(first.status).toBe('acquired');
    expect(second.status).toBe('acquired');
    const firstToken = first.status === 'acquired' ? first.token! : '';
    const secondToken = second.status === 'acquired' ? second.token! : '';
    // Store order cannot pick the lease: the second row's token renews and
    // settles its own claim while the first stays live and addressable.
    expect(renewCoordination({ root, origin: 'team', key, token: secondToken,
      leaseUntil: NOW + 500_000, now: NOW }))
      .toEqual({ status: 'renewed', leaseUntil: NOW + 500_000 });
    expect(settleCoordination({ root, origin: 'team', key, token: firstToken,
      outcome: 'released', now: NOW }).status).toBe('released');
    const remaining = listCoordination(root, NOW).claims
      .filter(claim => claim.origin === 'team' && claim.key === key);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ sourceId: 'team-ev-2', live: true, leaseUntil: NOW + 500_000 });
    // A token no live row holds still answers mismatched-token, and the
    // surviving lease's own token still settles it.
    expect(settleCoordination({ root, origin: 'team', key, token: 'f'.repeat(64),
      outcome: 'released', now: NOW }).status).toBe('mismatched-token');
    expect(settleCoordination({ root, origin: 'team', key, token: secondToken,
      outcome: 'completed', now: NOW }).status).toBe('completed');
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('answers mismatched-token for a wrong token on a lapsed claim, one row or several', () => {
    const key = teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' });
    const teamTarget = { repo: 'ashlrai/phantom', path: 'src' };
    const seed = (root: string, sourceIds: string[]) => {
      for (const sourceId of sourceIds) {
        expect(acquireCoordination({ root, origin: 'team', key, owner: 'agent:seat',
          leaseMs: 1_000, leaseUntil: NOW + 1_000, sourceId, teamTarget, now: NOW }).status).toBe('acquired');
      }
    };
    const wrong = 'f'.repeat(64);
    const lapsed = NOW + 2_000;
    // One lapsed row: the token must select before liveness answers, exactly
    // like the multi-row path — a wrong token never learns the lease expired.
    const single = tempDir('v2claim-lapsed-');
    seed(single, ['team-ev-one']);
    expect(settleCoordination({ root: single, origin: 'team', key, token: wrong,
      outcome: 'released', now: lapsed }).status).toBe('mismatched-token');
    // Several lapsed rows on the same key answer identically.
    const multi = tempDir('v2claim-lapsed-');
    seed(multi, ['team-ev-two', 'team-ev-three']);
    expect(settleCoordination({ root: multi, origin: 'team', key, token: wrong,
      outcome: 'released', now: lapsed }).status).toBe('mismatched-token');
    // A token that does name a row still reads its lapse honestly — here on
    // the renew path, whose leaseUntil bound check runs after the address.
    const held = tempDir('v2claim-lapsed-');
    const lease = acquireCoordination({ root: held, origin: 'team', key,
      owner: 'agent:seat', leaseMs: 1_000, leaseUntil: NOW + 1_000,
      sourceId: 'team-ev-four', teamTarget, now: NOW });
    expect(lease.status).toBe('acquired');
    const realToken = lease.status === 'acquired' ? lease.token! : '';
    expect(renewCoordination({ root: held, origin: 'team', key, token: realToken,
      leaseUntil: lapsed + 1_000, now: lapsed }).status).toBe('expired');
  });
});

describe('listBusClaims', () => {
  it('reports a verified-empty store as missing, then lists live claims without tokens', () => {
    const root = tempDir('v2claim-list-');
    expect(listBusClaims({ root, now: NOW })).toEqual({ status: 'ok', source: 'missing', claims: [], asOf: new Date(NOW).toISOString() });
    const token = tokenOf(acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root));
    const listed = listBusClaims({ root, now: NOW });
    expect(listed.status).toBe('ok');
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.source).toBe('available');
    expect(listed.claims).toHaveLength(1);
    expect(listed.claims[0]).toMatchObject({ origin: 'resource', key: 'repo:ashlrai/phantom', owner: 'dot-main', live: true });
    expect(JSON.stringify(listed)).not.toContain(token);
    // Expired leases are not holds; the store stays readable.
    expect(listBusClaims({ root, now: NOW + 600_001 })).toMatchObject({ status: 'ok', source: 'available', claims: [] });
  });

  it('narrows to claims that would block an acquire of the given key', () => {
    const root = tempDir('v2claim-list-');
    acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    acquire('queue:RQ-OTHER', 'other-seat', 600_000, 'op-2', root);
    const blocked = listBusClaims({ root, now: NOW, key: 'path:ashlrai/phantom:src/**' });
    expect(blocked).toMatchObject({ status: 'ok' });
    if (blocked.status !== 'ok') throw new Error('expected ok');
    expect(blocked.claims.map(row => row.key)).toEqual(['repo:ashlrai/phantom']);
    expect(listBusClaims({ root, now: NOW, key: 'queue:RQ-FREE' })).toMatchObject({ status: 'ok', claims: [] });
    // Repo claims do not cover PRs; a pr claim blocks only its own number.
    expect(listBusClaims({ root, now: NOW, key: 'pr:ashlrai/phantom#7' })).toMatchObject({ status: 'ok', claims: [] });
    acquire('pr:ashlrai/phantom#7', 'pr-seat', 600_000, 'op-3', root);
    expect(listBusClaims({ root, now: NOW, key: 'pr:ashlrai/phantom#7' })).toMatchObject({ status: 'ok', claims: [{ key: 'pr:ashlrai/phantom#7' }] });
    expect(listBusClaims({ root, now: NOW, key: 'pr:ashlrai/phantom#8' })).toMatchObject({ status: 'ok', claims: [] });
    // A malformed key is invalid, never a silent empty list.
    expect(listBusClaims({ root, now: NOW, key: 'bogus' })).toMatchObject({ status: 'invalid' });
  });

  it('keeps an unreadable table unavailable rather than zero', () => {
    const root = tempDir('v2claim-list-');
    acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    writeFileSync(join(root, 'coordination', 'claims.json'), 'invalid JSON');
    expect(listBusClaims({ root, now: NOW })).toEqual({ status: 'unavailable', asOf: new Date(NOW).toISOString() });
    expect(listBusClaims({ root, now: NOW, key: 'repo:ashlrai/phantom' })).toMatchObject({ status: 'unavailable' });
    expect(listBusClaims({ root, now: NOW, owner: 'dot-main' })).toMatchObject({ status: 'unavailable' });
  });

  it('filters live claims by owner, resolving every label of one identity', () => {
    const root = tempDir('v2claim-list-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    acquire('repo:ashlrai/phantom', 'atlas', 600_000, 'op-1', root);
    acquire('queue:RQ-A', 'agent:atlas', 600_000, 'op-2', root);
    acquire('pr:ashlrai/phantom#3', 'lane-atlas', 600_000, 'op-3', root);
    acquire('queue:RQ-B', 'unregistered', 600_000, 'op-4', root);

    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusClaims({ root, now: NOW, owner: ref });
      expect(listed).toMatchObject({ status: 'ok', source: 'available',
        owner: { ref, identity: atlasId, registry: 'available' } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.claims.map(row => row.owner).sort()).toEqual(['agent:atlas', 'atlas', 'lane-atlas']);
    }
    // An unregistered ref falls back to the exact owner label, and says so.
    const labelOnly = listBusClaims({ root, now: NOW, owner: 'unregistered' });
    expect(labelOnly).toMatchObject({ status: 'ok',
      owner: { ref: 'unregistered', identity: null, registry: 'available' } });
    if (labelOnly.status !== 'ok') throw new Error('expected ok');
    expect(labelOnly.claims.map(row => row.owner)).toEqual(['unregistered']);
    // Owner and key filters compose; a missing store stays an honest empty list.
    expect(listBusClaims({ root, now: NOW, owner: 'atlas', key: 'repo:ashlrai/phantom' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'repo:ashlrai/phantom' }] });
    expect(listBusClaims({ root, now: NOW, owner: 'atlas', key: 'queue:RQ-FREE' }))
      .toMatchObject({ status: 'ok', claims: [] });
    expect(listBusClaims({ root: tempDir('v2claim-list-'), now: NOW, owner: 'atlas' }))
      .toMatchObject({ status: 'ok', source: 'missing', claims: [],
        owner: { ref: 'atlas', identity: null, registry: 'missing' } });
    // A malformed owner is invalid, never a silent empty list.
    expect(listBusClaims({ root, now: NOW, owner: 'bad owner' })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, owner: '' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact owner label when the registry is unreadable', () => {
    const root = tempDir('v2claim-list-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    acquire('repo:ashlrai/phantom', 'atlas', 600_000, 'op-1', root);
    acquire('queue:RQ-A', 'agent:atlas', 600_000, 'op-2', root);
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    const listed = listBusClaims({ root, now: NOW, owner: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      owner: { ref: 'atlas', identity: null, registry: 'unavailable' } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims.map(row => row.owner)).toEqual(['atlas']);
  });

  it('joins each claim with the announced feed jobs its keys block when jobs is set', () => {
    const root = tempDir('v2claim-jobs-');
    const post = { kind: 'work.post', jobId: 'RQ-JOB', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-JOB', 'path:a/b:docs/**'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-1', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-JOB', 'worker-1', 600_000, 'op-1', root);
    acquire('repo:other/repo', 'worker-2', 600_000, 'op-2', root);

    const listed = listBusClaims({ root, now: NOW, jobs: true });
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'ok' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    const byKey = new Map(listed.claims.map(row => [row.key, row]));
    // The queue claim overlaps the job's queue key; the unrelated repo claim blocks nothing.
    // The blocked job carries the retained post/status receipt citations.
    expect(byKey.get('queue:RQ-JOB')?.jobs).toEqual([{ id: 'RQ-JOB', owner: 'agent-1', status: 'queued', title: 'T',
      postId: 'w-post-1', statusId: null }]);
    expect(byKey.get('repo:other/repo')?.jobs).toEqual([]);
    // Without jobs the same claims carry no feed join and no feed state.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.claims.every(row => row.jobs === undefined)).toBe(true);
  });

  it('leaves jobs absent and reports the feed state when the feed cannot be read', () => {
    const root = tempDir('v2claim-jobs-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-2', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-JOB', 'worker-1', 600_000, 'op-1', root);

    const listed = listBusClaims({ root, now: NOW, jobs: true });
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // Claims still list; blocked work stays unknown rather than an empty list.
    expect(listed.claims).toHaveLength(1);
    expect(listed.claims[0]?.jobs).toBeUndefined();
  });

  it('narrows live claims to the ones blocking the named feed job', () => {
    const root = tempDir('v2claim-job-');
    const post = { kind: 'work.post', jobId: 'RQ-JOB', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-JOB', 'path:a/b:docs/**'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-j', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-JOB', 'worker-1', 600_000, 'op-1', root);
    acquire('path:a/b:docs/guide.md', 'worker-2', 600_000, 'op-2', root);
    acquire('repo:other/repo', 'worker-3', 600_000, 'op-3', root);

    const listed = listBusClaims({ root, now: NOW, job: 'RQ-JOB' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'ok',
      job: { id: 'RQ-JOB', announced: true, claimKeys: 2 } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // Both declared keys are covered: the queue claim matches the queue key
    // and the path claim overlaps the path key; the unrelated repo claim is out.
    expect(listed.claims.map(row => row.key).sort())
      .toEqual(['path:a/b:docs/guide.md', 'queue:RQ-JOB']);
    // --job composes with --jobs: the filtered claims still carry the feed join.
    const joined = listBusClaims({ root, now: NOW, job: 'RQ-JOB', jobs: true });
    if (joined.status !== 'ok') throw new Error('expected ok');
    expect(joined.claims.map(row => row.jobs?.map(job => job.id))).toEqual([['RQ-JOB'], ['RQ-JOB']]);
    // And with the other row filters.
    expect(listBusClaims({ root, now: NOW, job: 'RQ-JOB', owner: 'worker-1' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:RQ-JOB' }] });
    expect(listBusClaims({ root, now: NOW, job: 'RQ-JOB', key: 'queue:RQ-JOB' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:RQ-JOB' }] });
    expect(listBusClaims({ root, now: NOW, job: 'RQ-JOB', origin: 'message' }))
      .toMatchObject({ status: 'ok', claims: [] });
  });

  it('reports the feed scan\'s damaged-row coverage as feedSkipped', () => {
    const root = tempDir('v2claim-skipped-');
    const post = { kind: 'work.post', jobId: 'RQ-JOB', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-JOB'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-s', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    // A second retained row the tolerant scan must skip — valid JSON, valid
    // snapshot header, one damaged envelope.
    expect(appendBusInbox({ id: 'w-note-s', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'hi' } }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-JOB', 'worker-1', 600_000, 'op-1', root);
    damageBusInboxRow(root, 1);

    // Both feed-serving filters carry the verified count: a skipped row
    // could have been the job's work.post or a status that moved it.
    expect(listBusClaims({ root, now: NOW, jobs: true }))
      .toMatchObject({ status: 'ok', feed: 'ok', feedSkipped: 1 });
    expect(listBusClaims({ root, now: NOW, job: 'RQ-JOB' }))
      .toMatchObject({ status: 'ok', feed: 'ok', feedSkipped: 1,
        job: { id: 'RQ-JOB', announced: true, claimKeys: 1 } });
    // Without a feed read no coverage was proven — the field stays absent,
    // never an invented zero.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.feedSkipped).toBeUndefined();
    // A clean scan proves a verified zero, still reported.
    const clean = tempDir('v2claim-clean-');
    expect(listBusClaims({ root: clean, now: NOW, jobs: true }))
      .toMatchObject({ status: 'ok', feed: 'ok', feedSkipped: 0 });
  });

  it('reports an unannounced job as a proven-empty list', () => {
    const root = tempDir('v2claim-job-');
    const post = { kind: 'work.post', jobId: 'RQ-JOB', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-JOB'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-j2', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-JOB', 'worker-1', 600_000, 'op-1', root);

    const listed = listBusClaims({ root, now: NOW, job: 'RQ-MISSING' });
    // The feed reads ok but announces no such job — nothing declared a scope
    // a claim could block, so the empty list is proven, not a guess.
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'ok', claims: [],
      job: { id: 'RQ-MISSING', announced: false, claimKeys: 0 } });
  });

  it('answers unavailable when the feed cannot resolve the job scope', () => {
    const root = tempDir('v2claim-jobbad-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // Claims remain listed, so the job-scoped view is unknown — never an
    // unfiltered list or an invented empty one.
    expect(listBusClaims({ root, now: NOW, job: 'RQ-BAD' }))
      .toMatchObject({ status: 'unavailable', feed: 'refused' });

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-jobempty-');
    expect(appendBusInbox({ id: 'w-post-bad2', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, job: 'RQ-BAD' });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.job).toBeUndefined();
  });

  it('keeps only live claims blocking a diverged feed job under diverged', () => {
    const root = tempDir('v2claim-diverged-');
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const result = (jobId: string, claimKey: string, outcome: 'complete' | 'failed') =>
      ({ kind: 'work.result', jobId, claimKey,
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root, now: () => at });
    // RQ-DIV's complete result lands after its announcement — the
    // reported-done-but-unreconciled verdict; RQ-OK never reports and
    // RQ-DONE already reconciled its result into a terminal status.
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV', 'path:a/b:docs/**']), NOW).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), NOW).status).toBe('posted');
    expect(append('w-post-done', post('RQ-DONE', ['queue:RQ-DONE']), NOW).status).toBe('posted');
    expect(append('w-status-done', { kind: 'work.status', jobId: 'RQ-DONE', status: 'done' }, NOW + 30_000).status).toBe('posted');
    expect(append('w-result-div', result('RQ-DIV', 'queue:RQ-DIV', 'complete'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-done', result('RQ-DONE', 'queue:RQ-DONE', 'complete'), NOW + 60_000).status).toBe('posted');
    acquire('queue:RQ-DIV', 'worker-1', 600_000, 'op-1', root);
    acquire('path:a/b:docs/guide.md', 'worker-2', 600_000, 'op-2', root);
    acquire('queue:RQ-OK', 'worker-3', 600_000, 'op-3', root);
    acquire('queue:RQ-DONE', 'worker-4', 600_000, 'op-4', root);
    acquire('repo:other/repo', 'worker-5', 600_000, 'op-5', root);

    const listed = listBusClaims({ root, now: NOW, diverged: true });
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'ok', divergedJobs: 1 });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // Only claims overlapping a diverged job's declared keys survive: the
    // queue claim matches queue:RQ-DIV and the path claim overlaps
    // path:a/b:docs/**; RQ-OK never diverged, RQ-DONE reconciled and the
    // unrelated repo claim blocks nothing.
    expect(listed.claims.map(row => row.key).sort())
      .toEqual(['path:a/b:docs/guide.md', 'queue:RQ-DIV']);
    // Without diverged the same claims carry no feed read at all.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.divergedJobs).toBeUndefined();
    expect(plain.claims).toHaveLength(5);
    // --diverged composes with --job conjunctively: the named job must be
    // diverged too, so RQ-OK's own claim drops out while RQ-DIV's stay.
    expect(listBusClaims({ root, now: NOW, diverged: true, job: 'RQ-OK' }))
      .toMatchObject({ status: 'ok', claims: [], divergedJobs: 1,
        job: { id: 'RQ-OK', announced: true, claimKeys: 1 } });
    const scoped = listBusClaims({ root, now: NOW, diverged: true, job: 'RQ-DIV' });
    expect(scoped).toMatchObject({ status: 'ok', divergedJobs: 1,
      job: { id: 'RQ-DIV', announced: true, claimKeys: 2 } });
    if (scoped.status !== 'ok') throw new Error('expected ok');
    expect(scoped.claims.map(row => row.key).sort())
      .toEqual(['path:a/b:docs/guide.md', 'queue:RQ-DIV']);
  });

  it('reports a proven-empty diverged list when no feed job diverged', () => {
    const root = tempDir('v2claim-diverged-');
    const post = { kind: 'work.post', jobId: 'RQ-OK', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-OK'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-ok2', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-OK', 'worker-1', 600_000, 'op-1', root);

    // The feed reads ok and flags zero diverged jobs — no announced job
    // carries the pending-reconciliation verdict, so the empty list is
    // proven and divergedJobs says why.
    expect(listBusClaims({ root, now: NOW, diverged: true }))
      .toMatchObject({ status: 'ok', source: 'available', feed: 'ok', claims: [], divergedJobs: 0 });
  });

  it('answers unavailable under diverged when the feed cannot complete', () => {
    const root = tempDir('v2claim-diverged-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad3', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // The diverged job set is as unknown as the named job's scope — never
    // an unfiltered list or an invented empty one.
    expect(listBusClaims({ root, now: NOW, diverged: true }))
      .toMatchObject({ status: 'unavailable', feed: 'refused' });

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-diverged-');
    expect(appendBusInbox({ id: 'w-post-bad4', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, diverged: true });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.divergedJobs).toBeUndefined();
  });

  it('keeps only live claims blocking a feed job whose newest result reports the outcome', () => {
    const root = tempDir('v2claim-result-');
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const result = (jobId: string, claimKey: string, outcome: 'reserved' | 'admitted' | 'complete' | 'failed') =>
      ({ kind: 'work.result', jobId, claimKey,
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root, now: () => at });
    // RQ-DIV and RQ-DONE both end on a complete newest result — one still
    // open (also diverged), one reconciled into a terminal status — and the
    // outcome match is status-blind, so both count. RQ-FLIP's newest result
    // is the later failed receipt, so only --result failed names it; RQ-OK
    // never reports an outcome at all.
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV', 'path:a/b:docs/**']), NOW).status).toBe('posted');
    expect(append('w-post-done', post('RQ-DONE', ['queue:RQ-DONE']), NOW).status).toBe('posted');
    expect(append('w-post-flip', post('RQ-FLIP', ['queue:RQ-FLIP']), NOW).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), NOW).status).toBe('posted');
    expect(append('w-status-done', { kind: 'work.status', jobId: 'RQ-DONE', status: 'done' }, NOW + 30_000).status).toBe('posted');
    expect(append('w-result-div', result('RQ-DIV', 'queue:RQ-DIV', 'complete'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-done', result('RQ-DONE', 'queue:RQ-DONE', 'complete'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-flip-ok', result('RQ-FLIP', 'queue:RQ-FLIP', 'complete'), NOW + 60_000).status).toBe('posted');
    expect(append('w-result-flip-bad', result('RQ-FLIP', 'queue:RQ-FLIP', 'failed'), NOW + 90_000).status).toBe('posted');
    acquire('queue:RQ-DIV', 'worker-1', 600_000, 'op-1', root);
    acquire('path:a/b:docs/guide.md', 'worker-2', 600_000, 'op-2', root);
    acquire('queue:RQ-DONE', 'worker-3', 600_000, 'op-3', root);
    acquire('queue:RQ-FLIP', 'worker-4', 600_000, 'op-4', root);
    acquire('queue:RQ-OK', 'worker-5', 600_000, 'op-5', root);
    acquire('repo:other/repo', 'worker-6', 600_000, 'op-6', root);

    const listed = listBusClaims({ root, now: NOW, result: 'complete' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available', feed: 'ok', resultJobs: 2 });
    if (listed.status !== 'ok') throw new Error('expected ok');
    // Only claims overlapping a complete-outcome job's declared keys
    // survive: RQ-DIV's queue and path claims and RQ-DONE's reconciled one.
    // RQ-FLIP's newest result failed, RQ-OK never reported and the
    // unrelated repo claim blocks nothing.
    expect(listed.claims.map(row => row.key).sort())
      .toEqual(['path:a/b:docs/guide.md', 'queue:RQ-DIV', 'queue:RQ-DONE']);
    // The same claims carry no feed read at all without the filter.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.resultJobs).toBeUndefined();
    expect(plain.claims).toHaveLength(6);
    // --result reads the newest citation, so the flipped job answers only
    // under its latest outcome.
    const failed = listBusClaims({ root, now: NOW, result: 'failed' });
    expect(failed).toMatchObject({ status: 'ok', feed: 'ok', resultJobs: 1 });
    if (failed.status !== 'ok') throw new Error('expected ok');
    expect(failed.claims.map(row => row.key)).toEqual(['queue:RQ-FLIP']);
    // --result composes with --job conjunctively: the named job's claims
    // must also sit under the outcome scope.
    expect(listBusClaims({ root, now: NOW, result: 'complete', job: 'RQ-DIV' }))
      .toMatchObject({ status: 'ok', resultJobs: 2,
        job: { id: 'RQ-DIV', announced: true, claimKeys: 2 } });
    expect(listBusClaims({ root, now: NOW, result: 'complete', job: 'RQ-OK' }))
      .toMatchObject({ status: 'ok', claims: [], resultJobs: 2,
        job: { id: 'RQ-OK', announced: true, claimKeys: 1 } });
    // And with --diverged: a claim must overlap both scopes, so RQ-DONE's
    // reconciled claim and RQ-FLIP's failed-only claim drop out together.
    const both = listBusClaims({ root, now: NOW, result: 'complete', diverged: true });
    expect(both).toMatchObject({ status: 'ok', resultJobs: 2, divergedJobs: 2 });
    if (both.status !== 'ok') throw new Error('expected ok');
    expect(both.claims.map(row => row.key).sort())
      .toEqual(['path:a/b:docs/guide.md', 'queue:RQ-DIV']);
  });

  it('rejects a malformed result outcome on claim list', () => {
    const root = tempDir('v2claim-result-');
    expect(listBusClaims({ root, now: NOW, result: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, result: 'DONE' as never })).toMatchObject({ status: 'invalid' });
  });

  it('reports a proven-empty result list when no feed job carries the outcome', () => {
    const root = tempDir('v2claim-result-');
    const post = { kind: 'work.post', jobId: 'RQ-OK', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-OK'], provider: 'devin' };
    expect(appendBusInbox({ id: 'w-post-ok3', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-OK', 'worker-1', 600_000, 'op-1', root);

    // The feed reads ok and no announced job's newest result carries the
    // outcome — the empty list is proven and resultJobs says why.
    expect(listBusClaims({ root, now: NOW, result: 'complete' }))
      .toMatchObject({ status: 'ok', source: 'available', feed: 'ok', claims: [], resultJobs: 0 });
  });

  it('answers unavailable under result when the feed cannot complete', () => {
    const root = tempDir('v2claim-result-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad5', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // The outcome set is as unknown as the named job's scope — never an
    // unfiltered list or an invented empty one.
    expect(listBusClaims({ root, now: NOW, result: 'complete' }))
      .toMatchObject({ status: 'unavailable', feed: 'refused' });

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-result-');
    expect(appendBusInbox({ id: 'w-post-bad6', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, result: 'complete' });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.resultJobs).toBeUndefined();
  });

  it('keeps only live claims blocking feed jobs carrying the announced provider, status or tier', () => {
    const root = tempDir('v2claim-attr-');
    const post = (jobId: string, provider: string, claimKeys: string[], dispatch?: unknown) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys, provider, ...(dispatch === undefined ? {} : { dispatch }) });
    const status = (jobId: string, value: string) => ({ kind: 'work.status', jobId, status: value });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root, now: () => at });
    const spec = (tier: string) => ({ tier, scope: 'the scope', acceptance: 'the check' });
    // RQ-DEV announces devin at work tier and moves to running; RQ-CLAUDE
    // announces claude at fast tier and stays queued; RQ-NODISP announces
    // codex-cmp with no dispatch spec at all and reports done; RQ-GROK
    // announces grokbot at frontier tier and reports blocked. Each
    // attribute names exactly one job, so each filter keeps exactly one
    // claim — and RQ-NODISP's claim can never match a tier filter.
    expect(append('w-post-dev', post('RQ-DEV', 'devin', ['queue:RQ-DEV'], spec('work')), NOW).status).toBe('posted');
    expect(append('w-post-claude', post('RQ-CLAUDE', 'claude', ['queue:RQ-CLAUDE'], spec('fast')), NOW).status).toBe('posted');
    expect(append('w-post-nodisp', post('RQ-NODISP', 'codex-cmp', ['queue:RQ-NODISP']), NOW).status).toBe('posted');
    expect(append('w-post-grok', post('RQ-GROK', 'grokbot', ['queue:RQ-GROK'], spec('frontier')), NOW).status).toBe('posted');
    expect(append('w-status-dev', status('RQ-DEV', 'running'), NOW + 30_000).status).toBe('posted');
    expect(append('w-status-nodisp', status('RQ-NODISP', 'done'), NOW + 30_000).status).toBe('posted');
    expect(append('w-status-grok', status('RQ-GROK', 'blocked'), NOW + 30_000).status).toBe('posted');
    acquire('queue:RQ-DEV', 'worker-1', 600_000, 'op-1', root);
    acquire('queue:RQ-CLAUDE', 'worker-2', 600_000, 'op-2', root);
    acquire('queue:RQ-NODISP', 'worker-3', 600_000, 'op-3', root);
    acquire('queue:RQ-GROK', 'worker-4', 600_000, 'op-4', root);
    acquire('repo:other/repo', 'worker-5', 600_000, 'op-5', root);

    const keys = (listed: ReturnType<typeof listBusClaims>) => {
      if (listed.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(listed)}`);
      return listed.claims.map(row => row.key).sort();
    };
    // Each attribute is an independent "blocks at least one job in its
    // set" scope over the same feed read --job/--diverged/--result share.
    expect(listBusClaims({ root, now: NOW, provider: 'devin' }))
      .toMatchObject({ status: 'ok', feed: 'ok', providerJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, provider: 'devin' }))).toEqual(['queue:RQ-DEV']);
    expect(listBusClaims({ root, now: NOW, provider: 'claude' }))
      .toMatchObject({ status: 'ok', providerJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, provider: 'claude' }))).toEqual(['queue:RQ-CLAUDE']);
    expect(listBusClaims({ root, now: NOW, status: 'running' }))
      .toMatchObject({ status: 'ok', statusJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, status: 'running' }))).toEqual(['queue:RQ-DEV']);
    // A job that never reported a status sits queued — the feed's own
    // default state, the same verdict work feed --status applies.
    expect(listBusClaims({ root, now: NOW, status: 'queued' }))
      .toMatchObject({ status: 'ok', statusJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, status: 'queued' }))).toEqual(['queue:RQ-CLAUDE']);
    expect(keys(listBusClaims({ root, now: NOW, status: 'done' }))).toEqual(['queue:RQ-NODISP']);
    expect(listBusClaims({ root, now: NOW, tier: 'work' }))
      .toMatchObject({ status: 'ok', tierJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, tier: 'work' }))).toEqual(['queue:RQ-DEV']);
    expect(keys(listBusClaims({ root, now: NOW, tier: 'fast' }))).toEqual(['queue:RQ-CLAUDE']);
    expect(keys(listBusClaims({ root, now: NOW, tier: 'frontier' }))).toEqual(['queue:RQ-GROK']);
    // The attributes compose conjunctively: a claim must overlap a job
    // carrying every requested attribute, and --job narrows the same way.
    expect(listBusClaims({ root, now: NOW, provider: 'devin', status: 'running', tier: 'work' }))
      .toMatchObject({ status: 'ok', providerJobs: 1, statusJobs: 1, tierJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, provider: 'devin', status: 'queued' }))).toEqual([]);
    expect(listBusClaims({ root, now: NOW, provider: 'devin', status: 'queued' }))
      .toMatchObject({ providerJobs: 1, statusJobs: 1 });
    expect(listBusClaims({ root, now: NOW, provider: 'claude', job: 'RQ-DEV' }))
      .toMatchObject({ status: 'ok', claims: [], providerJobs: 1,
        job: { id: 'RQ-DEV', announced: true, claimKeys: 1 } });
    // The same claims carry no feed read or attribute counts at all
    // without one of the filters.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.providerJobs).toBeUndefined();
    expect(plain.statusJobs).toBeUndefined();
    expect(plain.tierJobs).toBeUndefined();
    expect(plain.claims).toHaveLength(5);
  });

  it('rejects malformed provider, status or tier on claim list', () => {
    const root = tempDir('v2claim-attr-');
    expect(listBusClaims({ root, now: NOW, provider: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, provider: 'DEVIN' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, status: 'DONE' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, status: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, tier: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, tier: 'WORK' as never })).toMatchObject({ status: 'invalid' });
  });

  it('reports a proven-empty attribute list when no feed job carries it', () => {
    const root = tempDir('v2claim-attr-');
    const post = { kind: 'work.post', jobId: 'RQ-OK', title: 'T', repo: 'a/b',
      claimKeys: ['queue:RQ-OK'], provider: 'devin',
      dispatch: { tier: 'work', scope: 'the scope', acceptance: 'the check' } };
    expect(appendBusInbox({ id: 'w-post-ok4', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-OK', 'worker-1', 600_000, 'op-1', root);

    // The feed reads ok and announced jobs exist, but none is announced for
    // glm, sits idle or declared the mid tier — each empty page is proven
    // and its count says why.
    expect(listBusClaims({ root, now: NOW, provider: 'glm' }))
      .toMatchObject({ status: 'ok', source: 'available', feed: 'ok', claims: [], providerJobs: 0 });
    expect(listBusClaims({ root, now: NOW, status: 'idle' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], statusJobs: 0 });
    expect(listBusClaims({ root, now: NOW, tier: 'mid' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], tierJobs: 0 });
  });

  it('answers unavailable under an attribute filter when the feed cannot complete', () => {
    const root = tempDir('v2claim-attr-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad7', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // The attribute set is as unknown as the named job's scope — never an
    // unfiltered list or an invented empty one.
    for (const options of [{ provider: 'devin' as const }, { status: 'queued' as const }, { tier: 'work' as const }]) {
      expect(listBusClaims({ root, now: NOW, ...options }))
        .toMatchObject({ status: 'unavailable', feed: 'refused' });
    }

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-attr-');
    expect(appendBusInbox({ id: 'w-post-bad8', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, provider: 'devin' });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.providerJobs).toBeUndefined();
  });

  it('keeps only live claims blocking feed jobs the named announcer posted', () => {
    const root = tempDir('v2claim-announcer-');
    const post = (jobId: string, claimKeys: string[]) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, from: string, body: unknown, at: number) =>
      appendBusInbox({ id, from, to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root, now: () => at });
    // agent-1 announces two jobs, agent-2 one and agent-3 one; agent-2 is a
    // registered identity carrying the lane-two alias, so a ref naming the
    // alias resolves to the same announcer. Each job declares one queue key
    // its own claim blocks, and one unrelated repo claim blocks nothing.
    registerAgentIdentity({ handle: 'agent-2', aliases: ['lane-two'] }, { root });
    expect(append('w-post-a1', 'agent-1', post('RQ-A1', ['queue:RQ-A1']), NOW).status).toBe('posted');
    expect(append('w-post-a2', 'agent-1', post('RQ-A2', ['queue:RQ-A2']), NOW).status).toBe('posted');
    expect(append('w-post-b1', 'agent-2', post('RQ-B1', ['queue:RQ-B1']), NOW).status).toBe('posted');
    expect(append('w-post-c1', 'agent-3', post('RQ-C1', ['queue:RQ-C1']), NOW).status).toBe('posted');
    acquire('queue:RQ-A1', 'worker-1', 600_000, 'op-1', root);
    acquire('queue:RQ-A2', 'worker-2', 600_000, 'op-2', root);
    acquire('queue:RQ-B1', 'worker-3', 600_000, 'op-3', root);
    acquire('queue:RQ-C1', 'worker-4', 600_000, 'op-4', root);
    acquire('repo:other/repo', 'worker-5', 600_000, 'op-5', root);

    const keys = (listed: ReturnType<typeof listBusClaims>) => {
      if (listed.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(listed)}`);
      return listed.claims.map(row => row.key).sort();
    };
    // announcer is an independent "blocks at least one job in its set"
    // scope over the same feed read --job/--provider/--status/--tier share,
    // decided on each job's owner label through the busWorkFeedOwnerMatcher
    // identity-label rule — the alias resolves to agent-2's announced jobs.
    expect(listBusClaims({ root, now: NOW, announcer: 'agent-1' }))
      .toMatchObject({ status: 'ok', feed: 'ok', announcerJobs: 2 });
    expect(keys(listBusClaims({ root, now: NOW, announcer: 'agent-1' })))
      .toEqual(['queue:RQ-A1', 'queue:RQ-A2']);
    expect(listBusClaims({ root, now: NOW, announcer: 'lane-two' }))
      .toMatchObject({ status: 'ok', feed: 'ok', announcerJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, announcer: 'lane-two' }))).toEqual(['queue:RQ-B1']);
    // A ref no job announced leaves a proven-empty list whose count says why.
    expect(listBusClaims({ root, now: NOW, announcer: 'agent-9' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], announcerJobs: 0 });
    // excludeAnnouncer inverts the same match: only claims blocking jobs a
    // ref OTHER than the excluded one announced survive.
    expect(listBusClaims({ root, now: NOW, excludeAnnouncer: 'agent-1' }))
      .toMatchObject({ status: 'ok', feed: 'ok', excludeAnnouncerJobs: 2 });
    expect(keys(listBusClaims({ root, now: NOW, excludeAnnouncer: 'agent-1' })))
      .toEqual(['queue:RQ-B1', 'queue:RQ-C1']);
    expect(listBusClaims({ root, now: NOW, excludeAnnouncer: 'agent-2' }))
      .toMatchObject({ status: 'ok', feed: 'ok', excludeAnnouncerJobs: 3 });
    expect(keys(listBusClaims({ root, now: NOW, excludeAnnouncer: 'agent-2' })))
      .toEqual(['queue:RQ-A1', 'queue:RQ-A2', 'queue:RQ-C1']);
    // The pair composes conjunctively with each other and the other feed
    // filters over the same read — a claim blocking both an agent-1 and an
    // agent-2 job would list under either scope.
    expect(listBusClaims({ root, now: NOW, announcer: 'agent-1', excludeAnnouncer: 'agent-2' }))
      .toMatchObject({ status: 'ok', announcerJobs: 2, excludeAnnouncerJobs: 3 });
    expect(keys(listBusClaims({ root, now: NOW, announcer: 'agent-1', excludeAnnouncer: 'agent-2' })))
      .toEqual(['queue:RQ-A1', 'queue:RQ-A2']);
    expect(listBusClaims({ root, now: NOW, announcer: 'agent-1', job: 'RQ-A1' }))
      .toMatchObject({ status: 'ok', announcerJobs: 2,
        job: { id: 'RQ-A1', announced: true, claimKeys: 1 } });
    expect(keys(listBusClaims({ root, now: NOW, announcer: 'agent-1', job: 'RQ-A1' })))
      .toEqual(['queue:RQ-A1']);
    expect(listBusClaims({ root, now: NOW, announcer: 'agent-1', provider: 'claude' }))
      .toMatchObject({ status: 'ok', announcerJobs: 2, providerJobs: 0 });
    // The same claims carry no feed read or announcer counts at all without
    // one of the feed filters.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.announcerJobs).toBeUndefined();
    expect(plain.excludeAnnouncerJobs).toBeUndefined();
    expect(plain.claims).toHaveLength(5);
  });

  it('rejects a malformed announcer or excludeAnnouncer on claim list', () => {
    const root = tempDir('v2claim-announcer-');
    for (const options of [{ announcer: 'bad label' }, { announcer: '' },
      { announcer: 'x'.repeat(129) }, { excludeAnnouncer: 'bad label' },
      { excludeAnnouncer: 'x'.repeat(129) }]) {
      expect(listBusClaims({ root, now: NOW, ...options })).toMatchObject({ status: 'invalid' });
    }
  });

  it('answers unavailable under an announcer filter when the feed cannot complete', () => {
    const root = tempDir('v2claim-announcer-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad9', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // The announcer set is as unknown as the named job's scope — never an
    // unfiltered list or an invented empty one.
    for (const options of [{ announcer: 'agent-1' }, { excludeAnnouncer: 'agent-1' }]) {
      expect(listBusClaims({ root, now: NOW, ...options }))
        .toMatchObject({ status: 'unavailable', feed: 'refused' });
    }

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-announcer-');
    expect(appendBusInbox({ id: 'w-post-bad10', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, announcer: 'agent-1' });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.announcerJobs).toBeUndefined();
  });

  it('keeps only live claims blocking feed jobs matching the announcement envelope filters', () => {
    const root = tempDir('v2claim-envelope-');
    // worker is a registered agent and an ops-channel member; atlas announces
    // every job. Each job declares one queue key its own claim blocks, so
    // every envelope attribute names a known set of feed jobs — and one
    // unrelated repo claim blocks nothing.
    expect(registerAgentIdentity({ handle: 'worker' }, { root }).status).toBe('created');
    expect(registerAgentIdentity({ handle: 'atlas' }, { root }).status).toBe('created');
    expect(createAgentChannel({ name: 'ops', createdBy: 'atlas', members: ['worker'] }, { root }).status).toBe('created');
    const post = (jobId: string) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys: [`queue:${jobId}`], provider: 'devin' });
    const append = (id: string, to: string, priority: string, jobId: string) =>
      appendBusInbox({ id, from: 'agent:atlas', to, priority, ttl: 86_400_000,
        body: post(jobId) }, { root, now: () => NOW });
    // RQ-OP addresses the ops room (worker is a member) at P2; RQ-DM addresses
    // agent:worker directly at P0; RQ-LEAD addresses leaders at P3.
    expect(append('w-post-op', 'group:ops:deploy', 'P2', 'RQ-OP').status).toBe('posted');
    expect(append('w-post-dm', 'agent:worker', 'P0', 'RQ-DM').status).toBe('posted');
    expect(append('w-post-lead', 'leaders', 'P3', 'RQ-LEAD').status).toBe('posted');
    acquire('queue:RQ-OP', 'worker-1', 600_000, 'op-1', root);
    acquire('queue:RQ-DM', 'worker-2', 600_000, 'op-2', root);
    acquire('queue:RQ-LEAD', 'worker-3', 600_000, 'op-3', root);
    acquire('repo:other/repo', 'worker-4', 600_000, 'op-4', root);

    const keys = (listed: ReturnType<typeof listBusClaims>) => {
      if (listed.status !== 'ok') throw new Error(`expected ok, got ${JSON.stringify(listed)}`);
      return listed.claims.map(row => row.key).sort();
    };
    // `to` decides on each job's announcement to/owner pair through the
    // busWorkFeedPendingToMatcher pending-to rule: worker reaches the ops
    // channel post (she is a member, atlas's own post is not pending work
    // for her) and the direct agent:worker post, but not the leaders post.
    expect(listBusClaims({ root, now: NOW, to: 'worker' }))
      .toMatchObject({ status: 'ok', feed: 'ok', toJobs: 2 });
    expect(keys(listBusClaims({ root, now: NOW, to: 'worker' })))
      .toEqual(['queue:RQ-DM', 'queue:RQ-OP']);
    // An unresolvable ref keeps exact-label matching and addresses nothing.
    expect(listBusClaims({ root, now: NOW, to: 'ghost' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], toJobs: 0 });
    // priority reads the announcement envelope's own P0..P3 band.
    expect(listBusClaims({ root, now: NOW, priority: 'P0' }))
      .toMatchObject({ status: 'ok', feed: 'ok', priorityJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, priority: 'P0' }))).toEqual(['queue:RQ-DM']);
    expect(keys(listBusClaims({ root, now: NOW, priority: 'P2' }))).toEqual(['queue:RQ-OP']);
    expect(keys(listBusClaims({ root, now: NOW, priority: 'P3' }))).toEqual(['queue:RQ-LEAD']);
    // channel matches the raw group:<channel>: prefix on the to label; topic
    // the exact groupAddressTopicOf component — composing into room AND topic.
    expect(listBusClaims({ root, now: NOW, channel: 'ops' }))
      .toMatchObject({ status: 'ok', feed: 'ok', channelJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, channel: 'ops' }))).toEqual(['queue:RQ-OP']);
    expect(listBusClaims({ root, now: NOW, channel: 'ghost' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], channelJobs: 0 });
    expect(listBusClaims({ root, now: NOW, topic: 'deploy' }))
      .toMatchObject({ status: 'ok', feed: 'ok', topicJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, topic: 'deploy' }))).toEqual(['queue:RQ-OP']);
    expect(keys(listBusClaims({ root, now: NOW, channel: 'ops', topic: 'deploy' })))
      .toEqual(['queue:RQ-OP']);
    expect(listBusClaims({ root, now: NOW, topic: 'general' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], topicJobs: 0 });
    // id keeps the claims blocking the job each retained envelope citation
    // belongs to — the work.post announcement's own wire id here.
    expect(listBusClaims({ root, now: NOW, id: 'w-post-op' }))
      .toMatchObject({ status: 'ok', feed: 'ok', idJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, id: 'w-post-op' }))).toEqual(['queue:RQ-OP']);
    expect(keys(listBusClaims({ root, now: NOW, id: 'w-post-lead' }))).toEqual(['queue:RQ-LEAD']);
    expect(listBusClaims({ root, now: NOW, id: 'w-post-ghost' }))
      .toMatchObject({ status: 'ok', feed: 'ok', claims: [], idJobs: 0 });
    // Each filter is an independent "blocks at least one job in its set"
    // scope over the same feed read the attribute filters share — they
    // compose conjunctively, so --to worker --priority P0 keeps only the
    // claim blocking the one job that is both addressed to worker and P0.
    expect(listBusClaims({ root, now: NOW, to: 'worker', priority: 'P0' }))
      .toMatchObject({ status: 'ok', toJobs: 2, priorityJobs: 1 });
    expect(keys(listBusClaims({ root, now: NOW, to: 'worker', priority: 'P0' })))
      .toEqual(['queue:RQ-DM']);
    expect(keys(listBusClaims({ root, now: NOW, channel: 'ops', topic: 'general' }))).toEqual([]);
    // The same claims carry no feed read or envelope counts at all without
    // one of the feed filters.
    const plain = listBusClaims({ root, now: NOW });
    if (plain.status !== 'ok') throw new Error('expected ok');
    expect(plain.feed).toBeUndefined();
    expect(plain.toJobs).toBeUndefined();
    expect(plain.priorityJobs).toBeUndefined();
    expect(plain.channelJobs).toBeUndefined();
    expect(plain.topicJobs).toBeUndefined();
    expect(plain.idJobs).toBeUndefined();
    expect(plain.claims).toHaveLength(4);
  });

  it('rejects malformed announcement-envelope filters on claim list', () => {
    const root = tempDir('v2claim-envelope-');
    for (const options of [
      { to: 'bad label' }, { to: '' }, { to: 'x'.repeat(129) },
      { priority: 'P9' as never }, { priority: 'bogus' as never }, { priority: 'p0' as never },
      { channel: 'Bad' }, { channel: 'bad channel' }, { channel: 'x'.repeat(33) }, { channel: 'group:ops' },
      { topic: 'Bad' }, { topic: 'a:b' }, { topic: 'x'.repeat(33) },
      { id: 'bad id' }, { id: '' }, { id: 'x'.repeat(129) },
    ]) {
      expect(listBusClaims({ root, now: NOW, ...options })).toMatchObject({ status: 'invalid' });
    }
  });

  it('answers unavailable under an announcement-envelope filter when the feed cannot complete', () => {
    const root = tempDir('v2claim-envelope-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-BAD', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-BAD'] };
    expect(appendBusInbox({ id: 'w-post-bad11', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    acquire('queue:RQ-BAD', 'worker-1', 600_000, 'op-1', root);

    // Each envelope set is as unknown as the named job's scope — never an
    // unfiltered list or an invented empty one.
    for (const options of [{ to: 'worker-1' }, { priority: 'P0' as const },
      { channel: 'ops' }, { topic: 'deploy' }, { id: 'w-post-bad11' }]) {
      expect(listBusClaims({ root, now: NOW, ...options }))
        .toMatchObject({ status: 'unavailable', feed: 'refused' });
    }

    // With no claims at all the filtered list is proven empty regardless —
    // the feed state still reports honestly.
    const empty = tempDir('v2claim-envelope-');
    expect(appendBusInbox({ id: 'w-post-bad12', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: empty, now: () => NOW }).status).toBe('posted');
    const listed = listBusClaims({ root: empty, now: NOW, priority: 'P0' });
    expect(listed).toMatchObject({ status: 'ok', source: 'missing', claims: [], feed: 'refused' });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.priorityJobs).toBeUndefined();
  });

  it('rejects a malformed job id on claim list', () => {
    const root = tempDir('v2claim-job-');
    expect(listBusClaims({ root, now: NOW, job: 'bad job' })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, job: '' })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, job: 'x'.repeat(129) })).toMatchObject({ status: 'invalid' });
  });

  it('filters live claims by origin class and composes with owner and key', () => {
    const root = tempDir('v2claim-list-');
    acquire('queue:RQ-RESOURCE-1', 'dot-main', 600_000, 'op-1', root);
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:env-msg-1',
      owner: 'nova', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-msg-1:1:1', now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/phantom', path: 'src' }), owner: 'team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'ashlrai/phantom', path: 'src' }, now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'board', key: 'board:item-1',
      owner: 'board-op', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'item-1', now: NOW }).status).toBe('acquired');

    const all = listBusClaims({ root, now: NOW });
    expect(all).toMatchObject({ status: 'ok', source: 'available' });
    if (all.status !== 'ok') throw new Error('expected ok');
    expect(all.claims.map(row => row.origin).sort()).toEqual(['board', 'message', 'resource', 'team']);

    for (const [origin, key] of [['resource', 'queue:RQ-RESOURCE-1'], ['message', 'queue:env-msg-1'],
      ['team', 'team:ashlrai/phantom::src'], ['board', 'board:item-1']] as const) {
      expect(listBusClaims({ root, now: NOW, origin }))
        .toMatchObject({ status: 'ok', claims: [{ origin, key }] });
    }
    // Origin composes with the owner and key filters.
    expect(listBusClaims({ root, now: NOW, origin: 'message', owner: 'nova' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'message', owner: 'nova' }] });
    expect(listBusClaims({ root, now: NOW, origin: 'resource', owner: 'nova' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // --key keeps its own v2 claim-key grammar, so it composes with --origin
    // only through keys the overlap rule understands.
    expect(listBusClaims({ root, now: NOW, origin: 'resource', key: 'queue:RQ-RESOURCE-1' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'resource', key: 'queue:RQ-RESOURCE-1' }] });
    expect(listBusClaims({ root, now: NOW, origin: 'message', key: 'queue:RQ-RESOURCE-1' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // An origin outside the stored claim classes — including 'queue', which
    // exists only on read-only path observations — is invalid, never a
    // silent empty list.
    expect(listBusClaims({ root, now: NOW, origin: 'bogus' as never })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, origin: 'queue' as never })).toMatchObject({ status: 'invalid' });
  });

  it('keeps claims scoped to the named repo and rejects a bad slug', () => {
    const root = tempDir('v2claim-list-');
    // repo: and pr: keys coexist on one repo (they never overlap); the path
    // and team claims live on a second repo whose team target carries mixed
    // case, and a third team claim sits on a repo neither filter names.
    acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    acquire('pr:ashlrai/phantom#7', 'reviewer', 600_000, 'op-2', root);
    acquire('path:AshlrAI/Other:src/**', 'worker-1', 600_000, 'op-3', root);
    acquire('pr:ashlrai/other#3', 'reviewer-2', 600_000, 'op-4', root);
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'AshlrAI/Other', path: 'docs' }), owner: 'team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'AshlrAI/Other', path: 'docs' }, now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/third', path: 'x' }), owner: 'team-lane-2',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-2',
      teamTarget: { repo: 'ashlrai/third', path: 'x' }, now: NOW }).status).toBe('acquired');
    // queue: keys, board: claims and message claims name no repo — a claim
    // whose scope cannot be proven to sit inside the repo stays out.
    acquire('queue:RQ-NO-REPO', 'queue-holder', 600_000, 'op-5', root);
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:env-msg-1',
      owner: 'nova', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-msg-1:1:1', now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'board', key: 'board:item-1',
      owner: 'board-op', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'item-1', now: NOW }).status).toBe('acquired');

    // The filter normalizes through the same owner/name slug the feed's
    // --repo applies: repo: and pr: keys naming the repo match, while the
    // path claim, the team claims, the queue key, the message claim and the
    // board claim never match — mixed case on the filter value resolves.
    const phantom = listBusClaims({ root, now: NOW, repo: 'AshlrAI/Phantom' });
    expect(phantom).toMatchObject({ status: 'ok', source: 'available' });
    if (phantom.status !== 'ok') throw new Error('expected ok');
    expect(phantom.claims.map(row => row.key).sort()).toEqual([
      'pr:ashlrai/phantom#7', 'repo:ashlrai/phantom',
    ]);
    // path: keys match under either case and the team claim's recorded repo
    // target compares case-insensitively.
    const other = listBusClaims({ root, now: NOW, repo: 'ashlrai/other' });
    expect(other).toMatchObject({ status: 'ok', source: 'available' });
    if (other.status !== 'ok') throw new Error('expected ok');
    expect(other.claims.map(row => row.key).sort()).toEqual([
      'path:AshlrAI/Other:src/**', 'pr:ashlrai/other#3', 'team:ashlrai/other::docs',
    ]);
    expect(listBusClaims({ root, now: NOW, repo: 'ashlrai/missing' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // repo composes with the other row filters.
    expect(listBusClaims({ root, now: NOW, repo: 'ashlrai/other', origin: 'team' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'team' }] });
    expect(listBusClaims({ root, now: NOW, repo: 'ashlrai/other', origin: 'message' }))
      .toMatchObject({ status: 'ok', claims: [] });
    expect(listBusClaims({ root, now: NOW, repo: 'ashlrai/phantom', owner: 'queue-holder' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // A value that is not an owner/name slug is invalid, never a silent
    // empty list.
    for (const bad of ['not-a-repo', 'a/b/c', '', ' has space ', 'x'.repeat(300)]) {
      expect(listBusClaims({ root, now: NOW, repo: bad })).toMatchObject({ status: 'invalid' });
    }
  });

  it('drops one holder under excludeOwner, resolving every label of one identity', () => {
    const root = tempDir('v2claim-list-');
    expect(registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root }).status).toBe('created');
    const atlasId = stableAgentId('atlas');
    acquire('repo:ashlrai/phantom', 'atlas', 600_000, 'op-1', root);
    acquire('queue:RQ-A', 'agent:atlas', 600_000, 'op-2', root);
    acquire('pr:ashlrai/phantom#3', 'lane-atlas', 600_000, 'op-3', root);
    acquire('queue:RQ-B', 'unregistered', 600_000, 'op-4', root);

    for (const ref of ['atlas', 'agent:atlas', 'lane-atlas', atlasId]) {
      const listed = listBusClaims({ root, now: NOW, excludeOwner: ref });
      expect(listed).toMatchObject({ status: 'ok', source: 'available',
        excludeOwner: { ref, identity: atlasId, registry: 'available' } });
      if (listed.status !== 'ok') throw new Error('expected ok');
      expect(listed.claims.map(row => row.owner)).toEqual(['unregistered']);
    }
    // An unregistered ref falls back to the exact owner label, and says so.
    const labelOnly = listBusClaims({ root, now: NOW, excludeOwner: 'unregistered' });
    expect(labelOnly).toMatchObject({ status: 'ok',
      excludeOwner: { ref: 'unregistered', identity: null, registry: 'available' } });
    if (labelOnly.status !== 'ok') throw new Error('expected ok');
    expect(labelOnly.claims.map(row => row.owner).sort()).toEqual(['agent:atlas', 'atlas', 'lane-atlas']);
    // owner and excludeOwner compose: include atlas's claims minus atlas's claims lists nothing.
    expect(listBusClaims({ root, now: NOW, owner: 'atlas', excludeOwner: 'atlas' }))
      .toMatchObject({ status: 'ok', claims: [] });
    expect(listBusClaims({ root, now: NOW, excludeOwner: 'atlas' }))
      .toMatchObject({ status: 'ok', claims: [{ owner: 'unregistered' }] });
    // A malformed exclude-owner is invalid, never a silent empty list.
    expect(listBusClaims({ root, now: NOW, excludeOwner: 'bad owner' })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, excludeOwner: '' })).toMatchObject({ status: 'invalid' });
  });

  it('matches only the exact owner label under excludeOwner when the registry is unreadable', () => {
    const root = tempDir('v2claim-list-');
    registerAgentIdentity({ handle: 'atlas', aliases: ['lane-atlas'] }, { root });
    acquire('repo:ashlrai/phantom', 'atlas', 600_000, 'op-1', root);
    acquire('queue:RQ-A', 'agent:atlas', 600_000, 'op-2', root);
    writeFileSync(join(root, 'agent-identities', 'registry.json'), 'corrupt');
    const listed = listBusClaims({ root, now: NOW, excludeOwner: 'atlas' });
    expect(listed).toMatchObject({ status: 'ok', source: 'available',
      excludeOwner: { ref: 'atlas', identity: null, registry: 'unavailable' } });
    if (listed.status !== 'ok') throw new Error('expected ok');
    expect(listed.claims.map(row => row.owner)).toEqual(['agent:atlas']);
  });

  it('keeps claims whose rendered fields carry the contains needle', () => {
    const root = tempDir('v2claim-list-');
    acquire('repo:ashlrai/phantom', 'dot-main', 600_000, 'op-1', root);
    acquire('queue:RQ-OTHER', 'other-seat', 600_000, 'op-2', root);
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:env-msg-1',
      owner: 'nova', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-msg-1:1:1', now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'ashlrai/other', path: 'src' }), owner: 'team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'ashlrai/other', path: 'src' }, now: NOW }).status).toBe('acquired');

    // The needle is a case-insensitive substring over the claim's own fields:
    // 'phantom' names only the repo claim's key, 'env-msg-1:1' and 'team-ev'
    // name only the two sourceIds (never their keys), and 'other' names the
    // queue claim's key plus the team claim's key and repo target.
    const phantom = listBusClaims({ root, now: NOW, contains: 'PHANTOM' });
    expect(phantom).toMatchObject({ status: 'ok', source: 'available' });
    if (phantom.status !== 'ok') throw new Error('expected ok');
    expect(phantom.claims.map(row => row.key)).toEqual(['repo:ashlrai/phantom']);

    expect(listBusClaims({ root, now: NOW, contains: 'env-msg-1:1' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:env-msg-1' }] });
    expect(listBusClaims({ root, now: NOW, contains: 'team-ev' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'team' }] });
    const others = listBusClaims({ root, now: NOW, contains: 'other' });
    if (others.status !== 'ok') throw new Error('expected ok');
    expect(others.claims.map(row => row.key).sort()).toEqual(['queue:RQ-OTHER', 'team:ashlrai/other::src']);

    // The haystack covers every text field the row renders, so the holder
    // label and claim class are searchable exactly as `work claims` and
    // `work statuses` contains already allow: 'nova' names only the
    // message claim's owner, 'dot-main' only the repo claim's, and
    // 'message' only the env-msg claim's origin — none of those needles
    // appears in any other claim's rendered fields.
    expect(listBusClaims({ root, now: NOW, contains: 'nova' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:env-msg-1', owner: 'nova', origin: 'message' }] });
    expect(listBusClaims({ root, now: NOW, contains: 'dot-main' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'repo:ashlrai/phantom', owner: 'dot-main' }] });
    expect(listBusClaims({ root, now: NOW, contains: 'message' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:env-msg-1', origin: 'message' }] });
    // An owner needle still composes with the structured filters.
    expect(listBusClaims({ root, now: NOW, contains: 'other-seat', origin: 'resource' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'queue:RQ-OTHER' }] });
    expect(listBusClaims({ root, now: NOW, contains: 'team-lane', origin: 'resource' }))
      .toMatchObject({ status: 'ok', claims: [] });

    // contains composes with the other filters.
    expect(listBusClaims({ root, now: NOW, contains: 'other', owner: 'team-lane' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'team' }] });
    expect(listBusClaims({ root, now: NOW, contains: 'other', origin: 'message' }))
      .toMatchObject({ status: 'ok', claims: [] });
    expect(listBusClaims({ root, now: NOW, contains: 'other', excludeOwner: 'other-seat' }))
      .toMatchObject({ status: 'ok', claims: [{ origin: 'team' }] });

    // A blank or oversized needle is invalid, never a silent empty list.
    expect(listBusClaims({ root, now: NOW, contains: '   ' })).toMatchObject({ status: 'invalid' });
    expect(listBusClaims({ root, now: NOW, contains: 'x'.repeat(513) })).toMatchObject({ status: 'invalid' });
  });

  it('keeps claims whose recorded started lands inside the since/before window', () => {
    const root = tempDir('v2claim-list-');
    // Two live resource claims taken at different instants: started is the
    // lease's ISO acquisition time and both stay live at NOW.
    acquire('repo:a/old', 'seat-a', 600_000, 'op-old', root, NOW - 120_000);
    acquire('repo:a/new', 'seat-b', 600_000, 'op-new', root, NOW);
    // Team and message claims keep no start stamp — started stays null.
    expect(acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'a/b', path: 'src' }), owner: 'team-lane',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-1',
      teamTarget: { repo: 'a/b', path: 'src' }, now: NOW }).status).toBe('acquired');
    expect(acquireCoordination({ root, origin: 'message', key: 'queue:env-msg-1',
      owner: 'nova', leaseMs: 600_000, leaseUntil: NOW + 600_000,
      sourceId: 'env-msg-1:1:1', now: NOW }).status).toBe('acquired');

    const all = listBusClaims({ root, now: NOW });
    expect(all).toMatchObject({ status: 'ok', source: 'available' });
    if (all.status !== 'ok') throw new Error('expected ok');
    expect(all.claims).toHaveLength(4);
    expect(all.claims.find(row => row.origin === 'team')?.started).toBeNull();
    expect(all.claims.find(row => row.origin === 'message')?.started).toBeNull();

    const keys = (result: ReturnType<typeof listBusClaims>) => {
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.status}`);
      return result.claims.map(row => row.key).sort();
    };
    // since is the inclusive lower bound on started: only the claim taken at
    // NOW reaches a cutoff 60s back; the older one and the stamp-less rows drop.
    expect(keys(listBusClaims({ root, now: NOW, since: NOW - 60_000 }))).toEqual(['repo:a/new']);
    // before is the exclusive upper bound on the same field.
    expect(keys(listBusClaims({ root, now: NOW, before: NOW - 60_000 }))).toEqual(['repo:a/old']);
    // The pair reads one [since, before) window.
    expect(keys(listBusClaims({ root, now: NOW, since: NOW - 180_000, before: NOW - 60_000 })))
      .toEqual(['repo:a/old']);
    expect(keys(listBusClaims({ root, now: NOW, since: NOW - 60_000, before: NOW + 60_000 })))
      .toEqual(['repo:a/new']);
    // Boundaries match the shared rule: a start stamped exactly at since
    // lists, one stamped exactly at before does not.
    expect(keys(listBusClaims({ root, now: NOW, since: NOW }))).toEqual(['repo:a/new']);
    expect(keys(listBusClaims({ root, now: NOW, before: NOW }))).toEqual(['repo:a/old']);
    // A window nothing provably started inside stays an honest empty list.
    expect(listBusClaims({ root, now: NOW, since: NOW + 1 }))
      .toMatchObject({ status: 'ok', source: 'available', claims: [] });
    // The window composes with the other filters.
    expect(listBusClaims({ root, now: NOW, since: NOW - 60_000, owner: 'seat-b' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'repo:a/new' }] });
    expect(listBusClaims({ root, now: NOW, before: NOW - 60_000, origin: 'resource' }))
      .toMatchObject({ status: 'ok', claims: [{ key: 'repo:a/old' }] });
    expect(listBusClaims({ root, now: NOW, since: NOW - 60_000, origin: 'team' }))
      .toMatchObject({ status: 'ok', claims: [] });
    // Non-integer or negative cutoffs are invalid, never a silent widen.
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(listBusClaims({ root, now: NOW, since: bad })).toMatchObject({ status: 'invalid' });
      expect(listBusClaims({ root, now: NOW, before: bad })).toMatchObject({ status: 'invalid' });
    }
  });

  it('pages the filtered list with limit and reports matched/omitted honestly', () => {
    const root = tempDir('v2claim-list-');
    acquire('queue:RQ-L1', 'seat-a', 600_000, 'op-l1', root);
    acquire('queue:RQ-L2', 'seat-b', 600_000, 'op-l2', root);
    acquire('queue:RQ-L3', 'seat-c', 600_000, 'op-l3', root);

    // No limit: the whole filtered list returns with no page fields at all.
    const all = listBusClaims({ root, now: NOW });
    expect(all).toMatchObject({ status: 'ok', source: 'available' });
    if (all.status !== 'ok') throw new Error('expected ok');
    expect(all.claims).toHaveLength(3);
    expect(all).not.toHaveProperty('matched');
    expect(all).not.toHaveProperty('omitted');

    // A page keeps the store's own order prefix and reports the honest cut:
    // matched is the filtered total before the slice, omitted the claims
    // beyond the shown page — the same pair work feed --limit reports.
    const page = listBusClaims({ root, now: NOW, limit: 2 });
    expect(page).toMatchObject({ status: 'ok', matched: 3, omitted: 1 });
    if (page.status !== 'ok') throw new Error('expected ok');
    expect(page.claims.map(row => row.key)).toEqual(all.claims.slice(0, 2).map(row => row.key));

    // A limit at or beyond the filtered total shows everything, omitted 0 —
    // and the table's own row bound always covers the whole live set.
    expect(listBusClaims({ root, now: NOW, limit: 3 }))
      .toMatchObject({ status: 'ok', matched: 3, omitted: 0, claims: all.claims });
    expect(listBusClaims({ root, now: NOW, limit: 1024 }))
      .toMatchObject({ status: 'ok', matched: 3, omitted: 0 });

    // matched counts the filtered total, not the table total: one owner keeps
    // one claim, so a page of one is the whole filtered set.
    expect(listBusClaims({ root, now: NOW, limit: 1, owner: 'seat-a' }))
      .toMatchObject({ status: 'ok', matched: 1, omitted: 0, claims: [{ owner: 'seat-a' }] });
    // The page applies after the other filters in store order.
    expect(listBusClaims({ root, now: NOW, limit: 1, owner: 'seat-b' }))
      .toMatchObject({ status: 'ok', matched: 1, omitted: 0, claims: [{ key: 'queue:RQ-L2' }] });
    expect(listBusClaims({ root, now: NOW, limit: 2, contains: 'rq-l' }))
      .toMatchObject({ status: 'ok', matched: 3, omitted: 1 });

    // Out-of-range or non-integer limits are invalid, never a silent widen
    // or an invented empty page.
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1025]) {
      expect(listBusClaims({ root, now: NOW, limit: bad })).toMatchObject({ status: 'invalid' });
    }
  });
});

describe('claimBusWorkJob', () => {
  const postWork = (root: string, jobId: string, claimKeys: string[], repo = 'a/b') => {
    const body = { kind: 'work.post', jobId, title: `Job ${jobId}`, repo, claimKeys, provider: 'devin' };
    const posted = appendBusInbox({ id: `w-post-${jobId}`, from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body }, { root, now: () => NOW });
    expect(posted.status).toBe('posted');
  };
  const postStatus = (root: string, jobId: string, status: string) => {
    const body = { kind: 'work.status', jobId, status };
    const posted = appendBusInbox({ id: `w-status-${jobId}-${status}`, from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body }, { root, now: () => NOW });
    expect(posted.status).toBe('posted');
  };

  it('claims the declared queue key by default and lands it in the coordination table', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-J1', ['queue:RQ-J1', 'repo:a/b']);
    const result = claimBusWorkJob({ root, now: NOW, job: 'RQ-J1', owner: 'worker-1', leaseMs: 600_000, id: 'op-j1' });
    expect(result).toMatchObject({ status: 'acquired',
      job: { id: 'RQ-J1', owner: 'agent-1', repo: 'a/b', title: 'Job RQ-J1', status: 'queued' },
      scope: { source: 'missing', holds: [] },
      claim: { claimKey: 'queue:RQ-J1', owner: 'worker-1', leaseMs: 600_000, leaseUntil: NOW + 600_000 } });
    if (result.status !== 'acquired') throw new Error('expected acquired');
    expect(result.claim.token).toMatch(TOKEN_RE);
    const listed = listCoordination(root, NOW);
    expect(listed.claims).toEqual([expect.objectContaining({ origin: 'resource', key: 'queue:RQ-J1',
      owner: 'worker-1', live: true })]);
  });

  it('echoes the announcement\'s full work order on the claim result', () => {
    const root = tempDir('v2jobclaim-');
    // A dispatch-carrying post addressed to a seat, not the leaders sink, so the
    // echo proves it reports the announcement's own routing label and spec.
    const body = { kind: 'work.post', jobId: 'RQ-FULL', title: 'Full order', repo: 'a/b',
      provider: 'devin', claimKeys: ['queue:RQ-FULL', 'repo:a/b'],
      dispatch: { tier: 'work', scope: 'src/core/**', acceptance: 'tests green' } };
    const posted = appendBusInbox({ id: 'w-post-RQ-FULL', from: 'agent-1', to: 'agent:worker-9',
      priority: 'P2', ttl: 86_400_000, body }, { root, now: () => NOW });
    expect(posted.status).toBe('posted');
    const result = claimBusWorkJob({ root, now: NOW, job: 'RQ-FULL', owner: 'worker-9',
      leaseMs: 600_000, id: 'op-full' });
    expect(result).toMatchObject({ status: 'acquired',
      job: { id: 'RQ-FULL', owner: 'agent-1', repo: 'a/b', title: 'Full order', status: 'queued',
        postId: 'w-post-RQ-FULL', statusId: null, to: 'agent:worker-9', provider: 'devin',
        claimKeys: ['queue:RQ-FULL', 'repo:a/b'], updatedAt: NOW,
        dispatch: { tier: 'work', scope: 'src/core/**', acceptance: 'tests green' } } });
    // A job announced without a dispatch spec omits the field rather than
    // reporting an empty one.
    postWork(root, 'RQ-NODISP', ['queue:RQ-NODISP']);
    const plain = claimBusWorkJob({ root, now: NOW, job: 'RQ-NODISP', owner: 'w', leaseMs: 1_000, id: 'op-nd' });
    expect(plain).toMatchObject({ status: 'acquired' });
    if (plain.status !== 'acquired') throw new Error('expected acquired');
    expect(plain.job).not.toHaveProperty('dispatch');
    expect(plain.job.claimKeys).toEqual(['queue:RQ-NODISP']);
  });

  it('falls back to the first declared key and honors an explicit declared key', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-NQ', ['repo:a/b', 'path:a/b:src/**']);
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-NQ', owner: 'w1', leaseMs: 1_000, id: 'op-nq' }))
      .toMatchObject({ status: 'acquired', claim: { claimKey: 'repo:a/b' } });
    postWork(root, 'RQ-QK', ['queue:RQ-QK', 'repo:c/d'], 'c/d');
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-QK', owner: 'w2', leaseMs: 1_000, key: 'repo:c/d', id: 'op-qk' }))
      .toMatchObject({ status: 'acquired', claim: { claimKey: 'repo:c/d' } });
    // The default still prefers the declared queue key over the first entry.
    postWork(root, 'RQ-DEF', ['repo:e/f', 'queue:RQ-DEF'], 'e/f');
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-DEF', owner: 'w3', leaseMs: 1_000, id: 'op-def' }))
      .toMatchObject({ status: 'acquired', claim: { claimKey: 'queue:RQ-DEF' } });
  });

  it('refuses undeclared keys, unknown jobs, non-open jobs and keyless jobs before any lease', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-K', ['queue:RQ-K']);
    postWork(root, 'RQ-DONE', ['queue:RQ-DONE']);
    postStatus(root, 'RQ-DONE', 'done');
    postWork(root, 'RQ-RUN', ['queue:RQ-RUN']);
    postStatus(root, 'RQ-RUN', 'running');
    postWork(root, 'RQ-EMPTY', []);
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-K', owner: 'w', leaseMs: 1_000, key: 'queue:OTHER' }))
      .toMatchObject({ status: 'refused', reason: 'undeclared-key', job: { id: 'RQ-K' } });
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-GONE', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'invalid', reason: 'unknown-job' });
    for (const [job, status] of [['RQ-DONE', 'done'], ['RQ-RUN', 'running']] as const) {
      expect(claimBusWorkJob({ root, now: NOW, job, owner: 'w', leaseMs: 1_000 }))
        .toMatchObject({ status: 'refused', reason: 'job-not-open', job: { id: job, status } });
    }
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-EMPTY', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'no-claim-keys', job: { id: 'RQ-EMPTY' } });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('reports a live conflict with the holder and never the token', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-C', ['queue:RQ-C']);
    const first = claimBusWorkJob({ root, now: NOW, job: 'RQ-C', owner: 'worker-1', leaseMs: 600_000, id: 'op-c1' });
    if (first.status !== 'acquired') throw new Error('expected acquired');
    const second = claimBusWorkJob({ root, now: NOW, job: 'RQ-C', owner: 'worker-2', leaseMs: 600_000, id: 'op-c2' });
    expect(second).toEqual({ status: 'conflict', skipped: 0,
      job: { id: 'RQ-C', owner: 'agent-1', repo: 'a/b', title: 'Job RQ-C', status: 'queued',
        postId: 'w-post-RQ-C', statusId: null, to: 'leaders', provider: 'devin',
        claimKeys: ['queue:RQ-C'], updatedAt: NOW },
      scope: { source: 'available', holds: [] },
      holder: { owner: 'worker-1', claimKey: 'queue:RQ-C', leaseUntil: NOW + 600_000 } });
    expect(JSON.stringify(second)).not.toContain(first.claim.token);
  });

  it('conflicts when a second owner reuses a live claim operation id', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-O', ['queue:RQ-O']);
    const first = claimBusWorkJob({ root, now: NOW, job: 'RQ-O', owner: 'worker-1', leaseMs: 600_000, id: 'op-shared' });
    if (first.status !== 'acquired') throw new Error('expected acquired');
    // worker-2 presenting the same --id is not worker-1's retry: the live lease
    // conflicts with its holder instead of being silently replaced.
    const second = claimBusWorkJob({ root, now: NOW, job: 'RQ-O', owner: 'worker-2', leaseMs: 600_000, id: 'op-shared' });
    expect(second).toMatchObject({ status: 'conflict',
      holder: { owner: 'worker-1', claimKey: 'queue:RQ-O', leaseUntil: NOW + 600_000 } });
    expect(JSON.stringify(second)).not.toContain(first.claim.token);
    // worker-1's fencing token still renews the untouched lease.
    expect(executeBusClaimBody({ kind: 'work.claim', op: 'renew', claimKey: 'queue:RQ-O',
      token: first.claim.token, leaseMs: 600_000 }, 'op-renew', { root, now: NOW }))
      .toMatchObject({ v: 2, status: 'renewed' });
  });

  it('reports live holds on the job\'s other declared keys in the claim scope', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-S', ['queue:RQ-S', 'repo:a/b', 'pr:c/d#7'], 'a/b');
    // Another participant already holds the repo scope; the queue key is free.
    acquire('repo:a/b', 'other-owner', 600_000, 'op-hold', root);
    const result = claimBusWorkJob({ root, now: NOW, job: 'RQ-S', owner: 'worker-1', leaseMs: 600_000, id: 'op-s' });
    expect(result).toMatchObject({ status: 'acquired', claim: { claimKey: 'queue:RQ-S' },
      scope: { source: 'available',
        holds: [{ claimKey: 'repo:a/b', owner: 'other-owner', leaseUntil: NOW + 600_000 }] } });
    // The targeted queue key never appears among its own sibling holds.
    if (result.status !== 'acquired') throw new Error('expected acquired');
    expect(result.scope.holds.some(hold => hold.claimKey === 'queue:RQ-S')).toBe(false);
  });

  it('carries sibling scope holds on a conflict and drops expired holds', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-Y', ['queue:RQ-Y', 'repo:a/b', 'repo:e/f']);
    acquire('queue:RQ-Y', 'worker-1', 600_000, 'op-yq', root);
    acquire('repo:a/b', 'worker-1', 600_000, 'op-yr', root);
    // repo:e/f is held but already expired at the claim instant: not a live hold.
    acquire('repo:e/f', 'worker-9', 1_000, 'op-ye', root);
    const conflict = claimBusWorkJob({ root, now: NOW + 2_000, job: 'RQ-Y', owner: 'worker-2', leaseMs: 600_000, id: 'op-y2' });
    expect(conflict).toMatchObject({ status: 'conflict',
      holder: { owner: 'worker-1', claimKey: 'queue:RQ-Y' },
      scope: { source: 'available',
        holds: [{ claimKey: 'repo:a/b', owner: 'worker-1', leaseUntil: NOW + 600_000 }] } });
  });

  it('reports the full hold map on refused outcomes', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-H', ['queue:RQ-H', 'repo:a/b'], 'a/b');
    postStatus(root, 'RQ-H', 'running');
    postWork(root, 'RQ-U', ['queue:RQ-U', 'repo:c/d'], 'c/d');
    postWork(root, 'RQ-E2', []);
    // Live holds across the running job's declared keys — the queue key a
    // worker would claim and a sibling repo scope — must surface on the
    // refusal itself, queue key included.
    acquire('queue:RQ-H', 'runner-9', 600_000, 'op-hq', root);
    acquire('repo:a/b', 'holder-1', 600_000, 'op-hr', root);
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-H', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'job-not-open',
        scope: { source: 'available', holds: [
          { claimKey: 'queue:RQ-H', owner: 'runner-9', leaseUntil: NOW + 600_000 },
          { claimKey: 'repo:a/b', owner: 'holder-1', leaseUntil: NOW + 600_000 }] } });
    // An undeclared --key refuses with the same full map over declared keys.
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-U', owner: 'w', leaseMs: 1_000, key: 'queue:OTHER' }))
      .toMatchObject({ status: 'refused', reason: 'undeclared-key',
        scope: { source: 'available', holds: [] } });
    // A keyless job reports an honest empty hold map, never a missing scope.
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-E2', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'no-claim-keys',
        scope: { source: 'available', holds: [] } });
  });

  it('keeps scope honest when the coordination table is unreadable', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-B', ['queue:RQ-B']);
    postStatus(root, 'RQ-B', 'blocked');
    postWork(root, 'RQ-O2', ['queue:RQ-O2']);
    // A live claim creates the store file, then corruption makes every
    // coordination read unavailable — holds stay unknown, never a free set.
    acquire('repo:z/z', 'holder-9', 600_000, 'op-z', root);
    writeFileSync(join(root, 'coordination', 'claims.json'), 'corrupt');
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-B', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'job-not-open',
        scope: { source: 'unavailable', holds: [] } });
    // The post-attempt failure path carries the same honest scope.
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-O2', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'unavailable', reason: 'claim-unavailable',
        scope: { source: 'unavailable', holds: [] } });
  });

  it('refuses malformed input before touching the feed', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-I', ['queue:RQ-I']);
    for (const bad of [
      { job: 'bad job', owner: 'w', leaseMs: 1 },
      { job: 'RQ-I', owner: 'bad owner', leaseMs: 1 },
      { job: 'RQ-I', owner: 'w', leaseMs: 0 },
      { job: 'RQ-I', owner: 'w', leaseMs: 3_600_001 },
      { job: 'RQ-I', owner: 'w', leaseMs: 1.5 },
      { job: 'RQ-I', owner: 'w', leaseMs: 1, key: 'bogus' },
    ]) {
      expect(claimBusWorkJob({ root, now: NOW, ...bad })).toMatchObject({ status: 'invalid' });
    }
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('maps a refused or unreadable feed honestly instead of claiming blind', () => {
    const root = tempDir('v2jobclaim-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-NP', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-NP'] };
    expect(appendBusInbox({ id: 'w-noprovider', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-NP', owner: 'w', leaseMs: 1_000 }))
      .toEqual({ status: 'refused', reason: 'work-feed-missing-provider', skipped: 0 });
    // A damaged inbox snapshot makes the feed unavailable, never a guessed claim.
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'corrupt');
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-NP', owner: 'w', leaseMs: 1_000 }))
      .toEqual({ status: 'unavailable', reason: 'work-feed-unavailable' });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('carries the tolerant scan\'s damaged-row count on every feed-resolved outcome', () => {
    const root = tempDir('v2jobclaim-');
    postWork(root, 'RQ-SK', ['queue:RQ-SK']);
    postWork(root, 'RQ-SK-DONE', ['queue:RQ-SK-DONE']);
    postStatus(root, 'RQ-SK-DONE', 'done');
    // An opaque note is the row torn below: the work jobs still project and
    // the claim proceeds, but every outcome reports the row the scan skipped
    // — a skipped work.status could have moved the job out of the open set.
    appendBusInbox({ id: 'sk-note', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'opaque' } }, { root, now: () => NOW });
    damageBusInboxRow(root, 3);
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-SK', owner: 'worker-1', leaseMs: 600_000 }))
      .toMatchObject({ status: 'acquired', skipped: 1 });
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-SK-DONE', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'job-not-open', skipped: 1 });
    expect(claimBusWorkJob({ root, now: NOW, job: 'RQ-SK', owner: 'worker-2', leaseMs: 600_000 }))
      .toMatchObject({ status: 'conflict', skipped: 1 });
    // A refused feed still reports the damaged rows its scan proved.
    const refused = tempDir('v2jobclaim-');
    const post = { kind: 'work.post', jobId: 'RQ-NP', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-NP'] };
    expect(appendBusInbox({ id: 'sk-np', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root: refused, now: () => NOW }).status).toBe('posted');
    appendBusInbox({ id: 'sk-note2', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'opaque' } }, { root: refused, now: () => NOW });
    damageBusInboxRow(refused, 1);
    expect(claimBusWorkJob({ root: refused, now: NOW, job: 'RQ-NP', owner: 'w', leaseMs: 1_000 }))
      .toMatchObject({ status: 'refused', reason: 'work-feed-missing-provider', skipped: 1 });
  });
});

describe('claimNextBusWorkJob', () => {
  const postWork = (root: string, jobId: string, claimKeys: string[], repo = 'a/b', to = 'leaders', at = NOW,
    from = 'agent-1', priority: 'P0' | 'P1' | 'P2' | 'P3' = 'P2') => {
    const body = { kind: 'work.post', jobId, title: `Job ${jobId}`, repo, claimKeys, provider: 'devin' };
    const posted = appendBusInbox({ id: `wn-post-${jobId}`, from, to, priority,
      ttl: 86_400_000, body }, { root, now: () => at });
    expect(posted.status).toBe('posted');
  };
  const postStatus = (root: string, jobId: string, status: string) => {
    const body = { kind: 'work.status', jobId, status };
    const posted = appendBusInbox({ id: `wn-status-${jobId}-${status}`, from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body }, { root, now: () => NOW });
    expect(posted.status).toBe('posted');
  };

  it('claims the newest claimable job in one step and lands the lease', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-OLD', ['queue:RQ-OLD'], 'a/b', 'leaders', NOW - 2_000);
    postWork(root, 'RQ-NEW', ['queue:RQ-NEW', 'repo:c/d'], 'c/d', 'leaders', NOW - 1_000);
    postWork(root, 'RQ-DONE', ['queue:RQ-DONE'], 'a/b', 'leaders', NOW);
    postStatus(root, 'RQ-DONE', 'done');
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      job: { id: 'RQ-NEW', owner: 'agent-1', repo: 'c/d', title: 'Job RQ-NEW', status: 'queued' },
      scope: { source: 'missing', holds: [] },
      claim: { claimKey: 'queue:RQ-NEW', owner: 'worker-1', leaseMs: 600_000, leaseUntil: NOW + 600_000 } });
    if (result.status !== 'acquired') throw new Error('expected acquired');
    expect(result.claim.token).toMatch(TOKEN_RE);
    const listed = listCoordination(root, NOW);
    expect(listed.claims).toEqual([expect.objectContaining({ origin: 'resource', key: 'queue:RQ-NEW',
      owner: 'worker-1', live: true })]);
  });

  it('claims a job\'s sibling free key when the preferred one is held', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-MULTI', ['queue:RQ-MULTI', 'repo:a/b'], 'a/b');
    // The queue key is held by another participant; complete hold coverage
    // proves repo:a/b free, so the claim lands on the sibling key directly —
    // the held key is never attempted.
    acquire('queue:RQ-MULTI', 'other-owner', 600_000, 'op-hold', root);
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      claim: { claimKey: 'repo:a/b', owner: 'worker-1' } });
  });

  it('reports held work honestly on a drained well', () => {
    const root = tempDir('v2jobnext-');
    // Every declared key of RQ-HELD is leased to someone else: complete hold
    // coverage proves it, so the candidate counts held with no attempt spent.
    postWork(root, 'RQ-HELD', ['queue:RQ-HELD', 'repo:a/b'], 'a/b');
    acquire('queue:RQ-HELD', 'worker-9', 600_000, 'op-h1', root);
    acquire('repo:a/b', 'worker-9', 600_000, 'op-h2', root);
    // A keyless job and a terminal job are not candidates at all.
    postWork(root, 'RQ-EMPTY', [], 'a/b');
    postWork(root, 'RQ-DONE', ['queue:RQ-DONE'], 'a/b');
    postStatus(root, 'RQ-DONE', 'done');
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toEqual({ status: 'empty', candidates: 1, held: 1, attempted: 0, skipped: 0 });
    const dry = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000, jobId: 'RQ-EMPTY' });
    expect(dry).toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
  });

  it('claims a job held only by the requester\'s own team lease', () => {
    const root = tempDir('v2jobnext-');
    // Complete hold coverage proves repo:a/b held — but the only blocker is
    // worker-1's own team lease, the one pair acquireCoordination exempts,
    // so the candidate is not held for this requester: the walk spends one
    // attempt and lands the resource claim.
    postWork(root, 'RQ-TEAM', ['repo:a/b'], 'a/b');
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'a/b', path: 'src' }), owner: 'worker-1',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-own',
      teamTarget: { repo: 'a/b', path: 'src' }, now: NOW });
    expect(team.status).toBe('acquired');
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      job: { id: 'RQ-TEAM' }, claim: { claimKey: 'repo:a/b', owner: 'worker-1' } });
  });

  it('still counts a job held by another owner\'s team lease as held', () => {
    const root = tempDir('v2jobnext-');
    // The exemption is same-owner only: worker-9's team lease blocks
    // worker-1's acquire exactly like any other live hold, so the
    // owner-agnostic coverage verdict stands and no attempt is spent.
    postWork(root, 'RQ-TEAM-OTHER', ['repo:a/b'], 'a/b');
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'a/b', path: 'src' }), owner: 'worker-9',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-other',
      teamTarget: { repo: 'a/b', path: 'src' }, now: NOW });
    expect(team.status).toBe('acquired');
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toEqual({ status: 'empty', candidates: 1, held: 1, attempted: 0, skipped: 0 });
  });

  it('still counts a job held by the requester\'s own non-team claim as held', () => {
    const root = tempDir('v2jobnext-');
    // Same owner is not enough — only a team-origin row is exempt. A live
    // resource claim the requester already holds on the key conflicts with
    // its own re-acquire, so the candidate stays held with no attempt.
    postWork(root, 'RQ-SELF', ['repo:a/b'], 'a/b');
    acquire('repo:a/b', 'worker-1', 600_000, 'op-self', root);
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toEqual({ status: 'empty', candidates: 1, held: 1, attempted: 0, skipped: 0 });
  });

  it('claims the exempt-held key when a sibling key is held for real', () => {
    const root = tempDir('v2jobnext-');
    // repo:a/b is held only by worker-1's team lease (exempt); repo:c/d is
    // held by worker-9's resource claim (blocking). Coverage proves both
    // held, the recheck finds repo:a/b acquirable, and the walk lands it.
    postWork(root, 'RQ-MIXED', ['repo:a/b', 'repo:c/d'], 'a/b');
    const team = acquireCoordination({ root, origin: 'team',
      key: teamClaimKey({ repo: 'a/b', path: 'src' }), owner: 'worker-1',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-ev-mix',
      teamTarget: { repo: 'a/b', path: 'src' }, now: NOW });
    expect(team.status).toBe('acquired');
    acquire('repo:c/d', 'worker-9', 600_000, 'op-mix', root);
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000 });
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      job: { id: 'RQ-MIXED' }, claim: { claimKey: 'repo:a/b', owner: 'worker-1' } });
  });

  it('tries unheld-looking keys before provably-held ones under truncated hold coverage', () => {
    const root = tempDir('v2jobnext-');
    // RQ-T announces first so its holds land before the join's cap. RQ-FILLER's
    // two claim keys both overlap the same seeded repo rows, so a few hundred
    // rows push the hold join past its bound: coverage reads truncated,
    // freeKeys stays null, yet heldKeys still names the shown-held queue key.
    postWork(root, 'RQ-T', ['queue:RQ-T', 'repo:t/free'], 'a/b', 'leaders', NOW - 1_000);
    postWork(root, 'RQ-FILLER', ['repo:filler/x', 'path:filler/x:**'], 'filler/x', 'leaders', NOW);
    mkdirSync(join(root, 'coordination'), { recursive: true, mode: 0o700 });
    const seeded = [{ key: 'queue:RQ-T', owner: 'other-owner' }];
    for (let i = 0; i < 600; i += 1) seeded.push({ key: 'repo:filler/x', owner: `filler-${i}` });
    writeFileSync(join(root, 'coordination', 'claims.json'), JSON.stringify({
      version: 1,
      claims: seeded.map((row, i) => ({ origin: 'resource', ...row,
        token: i.toString(16).padStart(64, '0'), leaseMs: 600_000, leaseUntil: NOW + 600_000,
        state: 'live', sourceId: `seed-${i}`, repo: null, branch: null, path: null })),
      statuses: [],
    }), { mode: 0o600 });
    // queue:RQ-T is provably held but repo:t/free shows no hold; truncated
    // coverage cannot prove it free either, so the unheld-looking key leads
    // and the held key is only a last resort — one attempt, not two.
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000, jobId: 'RQ-T' });
    expect(result).toMatchObject({ status: 'acquired', attempted: 1,
      claim: { claimKey: 'repo:t/free', owner: 'worker-1' } });
  });

  it('narrows the candidate set with the feed filters', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-FILTER-A', ['queue:RQ-FILTER-A'], 'a/b', 'leaders', NOW - 4_000);
    postWork(root, 'RQ-FILTER-C', ['queue:RQ-FILTER-C'], 'e/f', 'agent:atlas', NOW - 3_000);
    postWork(root, 'RQ-FILTER-B', ['queue:RQ-FILTER-B'], 'c/d', 'crew', NOW - 2_000);
    postWork(root, 'RQ-FILTER-D', ['queue:RQ-FILTER-D'], 'g/h', 'fleet', NOW - 1_000);
    // The --job filter keeps only the named job; the address filter keeps
    // only announcements addressed to the ref under the pending-work rule —
    // C is older than B, so the to-filter is what selects it.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, jobId: 'RQ-FILTER-A' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-FILTER-A' } });
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, to: 'agent:atlas' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-FILTER-C' } });
    // A ref no announcement addresses is an honest empty, never a widened claim.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, to: 'agent:ghost' }))
      .toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
    // Repo and contains narrow the same way the feed filters do.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, repo: 'C/D' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-FILTER-B', repo: 'c/d' } });
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, contains: 'filter-d' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-FILTER-D' } });
  });

  it('claims only jobs whose announcement carried the requested priority band', () => {
    const root = tempDir('v2jobnext-');
    // The newest job is P3; the P0 job is older — without the band filter the
    // walk would take the newer one first.
    postWork(root, 'RQ-PRIO-OLD', ['queue:RQ-PRIO-OLD'], 'a/b', 'leaders', NOW - 2_000, 'agent-1', 'P0');
    postWork(root, 'RQ-PRIO-NEW', ['queue:RQ-PRIO-NEW'], 'a/b', 'leaders', NOW - 1_000, 'agent-1', 'P3');
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, priority: 'P0' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-PRIO-OLD' } });
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, priority: 'P3' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-PRIO-NEW' } });
    // A band nothing announced is an honest dry well, never a widened claim.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, priority: 'P1' }))
      .toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
  });

  it('keeps only the two-way exchange the agent and one peer name', () => {
    const root = tempDir('v2jobnext-');
    for (const handle of ['atlas', 'bee', 'cat']) {
      expect(registerAgentIdentity({ handle }, { root }).status).toBe('created');
    }
    // The atlas<->bee exchange in both directions — bee's post to atlas is
    // the newer leg — beside announcements that share only one endpoint or
    // none: a third-party post to atlas, a room-addressed post and the
    // agent's own self-addressed post. Mixed ref spellings on the posted
    // labels prove the pairwise resolves through the registry like every
    // other bus --with read.
    postWork(root, 'RQ-W-OUT', ['queue:RQ-W-OUT'], 'c/d', 'agent:bee', NOW - 4_000, 'atlas');
    postWork(root, 'RQ-W-EXCH', ['queue:RQ-W-EXCH'], 'a/b', 'agent:atlas', NOW - 3_000, 'agent:bee');
    postWork(root, 'RQ-W-3PTY', ['queue:RQ-W-3PTY'], 'e/f', 'agent:atlas', NOW - 2_000, 'cat');
    postWork(root, 'RQ-W-ROOM', ['queue:RQ-W-ROOM'], 'g/h', 'group:eng:alerts', NOW - 1_500, 'bee');
    postWork(root, 'RQ-W-SELF', ['queue:RQ-W-SELF'], 'i/j', 'agent:atlas', NOW - 1_000, 'atlas');
    // Both legs of the exchange are candidates, newest first: the peer's
    // post to the agent claims even though a newer third-party post to the
    // same agent and the agent's own self-post sit ahead of it in the feed.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      to: 'agent:atlas', with: 'bee' }))
      .toMatchObject({ status: 'acquired', attempted: 1, job: { id: 'RQ-W-EXCH' } });
    // The agent's own outbound leg pairs too — pinned by --job it claims
    // where the addressed-to filter alone never would.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      to: 'agent:atlas', with: 'bee', jobId: 'RQ-W-OUT' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-W-OUT' } });
    // A third-party announcement to the agent, a room address and a peer
    // nothing pairs with are honest empty scans, never widened claims.
    for (const filters of [
      { jobId: 'RQ-W-3PTY' }, { jobId: 'RQ-W-ROOM' }, { jobId: 'RQ-W-SELF' },
    ]) {
      expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
        to: 'agent:atlas', with: 'bee', ...filters }))
        .toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
    }
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      to: 'agent:atlas', with: 'ghost' }))
      .toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
    // With no addressed agent there is no exchange for the peer to bind.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, with: 'bee' }))
      .toEqual({ status: 'invalid', reason: 'invalid-with', attempted: 0 });
  });

  it('drops jobs the excluded announcer posted under the same identity rule', () => {
    const root = tempDir('v2jobnext-');
    // agent-1 announces the newest job; agent-2 and agent-10 announce the two
    // older ones. Excluding agent-1 must skip to agent-2's job — and agent-10's
    // label is a different identity, so it is never caught by a prefix match.
    postWork(root, 'RQ-EX-NEW', ['queue:RQ-EX-NEW'], 'a/b', 'leaders', NOW - 1_000, 'agent-1');
    postWork(root, 'RQ-EX-MID', ['queue:RQ-EX-MID'], 'a/b', 'leaders', NOW - 2_000, 'agent-2');
    postWork(root, 'RQ-EX-OLD', ['queue:RQ-EX-OLD'], 'a/b', 'leaders', NOW - 3_000, 'agent-10');
    const result = claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      excludeAnnouncer: 'agent-1' });
    expect(result).toMatchObject({ status: 'acquired', job: { id: 'RQ-EX-MID', owner: 'agent-2' } });
    // Excluding every announcer left drains the well honestly — the excluded
    // jobs are not candidates, so the counts stay observed, never guessed.
    const dry = claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      excludeAnnouncer: 'agent-1', announcer: 'agent-1' });
    expect(dry).toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
    // agent-10's job survives an agent-1 exclusion: exact-label matching, not a
    // prefix, so a near-miss label never widens the drop.
    const near = claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      excludeAnnouncer: 'agent-1', jobId: 'RQ-EX-OLD' });
    expect(near).toMatchObject({ status: 'acquired', job: { id: 'RQ-EX-OLD', owner: 'agent-10' } });
  });

  it('narrows candidates and the leased key by claim-key overlap', () => {
    const root = tempDir('v2jobnext-');
    // Each job pairs a queue slot with one repo/path scope; the queue key
    // never crosses kinds, so --key decides both which jobs are candidates
    // and which declared key the lease lands on.
    postWork(root, 'RQ-KEY-A', ['queue:RQ-KEY-A', 'repo:a/b'], 'a/b', 'leaders', NOW - 3_000);
    postWork(root, 'RQ-KEY-B', ['queue:RQ-KEY-B', 'repo:c/d'], 'c/d', 'leaders', NOW - 2_000);
    postWork(root, 'RQ-KEY-C', ['queue:RQ-KEY-C', 'path:e/f:src/**'], 'e/f', 'leaders', NOW - 1_000);

    // repo:a/b overlaps only RQ-KEY-A's repo:a/b declaration — the newest
    // job RQ-KEY-C is not a candidate, and the lease lands on repo:a/b even
    // though the default order would prefer the non-overlapping queue slot.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, claimKey: 'repo:a/b' }))
      .toMatchObject({ status: 'acquired', attempted: 1,
        job: { id: 'RQ-KEY-A' }, claim: { claimKey: 'repo:a/b', owner: 'w' } });

    // A path query matches the overlapping path glob in the same repo —
    // RQ-KEY-C's lease lands on its path key, never the queue slot.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, claimKey: 'path:e/f:src/deep/**' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-KEY-C' }, claim: { claimKey: 'path:e/f:src/**' } });

    // queue: queries match same-kind keys only: RQ-KEY-B is the sole
    // candidate and its queue slot is the only overlapping declared key.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, claimKey: 'queue:RQ-KEY-B' }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-KEY-B' }, claim: { claimKey: 'queue:RQ-KEY-B' } });

    // A well-formed key nothing declares is an honest dry well.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, claimKey: 'repo:z/z' }))
      .toEqual({ status: 'empty', candidates: 0, held: 0, attempted: 0, skipped: 0 });
  });

  it('counts a job held when its overlapping keys are held and never leases a non-overlapping sibling', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-KEY-H', ['queue:RQ-KEY-H', 'repo:a/b'], 'a/b', 'leaders', NOW - 1_000);
    // repo:a/b — the only key overlapping the query — is leased to someone
    // else; the queue slot stays free but is out of scope, so the walk
    // counts the candidate held with no attempt and never leases it.
    acquire('repo:a/b', 'other-owner', 600_000, 'op-key-hold', root);
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, claimKey: 'repo:a/b' }))
      .toEqual({ status: 'empty', candidates: 1, held: 1, attempted: 0, skipped: 0 });
    expect(listCoordination(root, NOW).claims).toEqual([
      expect.objectContaining({ key: 'repo:a/b', owner: 'other-owner' })]);

    // The same job is still claimable unfiltered — the queue slot is free —
    // proving the held verdict was the in-scope accounting, not a dry well.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, jobId: 'RQ-KEY-H' }))
      .toMatchObject({ status: 'acquired', attempted: 1, claim: { claimKey: 'queue:RQ-KEY-H' } });
  });

  it('refuses malformed input before touching the feed', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-I', ['queue:RQ-I']);
    for (const bad of [
      { owner: 'bad owner', leaseMs: 1_000 },
      { owner: 'w', leaseMs: 0 },
      { owner: 'w', leaseMs: 3_600_001 },
      { owner: 'w', leaseMs: 1_000, repo: 'not a repo' },
      { owner: 'w', leaseMs: 1_000, provider: 'bogus' as never },
      { owner: 'w', leaseMs: 1_000, priority: 'P4' as never },
      { owner: 'w', leaseMs: 1_000, priority: 'p0' as never },
      { owner: 'w', leaseMs: 1_000, tier: 'bogus' as never },
      { owner: 'w', leaseMs: 1_000, result: 'bogus' as never },
      { owner: 'w', leaseMs: 1_000, jobId: 'bad job' },
      { owner: 'w', leaseMs: 1_000, to: 'bad to' },
      { owner: 'w', leaseMs: 1_000, announcer: 'bad announcer' },
      { owner: 'w', leaseMs: 1_000, excludeAnnouncer: 'bad announcer' },
      { owner: 'w', leaseMs: 1_000, to: 'agent:atlas', with: 'bad peer' },
      { owner: 'w', leaseMs: 1_000, with: 'agent:bee' },
      { owner: 'w', leaseMs: 1_000, id: 'bad id' },
      { owner: 'w', leaseMs: 1_000, channel: 'Bad Channel' },
      { owner: 'w', leaseMs: 1_000, topic: 'Bad Topic' },
      { owner: 'w', leaseMs: 1_000, since: -1 },
      { owner: 'w', leaseMs: 1_000, before: 1.5 },
      { owner: 'w', leaseMs: 1_000, contains: '   ' },
      { owner: 'w', leaseMs: 1_000, contains: 'x'.repeat(513) },
      { owner: 'w', leaseMs: 1_000, claimKey: 'bogus' },
      { owner: 'w', leaseMs: 1_000, claimKey: 'path:' },
    ]) {
      expect(claimNextBusWorkJob({ root, now: NOW, ...bad })).toMatchObject({ status: 'invalid', attempted: 0 });
    }
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('maps a refused or unreadable feed honestly instead of claiming blind', () => {
    const root = tempDir('v2jobnext-');
    // A work.post with no provider and no registry hint refuses the whole feed.
    const post = { kind: 'work.post', jobId: 'RQ-NP', title: 'T', repo: 'a/b', claimKeys: ['queue:RQ-NP'] };
    expect(appendBusInbox({ id: 'wn-noprovider', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: post }, { root, now: () => NOW }).status).toBe('posted');
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000 }))
      .toEqual({ status: 'refused', reason: 'work-feed-missing-provider', attempted: 0, skipped: 0 });
    // A damaged inbox snapshot makes the feed unavailable, never a guessed claim.
    writeFileSync(join(root, 'bus-inbox', 'messages.json'), 'corrupt');
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000 }))
      .toEqual({ status: 'unavailable', reason: 'work-feed-unavailable', attempted: 0 });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('reports the candidate scan\'s damaged-row count on acquired and empty verdicts', () => {
    const root = tempDir('v2jobnext-');
    postWork(root, 'RQ-SK-A', ['queue:RQ-SK-A'], 'a/b', 'leaders', NOW - 2_000);
    postWork(root, 'RQ-SK-B', ['queue:RQ-SK-B'], 'a/b', 'leaders', NOW - 1_000);
    // The torn row is opaque traffic: both jobs still project, but every
    // verdict says the candidate set was scanned over one damaged row — a
    // skipped work.post could have announced work the scan never saw.
    appendBusInbox({ id: 'skn-note', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'opaque' } }, { root, now: () => NOW });
    damageBusInboxRow(root, 2);
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 600_000 }))
      .toMatchObject({ status: 'acquired', attempted: 1, job: { id: 'RQ-SK-B' }, skipped: 1 });
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 600_000 }))
      .toMatchObject({ status: 'acquired', job: { id: 'RQ-SK-A' }, skipped: 1 });
    // The drained well is only proven over the rows the tolerant scan verified.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 600_000 }))
      .toEqual({ status: 'empty', candidates: 2, held: 2, attempted: 0, skipped: 1 });
  });

  it('stops the attempt walk at the budget and reports capped, never a proven dry well', async () => {
    const root = tempDir('v2jobnext-');
    // Seed both stores through their real writers so the private-path
    // checks pass, then lay the fixtures down as whole files — one write
    // each instead of a hundred store mutations.
    expect(appendBusInbox({ id: 'cap-seed', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'seed' } }, { root, now: () => NOW }).status)
      .toBe('posted');
    expect(acquireCoordination({ root, origin: 'resource', key: 'queue:cap-seed', owner: 'seed',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'cap-seed', now: NOW }).status)
      .toBe('acquired');
    // Sixteen repo scopes every job declares; each repo holds one disjoint
    // literal path claim — a `repo:` claim key overlaps every path claim in
    // its repo, so each declared key emits one blocking hold and every
    // acquire attempt still answers conflict.
    const repos = Array.from({ length: 16 }, (_, i) => `cap/${String(i).padStart(2, '0')}`);
    const keys = repos.map(repo => `repo:${repo}`);
    const claims = repos.map((repo, r) => ({ origin: 'resource' as const, key: `path:${repo}:f0`,
      owner: 'other-owner', token: r.toString(16).padStart(64, '0'), leaseMs: 600_000,
      leaseUntil: NOW + 600_000, state: 'live' as const, sourceId: `cap-src-${r}`,
      repo: null, branch: null, path: null, started: new Date(NOW).toISOString() }));
    writeFileSync(join(root, 'coordination', 'claims.json'),
      JSON.stringify({ version: 1, claims, statuses: [] }));
    // Sixty-five done jobs posted first emit 65×16 = 1040 holds — past the
    // claims join's 1024 bound — so the open jobs posted after show
    // truncated coverage: claimable stays null and every declared key is
    // attempted rather than skipped as provably held.
    const rows: { cursor: number; receivedAt: number; envelope: unknown }[] = [];
    const push = (id: string, at: number, body: unknown) => {
      rows.push({ cursor: rows.length + 1, receivedAt: at,
        envelope: { id, from: 'agent-1', to: 'leaders', priority: 'P2', ttl: 86_400_000, body } });
    };
    const post = (jobId: string) => ({ kind: 'work.post', jobId, title: `Job ${jobId}`,
      repo: 'a/b', claimKeys: keys, provider: 'devin' });
    for (let i = 0; i < 65; i++) {
      push(`capf-p${i}`, NOW - 20_000 + i, post(`RQ-CAP-F${i}`));
      push(`capf-s${i}`, NOW, { kind: 'work.status', jobId: `RQ-CAP-F${i}`, status: 'done' });
    }
    for (let i = 0; i < 3; i++) push(`capt-p${i}`, NOW - 1_000 + i, post(`RQ-CAP-T${i}`));
    writeFileSync(join(root, 'bus-inbox', 'messages.json'),
      JSON.stringify({ version: 2, highWater: rows.length, rows }));
    // Two candidates burn the whole 32-attempt budget on conflicted keys;
    // the third is never reached, so the walk answers capped — the same
    // observed totals as empty but an honest early stop, not a dry well.
    expect(claimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000 }))
      .toEqual({ status: 'capped', candidates: 3, held: 2, attempted: 32, skipped: 0 });
    // Every attempt conflicted, so the walk acquired nothing.
    expect(listCoordination(root, NOW).claims).toHaveLength(16);
    // The budget is per call and the wait treats capped as retryable: the
    // poll keeps polling one bounded pass at a time and still answers the
    // honest timeout end state with the proven scan coverage.
    expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs: 30 }))
      .toEqual({ status: 'timeout', skipped: 0 });
    // Seeds about 140 bus rows and walks 32 conflicted attempts; took 5.8 s on a
    // loaded macOS runner, past the 5 s unit-lane timeout (Mac exhaustive 1/4,
    // run 49843570037).
  }, 30_000);
});

describe('waitClaimNextBusWorkJob', () => {
  const postWork = (root: string, jobId: string, claimKeys: string[], at = NOW) => {
    const body = { kind: 'work.post', jobId, title: `Job ${jobId}`, repo: 'a/b', claimKeys, provider: 'devin' };
    const posted = appendBusInbox({ id: `ww-post-${jobId}`, from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body }, { root, now: () => at });
    expect(posted.status).toBe('posted');
  };

  it('claims a job announced while the wait is pending', async () => {
    const root = tempDir('v2jobwait-');
    const waiting = waitClaimNextBusWorkJob({ root, now: NOW, owner: 'worker-1', leaseMs: 600_000, waitMs: 10_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    postWork(root, 'RQ-WAIT', ['queue:RQ-WAIT']);
    const result = await waiting;
    expect(result).toMatchObject({ status: 'acquired', attempted: expect.any(Number),
      job: { id: 'RQ-WAIT', status: 'queued' },
      claim: { claimKey: 'queue:RQ-WAIT', owner: 'worker-1' } });
    if (result.status !== 'acquired') throw new Error('expected acquired');
    expect(result.claim.token).toMatch(TOKEN_RE);
    expect(listCoordination(root, NOW).claims).toEqual([expect.objectContaining({ key: 'queue:RQ-WAIT',
      owner: 'worker-1', live: true })]);
  });

  it('times out on a dry well and reports cancelled on abort', async () => {
    const root = tempDir('v2jobwait-');
    // A non-open job is never a candidate, so the well stays dry.
    postWork(root, 'RQ-WAIT-DONE', ['queue:RQ-WAIT-DONE']);
    appendBusInbox({ id: 'ww-status-done', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'work.status', jobId: 'RQ-WAIT-DONE', status: 'done' } },
      { root, now: () => NOW });
    expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs: 30 }))
      .toEqual({ status: 'timeout', skipped: 0 });
    const controller = new AbortController();
    const waiting = waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs: 10_000 },
      controller.signal);
    controller.abort();
    // The first poll completes before the abort lands, so the cancelled end
    // state still carries the proven coverage of that finished scan.
    expect(await waiting).toEqual({ status: 'cancelled', skipped: 0 });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('applies the filters on every poll rather than claiming what they hide', async () => {
    const root = tempDir('v2jobwait-');
    const waiting = waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000,
      waitMs: 400, jobId: 'RQ-WAIT-FILTER' });
    await new Promise(resolve => setTimeout(resolve, 50));
    // A job the filter excludes lands mid-wait and still never becomes a
    // candidate — the wait times out honestly instead of widening the claim.
    postWork(root, 'RQ-WAIT-OTHER', ['queue:RQ-WAIT-OTHER']);
    expect(await waiting).toEqual({ status: 'timeout', skipped: 0 });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('rejects a malformed wait before polling and passes claim-invalid through', async () => {
    const root = tempDir('v2jobwait-');
    postWork(root, 'RQ-WAIT-I', ['queue:RQ-WAIT-I']);
    for (const waitMs of [0, -1, 1.5, 300_001, Number.NaN]) {
      expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs }))
        .toEqual({ status: 'invalid', reason: 'invalid-wait', attempted: 0 });
    }
    // A bad claim argument fails on the first poll, never after the deadline.
    expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'bad owner', leaseMs: 1_000, waitMs: 10_000 }))
      .toMatchObject({ status: 'invalid', reason: 'invalid-owner', attempted: 0 });
    expect(listCoordination(root, NOW).claims).toHaveLength(0);
  });

  it('carries the last completed poll\'s damaged-row count on timeout, and none when no poll ran', async () => {
    const root = tempDir('v2jobwait-');
    // The torn row is opaque traffic: the well stays dry and every finished
    // poll proves the same one-row coverage gap behind its empty verdict.
    appendBusInbox({ id: 'wk-note', from: 'agent-1', to: 'leaders', priority: 'P2',
      ttl: 86_400_000, body: { kind: 'note', text: 'opaque' } }, { root, now: () => NOW });
    damageBusInboxRow(root, 0);
    expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs: 30 }))
      .toEqual({ status: 'timeout', skipped: 1 });
    // An abort before the first poll completes proves no coverage at all —
    // the cancelled end state stays bare rather than inventing a count.
    const controller = new AbortController();
    controller.abort();
    expect(await waitClaimNextBusWorkJob({ root, now: NOW, owner: 'w', leaseMs: 1_000, waitMs: 10_000 },
      controller.signal))
      .toEqual({ status: 'cancelled' });
  });
});

// ─── HTTP surface ────────────────────────────────────────────────────

const HTTP_PATH = '/api/verse/agent-bus';
const HTTP_TOKEN = 'fake-http-token';

describe('POST /api/verse/agent-bus claim operations', () => {
  let home: string;
  let now: number;
  beforeEach(() => {
    home = tempDir('v2claim-http-');
    vi.stubEnv('ASHLR_HOME', join(home, 'ashlr'));
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
  });

  async function http(method: 'GET' | 'POST', body?: unknown, authorized = true, allowDispatch = true) {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]) as unknown as IncomingMessage;
    req.url = HTTP_PATH;
    req.method = method;
    req.headers = { 'content-type': 'application/json', ...(authorized ? { 'x-ashlr-token': HTTP_TOKEN } : {}) };
    let status = 0;
    let wire: unknown;
    const res = {
      headersSent: false,
      writeHead(this: { headersSent: boolean }, code: number) { status = code; this.headersSent = true; },
      end(payload: string) { wire = JSON.parse(payload); },
    } as unknown as ServerResponse;
    const ctx = { cfg: {}, token: HTTP_TOKEN, allowDispatch, readSession: { id: 'fake-session', expiresAt: now + 60_000 } } as VerseApiContext;
    expect(await handleAgentBusApi(ctx, req, res, HTTP_PATH, method)).toBe(true);
    return { status, wire };
  }

  const envelope = (id: string, body: unknown) => ({ id, from: 'dot-main', to: 'leaders', priority: 'P2', ttl: 3_600_000, body });

  it('executes acquire/renew/release and returns the unsanitized fencing token', async () => {
    const acquireBody = { kind: 'work.claim', op: 'acquire', claimKey: 'path:ashlrai/phantom:docs/**', owner: 'dot-main', leaseMs: 600_000 };
    const first = await http('POST', envelope('claim-0001', acquireBody));
    expect(first.status).toBe(201);
    expect(first.wire).toMatchObject({ v: 2, status: 'acquired', claim: { claimKey: 'path:ashlrai/phantom:docs/**', owner: 'dot-main', leaseUntil: now + 600_000 } });
    const token = (first.wire as { claim: { token: string } }).claim.token;
    expect(token).toMatch(TOKEN_RE);

    const conflict = await http('POST', envelope('claim-0002', { ...acquireBody, owner: 'other-seat' }));
    expect(conflict.status).toBe(409);
    expect(conflict.wire).toEqual({ v: 2, status: 'conflict', holder: { owner: 'dot-main', claimKey: 'path:ashlrai/phantom:docs/**', leaseUntil: now + 600_000 } });
    expect(JSON.stringify(conflict.wire)).not.toContain(token);

    const renewed = await http('POST', envelope('claim-0003', { kind: 'work.claim', op: 'renew', claimKey: 'path:ashlrai/phantom:docs/**', token, leaseMs: 600_000 }));
    expect(renewed).toMatchObject({ status: 200, wire: { v: 2, status: 'renewed' } });

    const released = await http('POST', envelope('claim-0004', { kind: 'work.release', claimKey: 'path:ashlrai/phantom:docs/**', token, outcome: 'released' }));
    expect(released).toMatchObject({ status: 200, wire: { v: 2, status: 'released', claimKey: 'path:ashlrai/phantom:docs/**' } });
  });

  it('maps invalid claim bodies to 400 and keeps ordinary mail on the append path', async () => {
    const bad = await http('POST', envelope('claim-bad', { kind: 'work.claim', op: 'acquire', claimKey: 'bogus', owner: 'a', leaseMs: 1 }));
    expect(bad).toMatchObject({ status: 400, wire: { v: 2, status: 'invalid' } });

    const note = envelope('note-0001', { kind: 'note', text: 'hello' });
    expect(await http('POST', note)).toMatchObject({ status: 201, wire: { v: 1, status: 'posted', cursor: 1 } });
    // Claim operations never append: the inbox still holds only the note.
    const page = (await http('GET', undefined)).wire as { status: string; nextCursor: number; messages: unknown[] };
    expect(page).toMatchObject({ status: 'ok', nextCursor: 1 });
    expect(page.messages).toHaveLength(1);

    // The mutation gate still applies to claim operations.
    expect(await http('POST', envelope('claim-denied', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', owner: 'a', leaseMs: 1 }), false))
      .toMatchObject({ status: 401 });
    expect(await http('POST', envelope('claim-nodisp', { kind: 'work.claim', op: 'acquire', claimKey: 'queue:Q', owner: 'a', leaseMs: 1 }), true, false))
      .toMatchObject({ status: 404 });
  });
});

// ─── CLI surface ─────────────────────────────────────────────────────

describe('phm agents bus claim', () => {
  let cliBase: string;
  let cliRoot: string;
  let previousRuns: string | undefined;
  beforeEach(() => {
    cliBase = tempDir('v2claim-cli-');
    cliRoot = join(cliBase, 'fleet');
    previousRuns = process.env['ASHLR_RUNS_DIR'];
    process.env['ASHLR_RUNS_DIR'] = join(cliBase, 'runs');
  });
  afterEach(() => {
    if (previousRuns === undefined) delete process.env['ASHLR_RUNS_DIR'];
    else process.env['ASHLR_RUNS_DIR'] = previousRuns;
  });

  async function cli(args: string[], env: NodeJS.ProcessEnv = {}, json = true) {
    const out: string[] = [], err: string[] = [];
    const code = await runAgentsBusUnified([...args, ...(json ? ['--json'] : []), '--root', cliRoot], t => out.push(t), t => err.push(t), env);
    const text = out.length ? out.join('\n') : err.join('\n');
    return { code, json: json && out.length ? JSON.parse(text) : undefined, text };
  }

  it('acquires, conflicts, renews and releases through the shared table', async () => {
    const first = await cli(['claim', 'acquire', '--key', 'repo:ashlrai/phantom', '--lease-ms', '600000', '--owner', 'dot-main', '--id', 'cli-op-1'], { PHM_AGENT_ID: 'dot-main' });
    expect(first.code).toBe(0);
    expect(first.json).toMatchObject({ v: 2, status: 'acquired', claim: { claimKey: 'repo:ashlrai/phantom', owner: 'dot-main' } });
    expect(first.json.claim.token).toMatch(TOKEN_RE);

    const conflict = await cli(['claim', 'acquire', '--key', 'path:ashlrai/phantom:src/**', '--lease-ms', '600000', '--owner', 'other'], { PHM_AGENT_ID: 'other' });
    expect(conflict.code).toBe(1);
    expect(conflict.json).toMatchObject({ v: 2, status: 'conflict', holder: { owner: 'dot-main', claimKey: 'repo:ashlrai/phantom' } });

    const renewed = await cli(['claim', 'renew', '--key', 'repo:ashlrai/phantom', '--token', first.json.claim.token, '--lease-ms', '600000']);
    expect(renewed.code).toBe(0);
    expect(renewed.json).toMatchObject({ v: 2, status: 'renewed' });

    const wrongToken = await cli(['claim', 'release', '--key', 'repo:ashlrai/phantom', '--token', 'f'.repeat(64), '--outcome', 'released']);
    expect(wrongToken.code).toBe(1);
    expect(wrongToken.json).toMatchObject({ v: 2, status: 'mismatched-token' });

    const released = await cli(['claim', 'release', '--key', 'repo:ashlrai/phantom', '--token', first.json.claim.token, '--outcome', 'completed']);
    expect(released.code).toBe(0);
    expect(released.json).toMatchObject({ v: 2, status: 'completed', claimKey: 'repo:ashlrai/phantom' });

    const lost = await cli(['claim', 'release', '--key', 'repo:ashlrai/phantom', '--token', first.json.claim.token, '--outcome', 'released']);
    expect(lost.code).toBe(1);
    expect(lost.json).toMatchObject({ v: 2, status: 'lost' });
  });

  it('defaults the claim owner to PHM_AGENT_ID and prints a human line without --json', async () => {
    const result = await cli(['claim', 'acquire', '--key', 'queue:RQ-CLI', '--lease-ms', '60000'], { PHM_AGENT_ID: 'nova' }, false);
    expect(result.code).toBe(0);
    expect(result.text).toContain('acquired queue:RQ-CLI owner=nova');
    expect(result.text).toContain('token=');
  });

  it('returns 2 for usage errors and invalid claim arguments', async () => {
    expect(await cli(['claim', 'acquire', '--lease-ms', '60000'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'bogus', '--key', 'queue:Q'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'acquire', '--key', 'queue:Q'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'renew', '--key', 'queue:Q', '--token', 'a'.repeat(64)])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'acquire', '--key', 'bogus', '--lease-ms', '60000', '--owner', 'a'], {})).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'acquire', '--key', 'queue:Q', '--lease-ms', '60000'])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --origin and rejects a bad origin', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-CLI-RES',
      owner: 'dot-main', sourceId: 'res-1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'message', key: 'queue:cli-msg-1',
      owner: 'nova', sourceId: 'msg-1:1:1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'board', key: 'board:cli-item',
      owner: 'board-op', sourceId: 'cli-item', ...lease }).status).toBe('acquired');

    const all = await cli(['claim', 'list']);
    expect(all.code).toBe(0);
    expect(all.json.claims.map((row: { origin: string }) => row.origin).sort())
      .toEqual(['board', 'message', 'resource']);

    const messages = await cli(['claim', 'list', '--origin', 'message']);
    expect(messages.code).toBe(0);
    expect(messages.json.claims).toEqual([expect.objectContaining({ origin: 'message', key: 'queue:cli-msg-1' })]);

    const resources = await cli(['claim', 'list', '--origin', 'resource']);
    expect(resources.code).toBe(0);
    expect(resources.json.claims).toEqual([expect.objectContaining({ origin: 'resource', key: 'queue:RQ-CLI-RES' })]);

    const human = await cli(['claim', 'list', '--origin', 'board'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('board:cli-item owner=board-op origin=board');

    // 'queue' is a read-only path-observation class, never a stored claim origin.
    expect(await cli(['claim', 'list', '--origin', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--origin', 'queue'])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --exclude-owner and --contains', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-CLI-RES',
      owner: 'dot-main', sourceId: 'res-1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'message', key: 'queue:cli-msg-1',
      owner: 'nova', sourceId: 'msg-1:1:1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'board', key: 'board:cli-item',
      owner: 'board-op', sourceId: 'cli-item', ...lease }).status).toBe('acquired');

    const others = await cli(['claim', 'list', '--exclude-owner', 'dot-main']);
    expect(others.code).toBe(0);
    expect(others.json.claims.map((row: { owner: string }) => row.owner).sort()).toEqual(['board-op', 'nova']);
    expect(others.json.excludeOwner).toMatchObject({ ref: 'dot-main', registry: 'missing' });

    const text = await cli(['claim', 'list', '--contains', 'cli-msg']);
    expect(text.code).toBe(0);
    expect(text.json.claims).toEqual([expect.objectContaining({ key: 'queue:cli-msg-1' })]);

    const human = await cli(['claim', 'list', '--exclude-owner', 'dot-main'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('excludeOwner=dot-main');

    // Both new flags validate like the rest of the read.
    expect(await cli(['claim', 'list', '--exclude-owner', 'bad owner'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--contains', ''])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --repo and rejects a bad slug', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'repo:ashlrai/phantom',
      owner: 'dot-main', sourceId: 'res-1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'pr:ashlrai/phantom#9',
      owner: 'reviewer', sourceId: 'res-2', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-CLI-RES',
      owner: 'queue-holder', sourceId: 'res-3', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'board', key: 'board:cli-item',
      owner: 'board-op', sourceId: 'cli-item', ...lease }).status).toBe('acquired');

    const listed = await cli(['claim', 'list', '--repo', 'AshlrAI/Phantom']);
    expect(listed.code).toBe(0);
    expect(listed.json.claims.map((row: { key: string }) => row.key).sort())
      .toEqual(['pr:ashlrai/phantom#9', 'repo:ashlrai/phantom']);

    const human = await cli(['claim', 'list', '--repo', 'ashlrai/phantom'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('repo:ashlrai/phantom owner=dot-main');
    expect(human.text).not.toContain('board:cli-item');

    expect(await cli(['claim', 'list', '--repo', 'ashlrai/missing'])).toMatchObject({ code: 0 });
    // A value that is not an owner/name slug is a usage error, like the feed's --repo.
    expect(await cli(['claim', 'list', '--repo', 'not-a-repo'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--repo', 'a/b/c'])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --diverged to claims blocking unreconciled jobs', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: cliRoot, now: () => at });
    // RQ-DIV's complete result lands after its announcement — the
    // reported-done-but-unreconciled verdict; RQ-OK never reports.
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV']), now).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), now).status).toBe('posted');
    expect(append('w-result-div', { kind: 'work.result', jobId: 'RQ-DIV', claimKey: 'queue:RQ-DIV',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, now + 60_000).status).toBe('posted');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-DIV',
      owner: 'dot-main', sourceId: 'res-div', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-OK',
      owner: 'nova', sourceId: 'res-ok', ...lease }).status).toBe('acquired');

    const listed = await cli(['claim', 'list', '--diverged']);
    expect(listed.code).toBe(0);
    expect(listed.json.feed).toBe('ok');
    expect(listed.json.divergedJobs).toBe(1);
    expect(listed.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-DIV']);

    const human = await cli(['claim', 'list', '--diverged'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('claims=1');
    expect(human.text).toContain('feed=ok');
    expect(human.text).toContain('divergedJobs=1');
    expect(human.text).toContain('queue:RQ-DIV');
    expect(human.text).not.toContain('queue:RQ-OK');
  });

  it('filters claim list by --result to claims blocking outcome-reporting jobs', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: cliRoot, now: () => at });
    // RQ-DONE reconciled its complete result into a terminal status and
    // RQ-FLIP's newest result is the later failed receipt — the outcome
    // match is status-blind and reads the newest citation, so complete
    // names RQ-DIV and RQ-DONE while failed names only RQ-FLIP.
    expect(append('w-post-div', post('RQ-DIV', ['queue:RQ-DIV']), now).status).toBe('posted');
    expect(append('w-post-done', post('RQ-DONE', ['queue:RQ-DONE']), now).status).toBe('posted');
    expect(append('w-post-flip', post('RQ-FLIP', ['queue:RQ-FLIP']), now).status).toBe('posted');
    expect(append('w-post-ok', post('RQ-OK', ['queue:RQ-OK']), now).status).toBe('posted');
    expect(append('w-status-done', { kind: 'work.status', jobId: 'RQ-DONE', status: 'done' }, now + 30_000).status).toBe('posted');
    expect(append('w-result-div', { kind: 'work.result', jobId: 'RQ-DIV', claimKey: 'queue:RQ-DIV',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'complete' }, now + 60_000).status).toBe('posted');
    expect(append('w-result-done', { kind: 'work.result', jobId: 'RQ-DONE', claimKey: 'queue:RQ-DONE',
      queueId: 'peer-work-cccccccccccccccccccccccccccccccc',
      receiptId: 'pw-dddddddddddddddddddddddddddddddd', outcome: 'complete' }, now + 60_000).status).toBe('posted');
    expect(append('w-result-flip', { kind: 'work.result', jobId: 'RQ-FLIP', claimKey: 'queue:RQ-FLIP',
      queueId: 'peer-work-eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
      receiptId: 'pw-ffffffffffffffffffffffffffffffff', outcome: 'failed' }, now + 60_000).status).toBe('posted');
    for (const [key, owner, sourceId] of [
      ['queue:RQ-DIV', 'dot-main', 'res-div'],
      ['queue:RQ-DONE', 'nova', 'res-done'],
      ['queue:RQ-FLIP', 'reviewer', 'res-flip'],
      ['queue:RQ-OK', 'worker', 'res-ok'],
    ] as const) {
      expect(acquireCoordination({ root: cliRoot, origin: 'resource', key, owner, sourceId, ...lease }).status)
        .toBe('acquired');
    }

    const listed = await cli(['claim', 'list', '--result', 'complete']);
    expect(listed.code).toBe(0);
    expect(listed.json.feed).toBe('ok');
    expect(listed.json.resultJobs).toBe(2);
    expect(listed.json.claims.map((row: { key: string }) => row.key).sort())
      .toEqual(['queue:RQ-DIV', 'queue:RQ-DONE']);

    const failed = await cli(['claim', 'list', '--result', 'failed']);
    expect(failed.code).toBe(0);
    expect(failed.json.resultJobs).toBe(1);
    expect(failed.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-FLIP']);

    const human = await cli(['claim', 'list', '--result', 'complete'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('claims=2');
    expect(human.text).toContain('feed=ok');
    expect(human.text).toContain('resultJobs=2');
    expect(human.text).toContain('queue:RQ-DIV');
    expect(human.text).not.toContain('queue:RQ-OK');

    // A value outside WORK_RESULT_OUTCOMES is a usage error, like the feed's --result.
    expect(await cli(['claim', 'list', '--result', 'bogus'])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --provider, --status and --tier to claims blocking matching jobs', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    const spec = (tier: string) => ({ tier, scope: 'the scope', acceptance: 'the check' });
    const post = (jobId: string, provider: string, claimKeys: string[], dispatch?: unknown) =>
      ({ kind: 'work.post', jobId, title: 'T', repo: 'a/b', claimKeys, provider,
        ...(dispatch === undefined ? {} : { dispatch }) });
    const append = (id: string, body: unknown, at: number) =>
      appendBusInbox({ id, from: 'agent-1', to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: cliRoot, now: () => at });
    // RQ-DEV announces devin at work tier and moves to running; RQ-CLAUDE
    // announces claude at fast tier and stays queued; RQ-NODISP announces
    // codex-cmp with no dispatch spec and reports done — each attribute
    // names exactly one job, and the no-spec job never matches a tier.
    expect(append('w-post-dev', post('RQ-DEV', 'devin', ['queue:RQ-DEV'], spec('work')), now).status).toBe('posted');
    expect(append('w-post-claude', post('RQ-CLAUDE', 'claude', ['queue:RQ-CLAUDE'], spec('fast')), now).status).toBe('posted');
    expect(append('w-post-nodisp', post('RQ-NODISP', 'codex-cmp', ['queue:RQ-NODISP']), now).status).toBe('posted');
    expect(append('w-status-dev', { kind: 'work.status', jobId: 'RQ-DEV', status: 'running' }, now + 30_000).status).toBe('posted');
    expect(append('w-status-nodisp', { kind: 'work.status', jobId: 'RQ-NODISP', status: 'done' }, now + 30_000).status).toBe('posted');
    for (const [key, owner, sourceId] of [
      ['queue:RQ-DEV', 'dot-main', 'res-dev'],
      ['queue:RQ-CLAUDE', 'nova', 'res-claude'],
      ['queue:RQ-NODISP', 'worker', 'res-nodisp'],
    ] as const) {
      expect(acquireCoordination({ root: cliRoot, origin: 'resource', key, owner, sourceId, ...lease }).status)
        .toBe('acquired');
    }

    const listed = await cli(['claim', 'list', '--provider', 'devin']);
    expect(listed.code).toBe(0);
    expect(listed.json.feed).toBe('ok');
    expect(listed.json.providerJobs).toBe(1);
    expect(listed.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-DEV']);

    const byStatus = await cli(['claim', 'list', '--status', 'done']);
    expect(byStatus.code).toBe(0);
    expect(byStatus.json.statusJobs).toBe(1);
    expect(byStatus.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-NODISP']);

    const byTier = await cli(['claim', 'list', '--tier', 'fast']);
    expect(byTier.code).toBe(0);
    expect(byTier.json.tierJobs).toBe(1);
    expect(byTier.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-CLAUDE']);

    // The attributes compose conjunctively with each other and --job.
    const composed = await cli(['claim', 'list', '--provider', 'devin', '--status', 'queued']);
    expect(composed.code).toBe(0);
    expect(composed.json.providerJobs).toBe(1);
    expect(composed.json.statusJobs).toBe(1);
    expect(composed.json.claims).toEqual([]);

    const human = await cli(['claim', 'list', '--tier', 'work'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('claims=1');
    expect(human.text).toContain('feed=ok');
    expect(human.text).toContain('tierJobs=1');
    expect(human.text).toContain('queue:RQ-DEV');
    expect(human.text).not.toContain('queue:RQ-NODISP');

    // Values outside the closed enums are usage errors, like the feed's.
    expect(await cli(['claim', 'list', '--provider', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--status', 'bogus'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--tier', 'bogus'])).toMatchObject({ code: 2 });
  });

  it('filters claim list by --announcer and --exclude-announcer to claims blocking matching jobs', async () => {
    const now = Date.now();
    const lease = { leaseMs: 600_000, leaseUntil: now + 600_000, now };
    const post = (jobId: string, claimKeys: string[]) => ({ kind: 'work.post', jobId, title: 'T',
      repo: 'a/b', claimKeys, provider: 'devin' });
    const append = (id: string, from: string, body: unknown, at: number) =>
      appendBusInbox({ id, from, to: 'leaders', priority: 'P2',
        ttl: 86_400_000, body }, { root: cliRoot, now: () => at });
    // agent-1 announces RQ-A1 and agent-2 announces RQ-B1 — the announcer is
    // the work.post sender label, the same owner the feed --owner and
    // claim-next --announcer filters match.
    expect(append('w-post-a1', 'agent-1', post('RQ-A1', ['queue:RQ-A1']), now).status).toBe('posted');
    expect(append('w-post-b1', 'agent-2', post('RQ-B1', ['queue:RQ-B1']), now).status).toBe('posted');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-A1',
      owner: 'dot-main', sourceId: 'res-a1', ...lease }).status).toBe('acquired');
    expect(acquireCoordination({ root: cliRoot, origin: 'resource', key: 'queue:RQ-B1',
      owner: 'nova', sourceId: 'res-b1', ...lease }).status).toBe('acquired');

    const listed = await cli(['claim', 'list', '--announcer', 'agent-1']);
    expect(listed.code).toBe(0);
    expect(listed.json.feed).toBe('ok');
    expect(listed.json.announcerJobs).toBe(1);
    expect(listed.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-A1']);

    const excluded = await cli(['claim', 'list', '--exclude-announcer', 'agent-1']);
    expect(excluded.code).toBe(0);
    expect(excluded.json.excludeAnnouncerJobs).toBe(1);
    expect(excluded.json.claims.map((row: { key: string }) => row.key)).toEqual(['queue:RQ-B1']);

    const human = await cli(['claim', 'list', '--announcer', 'agent-2'], {}, false);
    expect(human.code).toBe(0);
    expect(human.text).toContain('claims=1');
    expect(human.text).toContain('feed=ok');
    expect(human.text).toContain('announcerJobs=1');
    expect(human.text).toContain('queue:RQ-B1');
    expect(human.text).not.toContain('queue:RQ-A1');

    // Malformed announcer labels are usage errors, like the feed's --owner.
    expect(await cli(['claim', 'list', '--announcer', 'bad owner'])).toMatchObject({ code: 2 });
    expect(await cli(['claim', 'list', '--exclude-announcer', 'bad owner'])).toMatchObject({ code: 2 });
  });
});
