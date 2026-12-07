import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetCoordination } from '../src/cli/fleet-coordination.js';
import { claimFleetWork, type FleetBoard, type FleetClaim } from '../src/core/fleet/coordination.js';

import { parseCoordinationClaimsFilters, projectCoordinationClaims } from '../src/core/fleet/coordination-claims-view.js';

const T0 = 1_760_000_000_000;

let dir = '';
let ledgerPath = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claims-filters-'));
  ledgerPath = join(dir, 'coordination.jsonl');
  vi.stubEnv('PHANTOM_FLEET_LEDGER_PATH', ledgerPath);
  vi.useFakeTimers({ toFake: ['Date'], now: T0 });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const lastText = () => String(vi.mocked(console.log).mock.calls.at(-1)![0]);
const at = (offsetMs: number) => vi.setSystemTime(T0 + offsetMs);

async function cli(args: string[]) {
  const calls = vi.mocked(console.log).mock.calls.length;
  const code = await cmdFleetCoordination(args);
  const callsAfter = vi.mocked(console.log).mock.calls.length;
  const text = callsAfter === calls ? '' : lastText();
  return { code, text };
  return { code, json: (text ? JSON.parse(text) : null) as any, text };
}

async function claimsRead(extra: string[] = []) {
  const { code, text } = await cli(['claims', ...extra, '--json']);
  const json: ReturnType<typeof projectCoordinationClaims> = JSON.parse(text);
  return { code, json };
}
const claimsRead = (extra: string[] = []) => cli(['claims', ...extra, '--json']);

async function claim(repo: string, task: string, agent: string, offsetMs: number): Promise<FleetClaim> {
  at(offsetMs);
  const result = claimFleetWork({ repo, task, agent }, { path: ledgerPath, now: Date.now() });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture claim failed');
  return result.value.claim;
}

