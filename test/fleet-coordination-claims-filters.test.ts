import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetCoordination } from '../src/cli/fleet-coordination.js';
import { claimFleetWork, type FleetClaim } from '../src/core/fleet/coordination.js';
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

function claim(input: { repo: string; task: string; agent: string }, offsetMs: number) {
  at(offsetMs);
  const result = claimFleetWork(input, { path: ledgerPath, now: Date.now() });
  if (!result.ok) throw new Error(`fixture claim failed: ${result.error}`);
  return result.value.claim;
}

describe('fleet coordination claims filters', () => {
  it('narrows live claims by id, repo, holder, window and text', async () => {
    const c1 = claim({ repo: 'example/demo', task: 'Alpha work', agent: 'agent-a' }, 0);
    const c2 = claim({ repo: 'other/repo', task: 'Beta work', agent: 'agent-b' }, 1_000);
    const c3 = claim({ repo: 'example/demo', task: 'Gamma docs', agent: 'agent-a' }, 2_000);
    at(3_000);

    const all = await claimsRead();
    expect(all.code).toBe(0);
    expect(all.json.state).toBe('known');
    expect(all.json.claims.map((c: any) => c.id)).toEqual([c3.id, c2.id, c1.id]);
    expect(all.json.coverage).toMatchObject({ parsedTotal: 3, matched: 3, omitted: 0 });

    const byId = await claimsRead(['--id', c1.id]);
    expect(byId.json.claims.map((c: any) => c.id)).toEqual([c1.id]);
    expect(byId.json.coverage.matched).toBe(1);

    // Repo compares case-insensitively against the stored owner/name.
    const repo = await claimsRead(['--repo', 'EXAMPLE/Demo']);
    expect(repo.json.claims.map((c: any) => c.id).sort()).toEqual([c1.id, c3.id].sort());

    const agent = await claimsRead(['--agent', 'agent-b']);
    expect(agent.json.claims.map((c: any) => c.id)).toEqual([c2.id]);

    // [since, before) on claimedAt: c2 sits exactly on since, c3 exactly on
    // before and stays out — the same exclusive upper bound the bus reads use.
    const window = await claimsRead(['--since', String(T0 + 1_000), '--before', String(T0 + 2_000)]);
    expect(window.json.claims.map((c: any) => c.id)).toEqual([c2.id]);

    const contains = await claimsRead(['--contains', 'DOCS']);
    expect(contains.json.claims.map((c: any) => c.id)).toEqual([c3.id]);

    // Dimensions AND together: agent-a on other/repo matches nothing.
    const both = await claimsRead(['--agent', 'agent-a', '--repo', 'other/repo']);
    expect(both.code).toBe(0);
    expect(both.json.state).toBe('known');
    expect(both.json.claims).toEqual([]);
    expect(both.json.coverage.matched).toBe(0);
  });

  it('reaches a claim beyond the unfiltered newest-50 page', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 55; i++) {
      ids.push(claim({ repo: 'example/demo', task: `Task ${i}`, agent: 'agent-a' }, i * 1_000).id);
    }
    at(60_000);

    const unfiltered = await claimsRead();
    expect(unfiltered.json.claims).toHaveLength(50);
    expect(unfiltered.json.coverage).toMatchObject({ parsedTotal: 55, matched: 55, omitted: 5 });
    // The oldest five claims are beyond the page; --id still reaches them.
    const oldest = await claimsRead(['--id', ids[0]!]);
    expect(oldest.code).toBe(0);
    expect(oldest.json.claims).toHaveLength(1);
    expect(oldest.json.claims[0].id).toBe(ids[0]);
    expect(oldest.json.coverage).toMatchObject({ parsedTotal: 55, matched: 1, omitted: 0 });

    // A filtered-empty read is an honest known empty, never an error or a pad.
    const miss = await claimsRead(['--id', 'never-claimed']);
    expect(miss.code).toBe(0);
    expect(miss.json.state).toBe('known');
    expect(miss.json.claims).toEqual([]);
    expect(miss.json.coverage.matched).toBe(0);
  });

  it('rejects malformed filter values before reading the ledger', async () => {
    for (const args of [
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
    ledgerPath = join(dir, 'missing', 'coordination.jsonl');
    const result = await claimsRead(['--id', 'c1']);
    expect(result.code).toBe(1);
    expect(result.json).toMatchObject({ state: 'unknown', claims: [] });
    expect(result.json.coverage).toMatchObject({ parsedTotal: null, matched: null, omitted: null });
  });
});

