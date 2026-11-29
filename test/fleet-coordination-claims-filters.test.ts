import { mkdtempSync, rmSync } from 'node:fs';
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
  return { code, json: (text ? JSON.parse(text) : null) as any, text };
}

const claimsRead = (extra: string[] = []) => cli(['claims', ...extra, '--json']);

function claim(repo: string, task: string, agent: string) {
  const result = claimFleetWork({ repo, task, agent }, { path: ledgerPath, now: Date.now() });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('fixture claim failed');
  return result.value.claim;
}

describe('fleet coordination claims filters', () => {
  it('narrows live claims by id, repo, owner, window and text', async () => {
    // Claim c1's id is a fresh UUID; capture it for the --claim read.
    at(0);
    const first = claim('example/demo', 'alpha work', 'agent-a');
    at(1_000);
    claim('other/repo', 'beta work', 'agent-b');
    at(2_000);
    claim('Example/Demo', 'gamma work', 'agent-a');
    at(3_000);

    const all = await claimsRead();
    expect(all.code).toBe(0);
    expect(all.json.state).toBe('known');
    expect(all.json.claims.map((c: any) => c.task)).toEqual(['gamma work', 'beta work', 'alpha work']);
    expect(all.json.coverage).toMatchObject({ matched: 3, omitted: 0 });

    const byId = await claimsRead(['--claim', first.id]);
    expect(byId.json.claims.map((c: any) => c.id)).toEqual([first.id]);
    expect(byId.json.coverage.matched).toBe(1);

    // Repo compares case-insensitively against the stored owner/name.
    const repo = await claimsRead(['--repo', 'EXAMPLE/demo']);
    expect(repo.json.claims.map((c: any) => c.task).sort()).toEqual(['alpha work', 'gamma work']);

    const agent = await claimsRead(['--agent', 'agent-b']);
    expect(agent.json.claims.map((c: any) => c.task)).toEqual(['beta work']);

    // [since, before) on the claim's claimedAt stamp: the T0+1000 claim sits
    // exactly on since, the T0+2000 claim exactly on before and stays out.
    const window = await claimsRead(['--since', String(T0 + 1_000), '--before', String(T0 + 2_000)]);
    expect(window.json.claims.map((c: any) => c.task)).toEqual(['beta work']);

    const contains = await claimsRead(['--contains', 'GAMMA']);
    expect(contains.json.claims.map((c: any) => c.task)).toEqual(['gamma work']);

    // Dimensions AND together.
    const both = await claimsRead(['--agent', 'agent-a', '--repo', 'other/repo']);
    expect(both.json.claims).toEqual([]);
    expect(both.json.coverage.matched).toBe(0);
    const hit = await claimsRead(['--agent', 'agent-a', '--contains', 'alpha']);
    expect(hit.json.claims.map((c: any) => c.task)).toEqual(['alpha work']);
  });

  it('reaches a claim beyond the unfiltered newest-50 page', async () => {
    for (let i = 0; i < 55; i++) {
      at(i * 1_000);
      claim('example/demo', `item ${i}`, 'agent-a');
    }
    at(60_000);

    const unfiltered = await claimsRead();
    expect(unfiltered.json.claims).toHaveLength(50);
    expect(unfiltered.json.coverage).toMatchObject({ matched: 55, omitted: 5 });
    // The five oldest claims are beyond the page; a filter still reaches them.
    const oldest = await claimsRead(['--contains', 'item 0']);
    expect(oldest.code).toBe(0);
    expect(oldest.json.claims).toHaveLength(1);
    expect(oldest.json.claims[0].task).toBe('item 0');
    expect(oldest.json.coverage).toMatchObject({ matched: 1, omitted: 0 });

    // A filtered-empty read is an honest known empty, never an error or a pad.
    const miss = await claimsRead(['--agent', 'nobody']);
    expect(miss.code).toBe(0);
    expect(miss.json.state).toBe('known');
    expect(miss.json.claims).toEqual([]);
    expect(miss.json.coverage.matched).toBe(0);
  });

  it('rejects malformed filter values before reading the ledger', async () => {
    for (const args of [
      ['--claim', 'has space'], ['--repo', 'no-slash'], ['--agent', 'bad agent'],
      ['--since', 'not-a-time'], ['--before', 'yesterday-ish'],
      ['--contains', '   '], ['--contains', 'x'.repeat(513)], ['--unknown-flag', 'x'],
    ]) {
      const result = await cli(['claims', ...args, '--json']);
      expect(result.code).toBe(2);
      expect(result.text).toBe('');
    }
  });

  it('reports an unreadable ledger as unknown under filters, never a fabricated empty', async () => {
    // This test never writes the ledger, so the read finds no file.
    const result = await claimsRead(['--agent', 'agent-a']);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ state: 'unknown', claims: [] });
    expect(result.json.coverage).toMatchObject({ matched: null, omitted: null });
  });
});