describe('fleet coordination claims filters', () => {
  it('narrows live claims by id, repo, holder, window and text', async () => {
    const c1 = await claim('ashlrai/phantom', 'wire the claims read', 'agent-a', 0);
    const c2 = await claim('ashlrai/other', 'tend the garden', 'agent-b', 1_000);
    const c3 = await claim('ashlrai/phantom', 'audit the ledger', 'agent-a', 2_000);
    at(3_000);

    const all = await claimsRead();
    expect(all.code).toBe(0);
    expect(all.json.state).toBe('known');
    expect(all.json.claims.map(c => c.id)).toEqual([c3.id, c2.id, c1.id]);
    expect(all.json.coverage).toMatchObject({ parsedTotal: 3, matched: 3, omitted: 0 });
    expect(all.json.claims.map((c: any) => c.id)).toEqual([c3.id, c2.id, c1.id]);
    expect(all.json.coverage).toMatchObject({ matched: 3, omitted: 0 });

    const byId = await claimsRead(['--id', c1.id]);
    expect(byId.json.claims.map(c => c.id)).toEqual([c1.id]);
    expect(byId.json.claims.map((c: any) => c.id)).toEqual([c1.id]);
    expect(byId.json.coverage.matched).toBe(1);

    const byClaim = await claimsRead(['--claim', c1.id]);
    expect(byClaim).toEqual(byId);

    // Repo compares case-insensitively against the stored owner/name.
    const repo = await claimsRead(['--repo', 'ASHLRAI/Phantom']);
    expect(repo.json.claims.map(c => c.id).sort()).toEqual([c1.id, c3.id].sort());
    expect(repo.json.claims.map((c: any) => c.id).sort()).toEqual([c1.id, c3.id].sort());

    const agent = await claimsRead(['--agent', 'agent-b']);
    expect(agent.json.claims.map(c => c.id)).toEqual([c2.id]);
    expect(agent.json.claims.map((c: any) => c.id)).toEqual([c2.id]);

    // [since, before) on the claim's claimedAt stamp: c2 sits exactly on
    // since, c3 exactly on before and stays out.
    const window = await claimsRead(['--since', String(T0 + 1_000), '--before', String(T0 + 2_000)]);
    expect(window.json.claims.map(c => c.id)).toEqual([c2.id]);
    expect(window.json.claims.map((c: any) => c.id)).toEqual([c2.id]);

    const contains = await claimsRead(['--contains', 'LEDGER']);
    expect(contains.json.claims.map(c => c.id)).toEqual([c3.id]);

    const containsAgent = await claimsRead(['--contains', 'AGENT-B']);
    expect(containsAgent.json.claims.map(c => c.id)).toEqual([c2.id]);
    expect(contains.json.claims.map((c: any) => c.id)).toEqual([c3.id]);

    // Dimensions AND together.
    const both = await claimsRead(['--agent', 'agent-a', '--repo', 'ashlrai/phantom', '--contains', 'audit']);
    expect(both.json.claims.map(c => c.id)).toEqual([c3.id]);
    expect(both.json.claims.map((c: any) => c.id)).toEqual([c3.id]);
  });

  it('reaches a claim beyond the unfiltered newest-50 page', async () => {
    const oldest = await claim('ashlrai/phantom', 'oldest live claim', 'agent-a', 0);
    // Seed the page in one write so the read test does not time 55 durable mutations.
    const newer = Array.from({ length: 55 }, (_, index) => {
      const offset = (index + 1) * 1_000;
      return { version: 1, kind: 'claim', at: oldest.claimedAt + offset, claim: {
        ...oldest, id: `newer-${index}`, task: `newer claim ${index}`, agent: 'agent-b',
        claimedAt: oldest.claimedAt + offset, expiresAt: oldest.expiresAt + offset,
        leaseHash: 'a'.repeat(64),
      } };
    });
    appendFileSync(ledgerPath, newer.map(event => JSON.stringify(event) + '\n').join(''));
    for (let i = 1; i <= 55; i++) {
      await claim('ashlrai/phantom', `newer claim ${i}`, 'agent-b', i * 1_000);
    }
    at(60_000);

    const unfiltered = await claimsRead();
    expect(unfiltered.json.claims).toHaveLength(50);
    expect(unfiltered.json.coverage).toMatchObject({ parsedTotal: 56, matched: 56, omitted: 6 });
    expect(unfiltered.json.coverage).toMatchObject({ matched: 56, omitted: 6 });
    // The oldest six claims are beyond the page; --id still reaches them.
    const reached = await claimsRead(['--id', oldest.id]);
    expect(reached.code).toBe(0);
    expect(reached.json.claims).toHaveLength(1);
    expect(reached.json.claims[0]?.id).toBe(oldest.id);
    expect(reached.json.coverage).toMatchObject({ parsedTotal: 56, matched: 1, omitted: 0 });
    expect(await claimsRead(['--claim', oldest.id])).toEqual(reached);
    expect(reached.json.claims[0].id).toBe(oldest.id);
    expect(reached.json.coverage).toMatchObject({ matched: 1, omitted: 0 });

    // A filtered-empty read is an honest known empty, never an error or a pad.
    const miss = await claimsRead(['--id', 'never-claimed']);
    expect(miss.code).toBe(0);
    expect(miss.json.state).toBe('known');
    expect(miss.json.claims).toEqual([]);
    expect(miss.json.coverage).toMatchObject({ parsedTotal: 56, matched: 0, omitted: 0 });
    expect(miss.json.coverage.matched).toBe(0);
  });

  it('matches contains against the displayed capped task text', async () => {
    // Scrubbing redacts long single-character runs, so use varied filler.
    // A needle that only appears past the 200-char display cap must not
    // match: the row cannot show the text it would select on. (Varied
    // filler — scrubSecrets redacts long single-character runs.)
    const filler = 'alpha beta gamma delta epsilon zeta '.repeat(9);
    await claim('ashlrai/phantom', `${filler}secret-tail`, 'agent-a', 0);
    await claim('ashlrai/other', 'visible needle here', 'agent-b', 1_000);
    at(2_000);

    const hidden = await claimsRead(['--contains', 'SECRET']);
    expect(hidden.json.claims).toEqual([]);
    expect(hidden.json.coverage.matched).toBe(0);

    // The same row still matches on text the display cap keeps.
    const shown = await claimsRead(['--contains', 'ALPHA']);
    expect(shown.json.claims).toHaveLength(1);
    expect(shown.json.claims[0]?.task).toBe(filler.slice(0, 200));
    expect(shown.json.claims[0].task).toBe(filler.slice(0, 200));
  });

  it('rejects malformed filter values before reading the ledger', async () => {
    for (const args of [
      ['--id', 'has space'], ['--claim', 'has space'], ['--id', 'c1', '--claim', 'c2'],
      ['--repo', 'no-slash'], ['--agent', 'bad agent'],
      ['--id', 'has space'], ['--repo', 'no-slash'], ['--agent', 'bad agent'],
      ['--since', 'not-a-time'], ['--before', 'yesterday-ish'],
      ['--contains', '   '], ['--contains', 'x'.repeat(513)], ['--unknown-flag', 'x'],
    ]) {
      const result = await cli(['claims', ...args, '--json']);
      expect(result.code).toBe(2);
      expect(result.text).toBe('');
    }
  });

  it('reports an unreadable ledger as unknown under filters, never a fabricated empty', async () => {
    writeFileSync(ledgerPath, 'not-json\n', { mode: 0o600 });
    vi.stubEnv('PHANTOM_FLEET_LEDGER_PATH', join(dir, 'missing', 'coordination.jsonl'));
    const result = await claimsRead(['--id', 'c1']);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ state: 'unknown', claims: [] });
    expect(result.json.coverage).toMatchObject({ parsedTotal: null, matched: null, omitted: null });
    expect(result.json.coverage).toMatchObject({ matched: null, omitted: null });
  });
});

