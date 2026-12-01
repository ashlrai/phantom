import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools } from '../src/core/mcp-native.js';
import { acquireWorkClaim, BRIEF_MAX_BYTES, buildContextBrief, pullTouchesKey, readOpenWorkPullsFile, releaseWorkClaim, worldBriefBottlenecks } from '../src/core/agents/work-visibility.js';
import { acquireCoordination, listCoordination, teamClaimKey } from '../src/core/agents/claim-store.js';
import { projectWorldModel } from '../src/core/world/project.js';
import { writeWorldExport, worldExportPath } from '../src/core/world/export.js';
import { presentUsageSensors } from '../src/core/usage/sensor-reading.js';
import { cmdAgentContext, cmdWorkClaim } from '../src/cli/work-visibility.js';
import { readWorldModel, type CachedWorld } from '../src/core/world/read.js';

vi.mock('../src/core/world/read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/world/read.js')>();
  return { ...actual, readWorldModel: vi.fn() };
});

const NOW = Date.parse('2026-11-09T12:00:00.000Z');
const roots: string[] = [];
const noCoordination = () => ({ source: 'available' as const, claims: [], statuses: [] });
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

function world() {
  const sensors = presentUsageSensors([{
      lane: 'claude-max', observedAt: new Date(NOW).toISOString(), source: 'claude-usage',
    staleAfter: new Date(NOW + 60_000).toISOString(), used: 10, limit: 100, unit: 'percent', resetAt: null,
  }], NOW);
  return projectWorldModel({
    nowMs: NOW, sensors, sensorRows: [{ lane: 'claude-max', pacePerHour: 2, requiredPacePerHour: 3, runwayHours: 8 }],
    roster: null, claims: null, claimStore: { source: 'available', live: 1 }, busReadable: true,
    queue: null, ci: null, updatePhase: null, bottlenecks: 1, bottlenecksObservedAt: new Date(NOW).toISOString(),
    stepsRemaining: null, stepsObservedAt: null, outcomes: null,
  });
}