describe('parseCoordinationClaimsFilters', () => {
  it('resolves the shared time grammar once and normalizes repo and needle', () => {
    const parsed = parseCoordinationClaimsFilters({
      repo: 'Owner/Name', agent: 'agent-a', since: '1h', contains: '  Two   Words ',
    }, T0);
    expect(parsed).toEqual({ ok: true, filters: {
      repo: 'owner/name', agent: 'agent-a', since: T0 - 3_600_000, contains: 'two words',
    } });
    expect(parseCoordinationClaimsFilters({ claim: 'has space' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ repo: 'no-slash' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ agent: 'bad agent' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ since: 'bogus' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ before: 'bogus' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ contains: '   ' }, T0).ok).toBe(false);
  });
});

describe('projectCoordinationClaims filters', () => {
  const base: FleetClaim = { id: 'c1', repo: 'example/demo', task: 'Work', agent: 'agent-a',
    claimedAt: 1_000, expiresAt: 61_000 };
  function board(claims: FleetClaim[]): FleetBoard {
    return { schema: 'fleet.coordination.v1', state: 'known', claims,
      messages: [], proposals: [], expiredClaims: 0 };
  }

  it('filters the live set before the 50-row page and keeps coverage honest', () => {
    const claims = Array.from({ length: 60 }, (_, i) => ({
      ...base, id: `k${i}`, task: `item ${i}`, claimedAt: 1_000 + i, expiresAt: 61_000 + i,
    }));
    const input = board(claims);
    // 'item 5' substring-matches item 5 and item 50..59 — the needle is a
    // substring over the displayed text, so all eleven claims stay.
    const wide = projectCoordinationClaims(input, 2_000, { contains: 'item 5' });
    expect(wide.state).toBe('known');
    if (wide.state !== 'known') return;
    expect(wide.claims).toHaveLength(11);
    expect(wide.claims[0]!.id).toBe('k59');
    expect(wide.coverage).toMatchObject({ matched: 11, omitted: 0 });

    const single = projectCoordinationClaims(input, 2_000, { claim: 'k42' });
    if (single.state === 'known') {
      expect(single.claims.map(c => c.id)).toEqual(['k42']);
      expect(single.coverage.matched).toBe(1);
    }
    // [1010, 1012) keeps k10 (at=1010, since inclusive) and k11 (at=1011)
    // while k12 (at=1012, before exclusive) stays out.
    const windowed = projectCoordinationClaims(input, 2_000, { since: 1_010, before: 1_012 });
    if (windowed.state === 'known') {
      expect(windowed.claims.map(c => c.id)).toEqual(['k11', 'k10']);
      expect(windowed.coverage.matched).toBe(2);
    }
    // filters.repo arrives pre-normalized lowercase from the parser; the
    // case-insensitive --repo match is covered by the CLI read above.
    const repo = projectCoordinationClaims(input, 2_000, { repo: 'example/demo' });
    if (repo.state === 'known') expect(repo.coverage.matched).toBe(60);
    const agent = projectCoordinationClaims(input, 2_000, { agent: 'agent-b' });
    if (agent.state === 'known') expect(agent.coverage.matched).toBe(0);
    // The board itself is never mutated by a filtered projection.
    expect(input.claims).toHaveLength(60);
  });

  it('leaves the unfiltered read byte-identical to the pre-filter projection', () => {
    const input = board([{ ...base }, { ...base, id: 'c2', claimedAt: 2_000 }]);
    const unfiltered = projectCoordinationClaims(input, 3_000);
    const empty = projectCoordinationClaims(input, 3_000, {});
    expect(unfiltered).toEqual(empty);
  });
});