describe('parseCoordinationClaimsFilters', () => {
  it('resolves the shared time grammar once and normalizes repo and needle', () => {
    const parsed = parseCoordinationClaimsFilters({
      id: 'claim-1', repo: 'Owner/Name', agent: 'agent-a',
      since: '1h', contains: '  Two   Words ',
    }, T0);
    expect(parsed).toEqual({ ok: true, filters: {
      id: 'claim-1', repo: 'owner/name', agent: 'agent-a',
      since: T0 - 3_600_000, contains: 'two words',
    } });
    expect(parseCoordinationClaimsFilters({ since: 'bogus' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ repo: 'no-slash' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ agent: 'bad agent' }, T0).ok).toBe(false);
  });
});

describe('projectCoordinationClaims filters', () => {
  it('filters the live set before the 50-row page and keeps coverage honest', () => {
    const claims: FleetClaim[] = Array.from({ length: 60 }, (_, i) => ({
      id: `claim-k${i}`, repo: 'ashlrai/phantom', task: `work item ${i}`,
      agent: i % 2 === 0 ? 'agent-a' : 'agent-b',
      claimedAt: 1000 + i, expiresAt: 1000 + i + 60_000,
    }));
    const board: FleetBoard = {
      schema: 'fleet.coordination.v1', state: 'known', claims,
      messages: [], proposals: [], expiredClaims: 0,
    };
    // 'item 5' substring-matches item 5 and item 50..59 — the needle is a
    // substring over the displayed text, so all eleven claims stay.
    const wide = projectCoordinationClaims(board, 2000, { contains: 'item 5' });
    expect(wide.claims).toHaveLength(11);
    expect(wide.claims[0]!.id).toBe('claim-k59');
    expect(wide.coverage).toMatchObject({ parsedTotal: 60, matched: 11, omitted: 0 });
    expect(wide.coverage).toMatchObject({ matched: 11, omitted: 0 });

    const single = projectCoordinationClaims(board, 2000, { id: 'claim-k42' });
    expect(single.claims.map(c => c.id)).toEqual(['claim-k42']);
    expect(single.coverage.matched).toBe(1);

    // [1010, 1012) keeps k10 (claimedAt=1010, since inclusive) and k11
    // (claimedAt=1011) while k12 (claimedAt=1012, before exclusive) drops.
    const windowed = projectCoordinationClaims(board, 2000, { since: 1010, before: 1012 });
    expect(windowed.claims.map(c => c.id)).toEqual(['claim-k11', 'claim-k10']);
    expect(windowed.coverage.matched).toBe(2);

    // The board itself is never mutated by a filtered projection.
    expect(board.claims).toHaveLength(60);
  });
});