describe('shared visibility', () => {
  it('builds a brief under 4KB with claims, pulls, bottlenecks, blind spots, and pacing', () => {
    const claims = Array.from({ length: 3 }, (_, index) => ({
      origin: 'resource' as const, key: `queue:job-${index}`, owner: index % 2 === 0 ? 'claude' : 'codex',
      leaseUntil: NOW + 1000, sourceId: `work:${index}`, live: true, repo: 'ashlrai/phantom',
      branch: 'feat/x', path: null, started: new Date(NOW).toISOString(),
    }));
    const pulls = Array.from({ length: 3 }, (_, index) => ({
      repo: 'ashlrai/phantom', number: index + 1, state: 'open' as const, createdAt: new Date(NOW).toISOString(),
    }));
    const brief = buildContextBrief({
      nowMs: NOW, lane: 'claude', world: world(), claims: { source: 'available', claims }, pulls,
      bottlenecks: [{ id: 'ci', metric: 'daily_ttg_s', value: 90 }],
    });
    const json = JSON.stringify(brief);
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(brief.bytes).toBe(Buffer.byteLength(json));
    expect(brief.claimsSource).toBe('available');
    expect(brief.pacing).toMatchObject({ lane: 'claude-max', pacePerHour: 2, requiredPacePerHour: 3, runwayHours: 8 });
    expect(brief.working.length).toBeGreaterThan(0);
    expect(brief.openPrs.length).toBeGreaterThan(0);
    expect(brief.working).toHaveLength(3);
    expect(brief.openPrs).toHaveLength(3);
    expect(brief.bottlenecks).toEqual([{ id: 'ci', metric: 'daily_ttg_s', value: 90 }]);
    expect(brief.blindSpots.length).toBeGreaterThan(0);
    expect(json).not.toContain('token');
  });

  it('reports an unreadable coordination store as unknown claims coverage, never verified-empty', async () => {
    // 'unavailable' means the claims table could not be proven: the brief must
    // carry that verdict instead of letting working: [] read as "nobody holds
    // anything".
    const brief = buildContextBrief({
      nowMs: NOW, lane: 'claude', world: world(), pulls: [],
      claims: { source: 'unavailable', claims: [] },
    });
    expect(brief.claimsSource).toBe('unavailable');
    expect(brief.working).toEqual([]);

    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdAgentContext(['--for-agent', 'claude', '--json'], {
        readWorld: async () => world(),
        claims: () => ({ source: 'unavailable', claims: [], statuses: [] }),
      })).toBe(0);
    } finally { console.log = log; }
    const cliBrief = JSON.parse(lines[0]!) as { claimsSource: string; working: unknown[] };
    expect(cliBrief.claimsSource).toBe('unavailable');
    expect(cliBrief.working).toEqual([]);
  });

  it('refuses a second claim and an open pull, then releases on merge', () => {
    const root = mkdtempSync(join(tmpdir(), 'work-claim-'));
    roots.push(root);
    const pulls = [{ repo: 'ashlrai/phantom', number: 12, state: 'open' as const, createdAt: new Date(NOW).toISOString(), files: ['src/cli/world.ts'] }];
    expect(pullTouchesKey(pulls[0]!, 'path:ashlrai/phantom:src/cli/*')).toBe(true);
    const blockedPr = acquireWorkClaim({
      workKey: 'path:ashlrai/phantom:src/cli/*', lane: 'claude', pulls, root, now: NOW,
    });
    expect(blockedPr).toMatchObject({ status: 'conflict', reason: 'open-pr', holder: { pr: 12, repo: 'ashlrai/phantom' } });
    const first = acquireWorkClaim({ workKey: 'RQ-SHARED-VISIBILITY-1', lane: 'claude', repo: 'ashlrai/phantom', branch: 'feat/vis', root, now: NOW });
    expect(first.status).toBe('acquired');
    const second = acquireWorkClaim({ workKey: 'RQ-SHARED-VISIBILITY-1', lane: 'codex', root, now: NOW });
    expect(second).toMatchObject({ status: 'conflict', reason: 'live-claim', holder: { lane: 'claude' } });
    expect(JSON.stringify(second)).not.toContain('token');
    expect(releaseWorkClaim({ workKey: 'RQ-SHARED-VISIBILITY-1', lane: 'codex', reason: 'abandon', root, now: NOW }).status).toBe('conflict');
    expect(releaseWorkClaim({ workKey: 'RQ-SHARED-VISIBILITY-1', lane: 'claude', reason: 'merge', root, now: NOW })).toMatchObject({ status: 'released', reason: 'merge' });
    expect(listCoordination(root, NOW).claims.filter((row) => row.live)).toEqual([]);
    const again = acquireWorkClaim({ workKey: 'RQ-SHARED-VISIBILITY-1', lane: 'codex', root, now: NOW });
    expect(again.status).toBe('acquired');
  });

  it('still conflicts when a pull repo case or file path dodges claim-key syntax', () => {
    const deepFile = `src/${'deep/'.repeat(60)}leaf.ts`;
    expect(deepFile.length).toBeGreaterThan(256);
    const createdAt = new Date(NOW).toISOString();
    const casePull = { repo: 'AshlrAI/Phantom', number: 7, state: 'open' as const, createdAt, files: ['src/cli/x.ts'] };
    const deepPull = { repo: 'ashlrai/phantom', number: 8, state: 'open' as const, createdAt, files: [deepFile] };
    const controlPull = { repo: 'ashlrai/phantom', number: 9, state: 'open' as const, createdAt, files: ['src/tab\tfile.ts'] };
    // Repo names compare case-insensitively on claim keys; the pull export's
    // own spelling must not slip past pr, repo or path scopes.
    expect(pullTouchesKey(casePull, 'repo:ashlrai/phantom')).toBe(true);
    expect(pullTouchesKey(casePull, 'pr:ashlrai/phantom#7')).toBe(true);
    expect(pullTouchesKey(casePull, 'path:ashlrai/phantom:src/**')).toBe(true);
    // A file path is a concrete subject: over-256-char paths and control
    // bytes are legal in git trees even though no claim key can spell them.
    expect(pullTouchesKey(deepPull, 'path:ashlrai/phantom:**')).toBe(true);
    expect(pullTouchesKey(controlPull, 'path:ashlrai/phantom:src/**')).toBe(true);
    expect(pullTouchesKey(deepPull, 'path:ashlrai/phantom:other/**')).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 'work-claim-pull-'));
    roots.push(root);
    const blocked = acquireWorkClaim({
      workKey: 'path:ashlrai/phantom:**', lane: 'claude', pulls: [deepPull], root, now: NOW,
    });
    expect(blocked).toMatchObject({ status: 'conflict', reason: 'open-pr', holder: { pr: 8, repo: 'ashlrai/phantom' } });
  });

  it('matches an open pull through the same canonical path form claim-vs-claim overlap uses', () => {
    const createdAt = new Date(NOW).toISOString();
    const pull = { repo: 'ashlrai/phantom', number: 21, state: 'open' as const, createdAt, files: ['src/core/agents/x.ts'] };
    // `./`, `//` and `.` segments name the same files on disk; parseClaimKey
    // accepts them and claimKeysOverlap canonicalizes both sides, so the
    // open-pull match must canonicalize the claim glob the same way or it
    // misses a conflict the claim table would catch.
    for (const glob of ['./src/**', 'src//core/**', 'src/./core/**']) {
      const key = `path:ashlrai/phantom:${glob}`;
      expect(pullTouchesKey(pull, key)).toBe(true);
    }
    expect(pullTouchesKey(pull, 'path:ashlrai/phantom:./other/**')).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 'work-claim-canon-'));
    roots.push(root);
    const blocked = acquireWorkClaim({
      workKey: 'path:ashlrai/phantom:./src/**', lane: 'claude', pulls: [pull], root, now: NOW,
    });
    expect(blocked).toMatchObject({ status: 'conflict', reason: 'open-pr', holder: { pr: 21, repo: 'ashlrai/phantom' } });
  });

  it('conflicts on a pull whose declared work key overlaps the claim, files or not', () => {
    const createdAt = new Date(NOW).toISOString();
    // The pull export's workKey is the PR's own statement of the work it
    // implements. When it parses as a claim key the same overlap rule
    // claim-vs-claim uses decides — a files list that is absent or
    // truncated cannot prove the pull is disjoint from the requested claim.
    const declared = { repo: 'ashlrai/phantom', number: 31, state: 'open' as const, createdAt, workKey: 'path:ashlrai/phantom:src/**' };
    expect(pullTouchesKey(declared, 'path:ashlrai/phantom:src/core/x.ts')).toBe(true);
    expect(pullTouchesKey(declared, 'path:ashlrai/phantom:src/**')).toBe(true);
    // A narrower declared scope still intersects a wider requested claim.
    expect(pullTouchesKey({ ...declared, workKey: 'path:ashlrai/phantom:src/core/**' }, 'path:ashlrai/phantom:src/**')).toBe(true);
    // A repo-scoped declaration covers every path claim in that repo.
    expect(pullTouchesKey({ ...declared, workKey: 'repo:ashlrai/phantom' }, 'path:ashlrai/phantom:src/**')).toBe(true);
    // Disjoint declared scopes and non-claim work keys stay non-conflicts.
    expect(pullTouchesKey({ ...declared, workKey: 'path:ashlrai/phantom:docs/**' }, 'path:ashlrai/phantom:src/**')).toBe(false);
    expect(pullTouchesKey({ ...declared, workKey: 'path:other/repo:src/**' }, 'path:ashlrai/phantom:src/**')).toBe(false);
    expect(pullTouchesKey({ ...declared, workKey: 'RQ-PLAIN-LABEL' }, 'path:ashlrai/phantom:src/**')).toBe(false);
    // A merged or closed pull's declaration no longer blocks.
    expect(pullTouchesKey({ ...declared, state: 'merged' as const }, 'path:ashlrai/phantom:src/**')).toBe(false);
    const root = mkdtempSync(join(tmpdir(), 'work-claim-declared-'));
    roots.push(root);
    const blocked = acquireWorkClaim({
      workKey: 'path:ashlrai/phantom:src/core/x.ts', lane: 'claude', pulls: [declared], root, now: NOW,
    });
    expect(blocked).toMatchObject({ status: 'conflict', reason: 'open-pr', holder: { pr: 31, repo: 'ashlrai/phantom' } });
    // The same declaration does not block an unrelated queue claim.
    const free = acquireWorkClaim({ workKey: 'queue:unrelated-job', lane: 'claude', pulls: [declared], root, now: NOW });
    expect(free.status).toBe('acquired');
  });

  it('reports the stored holder scope on a conflict the claim-key pre-check cannot see', () => {
    const root = mkdtempSync(join(tmpdir(), 'work-claim-holder-'));
    roots.push(root);
    // A team lease overlaps path claims through claimsOverlap/teamHitsKey —
    // rules claimKeysOverlap cannot evaluate on a `team:` key, so the
    // acquireWorkClaim pre-check misses it and acquireCoordination reports
    // the conflict. The holder must describe that stored lease, never the
    // requester's own repo/branch/pr input.
    const target = { repo: 'ashlrai/phantom', branch: 'team/br', path: 'src' };
    const leased = acquireCoordination({
      root, origin: 'team', key: teamClaimKey(target), owner: 'claude',
      leaseMs: 600_000, leaseUntil: NOW + 600_000, sourceId: 'team-src-1',
      teamTarget: target, now: NOW, started: new Date(NOW).toISOString(),
    });
    expect(leased.status).toBe('acquired');
    const conflict = acquireWorkClaim({
      workKey: 'path:ashlrai/phantom:src/**', lane: 'codex',
      repo: 'other/repo', branch: 'feat/other', pr: 99, root, now: NOW,
    });
    expect(conflict.status).toBe('conflict');
    expect(conflict).toMatchObject({
      status: 'conflict', reason: 'live-claim',
      holder: {
        claimId: 'team-src-1', lane: 'claude', key: 'team:ashlrai/phantom:team/br:src',
        repo: 'ashlrai/phantom', branch: 'team/br', pr: null,
        started: new Date(NOW).toISOString(),
      },
    });
    // A release conflict resolves the same stored row: devin holds a
    // resource lease codex cannot release, and the holder reports devin's
    // recorded scope rather than the caller's.
    const held = acquireWorkClaim({
      workKey: 'queue:shared-job', lane: 'devin', repo: 'ashlrai/phantom', branch: 'feat/rel', root, now: NOW,
    });
    expect(held.status).toBe('acquired');
    const release = releaseWorkClaim({ workKey: 'queue:shared-job', lane: 'codex', reason: 'abandon', root, now: NOW });
    expect(release.status).toBe('conflict');
    expect(release).toMatchObject({
      status: 'conflict',
      holder: {
        claimId: 'work:devin:queue:shared-job', lane: 'devin', key: 'queue:shared-job',
        repo: 'ashlrai/phantom', branch: 'feat/rel', started: new Date(NOW).toISOString(),
      },
    });
  });

  it('refuses claim acquire and the context brief on unproven --pulls coverage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'work-pulls-read-'));
    roots.push(dir);
    const store = join(dir, 'store');
    const pullsFile = join(dir, 'pulls.json');
    const emptyFile = join(dir, 'empty.json');
    const badJson = join(dir, 'bad.json');
    const wrongShape = join(dir, 'wrong.json');
    const truncated = join(dir, 'truncated.json');
    const missing = join(dir, 'missing.json');
    writeFileSync(pullsFile, JSON.stringify({ pulls: [{
      repo: 'ashlrai/phantom', number: 12, state: 'open',
      createdAt: new Date(NOW).toISOString(), files: ['src/cli/x.ts'],
    }] }));
    writeFileSync(emptyFile, '[]');
    writeFileSync(badJson, '{not json');
    writeFileSync(wrongShape, JSON.stringify({ hello: 'world' }));
    writeFileSync(truncated, JSON.stringify({ pulls: [], truncated: true }));

    // The file read itself reports the honest verdict per failure mode.
    expect(await readOpenWorkPullsFile(missing)).toEqual({ status: 'unavailable', reason: 'unreadable' });
    expect(await readOpenWorkPullsFile(badJson)).toEqual({ status: 'unavailable', reason: 'invalid' });
    expect(await readOpenWorkPullsFile(wrongShape)).toEqual({ status: 'unavailable', reason: 'invalid' });
    expect(await readOpenWorkPullsFile(truncated)).toEqual({ status: 'unavailable', reason: 'incomplete' });
    expect(await readOpenWorkPullsFile(pullsFile)).toMatchObject({ status: 'ok' });
    expect(await readOpenWorkPullsFile(emptyFile)).toEqual({ status: 'ok', pulls: [] });

    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      // Every unproven read refuses the acquire before the claim store is touched.
      for (const file of [missing, badJson, wrongShape, truncated]) {
        expect(await cmdWorkClaim(['acquire', 'queue:pulls-job', '--lane', 'claude', '--pulls', file, '--root', store, '--json'])).toBe(1);
      }
      // A relative --pulls path is a usage error, not a silent empty set.
      expect(await cmdWorkClaim(['acquire', 'queue:pulls-job', '--lane', 'claude', '--pulls', 'pulls.json', '--root', store, '--json'])).toBe(2);
      // Proven coverage still decides: the open pull conflicts, verified-empty acquires.
      expect(await cmdWorkClaim(['acquire', 'path:ashlrai/phantom:src/**', '--lane', 'claude', '--pulls', pullsFile, '--root', store, '--json'])).toBe(1);
      expect(await cmdWorkClaim(['acquire', 'queue:pulls-job', '--lane', 'claude', '--pulls', emptyFile, '--root', store, '--json'])).toBe(0);
      // The brief fails the same way rather than reporting openPrs: [] on unproven coverage.
      expect(await cmdAgentContext(['--for-agent', 'claude', '--pulls', missing, '--json'], {
        readWorld: async () => world(), claims: noCoordination,
      })).toBe(1);
      expect(await cmdAgentContext(['--for-agent', 'claude', '--pulls', pullsFile, '--json'], {
        readWorld: async () => world(), claims: noCoordination,
      })).toBe(0);
    } finally { console.log = log; }

    const results = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(results.slice(0, 4)).toEqual(Array.from({ length: 4 }, () => ({ schema: 'ashlr.work-claim/v1', status: 'unavailable' })));
    expect(results[4]).toMatchObject({ error: 'invalid-argument' });
    expect(results[5]).toMatchObject({ status: 'conflict', reason: 'open-pr', holder: { pr: 12 } });
    expect(results[6]).toMatchObject({ status: 'acquired', key: 'queue:pulls-job' });
    expect(results[7]).toEqual({ error: 'pulls-unavailable', reason: 'unreadable' });
    const brief = results[8] as { schema: string; openPrs: unknown[] };
    expect(brief.schema).toBe('ashlr.context-brief/v1');
    expect(brief.openPrs).toEqual([{ repo: 'ashlrai/phantom', number: 12, createdAt: new Date(NOW).toISOString() }]);
    // The refused acquires wrote nothing: only the verified-empty claim is live.
    const live = listCoordination(store, NOW).claims.filter((row) => row.live);
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ key: 'queue:pulls-job', owner: 'claude' });
  });

  it('exports the world snapshot and live claims without tokens', () => {
    const root = mkdtempSync(join(tmpdir(), 'world-export-'));
    roots.push(root);
    const file = join(root, 'world.json');
    acquireWorkClaim({ workKey: 'queue:export-job', lane: 'devin', root: undefined, now: Date.now() });
    const written = writeWorldExport(world(), { path: file, nowMs: NOW });
    expect(written).toEqual({ path: file, written: true });
    const body = JSON.parse(readFileSync(file, 'utf8')) as { schema: string; world: { schema: string }; claims: { items: unknown[] } };
    expect(body.schema).toBe('ashlr.world-export/v1');
    expect(body.world.schema).toBe('ashlr.world-model/v1');
    expect(JSON.stringify(body)).not.toContain('token');
    expect(worldExportPath(file)).toBe(file);
    releaseWorkClaim({ workKey: 'queue:export-job', lane: 'devin', reason: 'abandon' });
  });

  it('serves the brief and the claim through the CLI and MCP tools', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdWorkClaim(['acquire', 'queue:mcp-job', '--lane', 'cursor', '--json'])).toBe(0);
      expect(await cmdAgentContext(['--for-agent', 'cursor', '--json'], { readWorld: async () => world(), claims: () => listCoordination() })).toBe(0);
    } finally { console.log = log; }
    const claim = JSON.parse(lines[0]!) as { status: string };
    const brief = JSON.parse(lines[1]!) as { schema: string; lane: string; bytes: number };
    expect(claim.status).toBe('acquired');
    expect(brief).toMatchObject({ schema: 'ashlr.context-brief/v1', lane: 'cursor' });
    expect(brief.bytes).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
    expect(listNativeTools().some((tool) => tool.name === 'phm_context_brief')).toBe(true);
    const mcp = await callNativeTool('phm_claim_release', { workKey: 'queue:mcp-job', lane: 'cursor', reason: 'open' });
    expect(mcp.isError).toBeUndefined();
    expect(JSON.parse(mcp.content[0]!.text).status).toBe('released');
    expect(mcp.content[0]!.text).not.toContain('token');
  });

  it('projects the observe bottlenecks into the brief on the CLI and the MCP tool alike', async () => {
    // A full observe row: the brief keeps only id, metric and value.
    const row = { id: 'ci-minutes', metric: 'ci_minutes', value: 90, unit: 'minutes', owner: 'eng-ops', before: 120, after: 90, verifiedAt: new Date(NOW).toISOString() };
    const expected = [{ id: 'ci-minutes', metric: 'ci_minutes', value: 90 }];
    expect(worldBriefBottlenecks({ views: { observe: { bottlenecks: { top: [row] } } } })).toEqual(expected);
    // A plain WorldModel and an empty observe top both stay empty — never an invented count.
    expect(worldBriefBottlenecks(world())).toEqual([]);
    expect(worldBriefBottlenecks({ views: { observe: { bottlenecks: { top: [] } } } })).toEqual([]);

    const lines: string[] = [];
    const log = console.log;
    console.log = (line?: unknown) => { lines.push(String(line)); };
    try {
      expect(await cmdAgentContext(['--for-agent', 'claude', '--json'], {
        readWorld: async () => ({ ...world(), views: { observe: { bottlenecks: { top: [row] } } } }),
        claims: noCoordination,
      })).toBe(0);
    } finally { console.log = log; }
    const cliBrief = JSON.parse(lines[0]!) as { bottlenecks: unknown[] };
    expect(cliBrief.bottlenecks).toEqual(expected);

    // The MCP brief reads the same world model — it must carry the same rows,
    // not the empty list it reported before the shared projection existed.
    vi.mocked(readWorldModel).mockResolvedValue({
      ...world(), views: { observe: { bottlenecks: { state: 'live', reason: null, source: 'eng-ops', top: [row] } } },
    } as unknown as CachedWorld);
    const mcp = await callNativeTool('phm_context_brief', { lane: 'claude' });
    expect(mcp.isError).toBeUndefined();
    const mcpBrief = JSON.parse(mcp.content[0]!.text) as { bottlenecks: unknown[]; bytes: number };
    expect(mcpBrief.bottlenecks).toEqual(expected);
    expect(mcpBrief.bytes).toBeLessThanOrEqual(BRIEF_MAX_BYTES);
  });
});