describe('parseCoordinationClaimsFilters', () => {
  it('resolves the shared time grammar once and normalizes repo and needle', () => {
    const parsed = parseCoordinationClaimsFilters({
      id: 'claim-1', repo: 'Owner/Name', agent: 'agent-a', since: '1h', contains: '  Two   Words ',
    }, T0);
    expect(parsed).toEqual({ ok: true, filters: {
      id: 'claim-1', repo: 'owner/name', agent: 'agent-a', since: T0 - 3_600_000, contains: 'two words',
    } });
    expect(parseCoordinationClaimsFilters({ since: 'bogus' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ repo: 'no-slash' }, T0).ok).toBe(false);
    expect(parseCoordinationClaimsFilters({ agent: 'bad agent' }, T0).ok).toBe(false);
  });
});

describe('projectCoordinationClaims filters', () => {
  const board = (claims: FleetClaim[]) => ({
    schema: 'fleet.coordination.v1' as const, state: 'known' as const,
    claims, messages: [], proposals: [], expiredClaims: 0,
  });
  const row = (i: number, extra: Partial<FleetClaim> = {}): FleetClaim => ({
    id: `claim-${i}`, repo: 'example/demo', task: `Task ${i}`, agent: 'agent-a',
    claimedAt: 1000 + i, expiresAt: 1000 + i + 60_000, ...extra,
  });

  it('filters the live set before the 50-row page and keeps coverage honest', () => {
    const claims = Array.from({ length: 60 }, (_, i) => row(i));
    const input = board(claims);

    // 'task 5' substring-matches task 5 and task 50..59 — the needle is a
    // substring over the displayed text, so all eleven claims stay.
    const wide = projectCoordinationClaims(input, 2000, { contains: 'task 5' });
    expect(wide.claims).toHaveLength(11);
    expect(wide.claims[0]!.id).toBe('claim-59');
    expect(wide.coverage).toMatchObject({ parsedTotal: 60, matched: 11, omitted: 0 });

    const single = projectCoordinationClaims(input, 2000, { contains: 'task 42' });
    expect(single.claims.map(c => c.id)).toEqual(['claim-42']);
    expect(single.coverage.matched).toBe(1);

    // [1010, 1012) keeps claim-10 (claimedAt=1010, since inclusive) and
    // claim-11 (claimedAt=1011) while claim-12 (claimedAt=1012, before
    // exclusive) stays out.
    const windowed = projectCoordinationClaims(input, 2000, { since: 1010, before: 1012 });
    expect(windowed.claims.map(c => c.id)).toEqual(['claim-11', 'claim-10']);
    expect(windowed.coverage.matched).toBe(2);

    // Structured dimensions narrow independently of the text needle; the
    // projection's repo key is already parser-normalized lowercase, while the
    // claim side compares case-insensitively (the CLI's --repo EXAMPLE/Demo
    // case above covers the end-to-end fold).
    const repo = projectCoordinationClaims(input, 2000, { repo: 'example/demo' });
    expect(repo.coverage.matched).toBe(60);
    const agent = projectCoordinationClaims(input, 2000, { agent: 'nobody' });
    expect(agent.claims).toEqual([]);
    expect(agent.coverage).toMatchObject({ parsedTotal: 60, matched: 0, omitted: 0 });

    // The board itself is never mutated by a filtered projection.
    expect(input.claims).toHaveLength(60);
  });
});
