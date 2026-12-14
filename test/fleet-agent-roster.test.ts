import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAgentIdentity } from '../src/core/agents/bus-identity.js';
import { acquireCoordination, settleCoordination } from '../src/core/agents/claim-store.js';
import { publishMeshObservation, type MeshObservation } from '../src/core/agents/mesh.js';
import type { RosterExecResult } from '../src/core/fleet/agent-roster.js';
import type { DevinSessionPage } from '../src/core/devin/client.js';
import type { LiveWorkersSnapshot } from '../src/core/fleet/runs-live-workers.js';
import type { LocalPrincipal } from '../src/core/fleet/grants.js';
import { cmdFleetAgentRoster, type FleetAgentRosterDeps } from '../src/cli/fleet-agent-roster.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { AGENT_ROSTER_FRAME_BEGIN, AGENT_ROSTER_FRAME_END } from '../src/core/agents/bus-cli-adapters.js';

vi.mock('../src/core/agents/send-gate.js', () => ({ localWriteGate: vi.fn(() => null) }));

const OBSERVED = '2026-11-09T05:00:00.000Z';
const OWNER = 'own_' + 'b'.repeat(32);

const phantomSnap: LiveWorkersSnapshot = {
  v: 1,
  generatedAt: OBSERVED,
  sourceState: 'healthy',
  workers: [{ pid: 7, job: 'job-1', repo: 'ashlrai/phantom', lane: 'claude', tier: 'work', ageSeconds: 12 }],
  leaders: [],
  orchestratorAgents: 0,
};

const devinPage: DevinSessionPage = {
  items: [{
    sessionId: 'devin-0123456789abcdef0123456789abcdef',
    orgId: 'org-1',
    userId: 'user-1',
    url: 'https://app.devin.ai/sessions/devin-0123456789abcdef0123456789abcdef',
    status: 'running',
    statusDetail: 'waiting on CI',
    acusConsumed: null,
    pullRequests: [],
    tags: [],
    title: 'Cloud session',
    structuredOutput: null,
  }],
  endCursor: 'cursor-1',
  hasNextPage: true,
};

const claudeJson = JSON.stringify([{
  pid: 4242,
  cwd: '/tmp/roster-cwd-marker',
  kind: 'background',
  startedAt: '2026-11-09T04:00:00.000Z',
  sessionId: 'claude-sess-1',
  name: 'Fix the gate',
  status: 'waiting',
  waitingFor: 'permission prompt',
}]);

function result(stdout: string, extra: Partial<RosterExecResult> = {}): RosterExecResult {
  return { stdout, stderr: '', code: 0, timedOut: false, missing: false, ...extra };
}

/** Every probe dep stubbed — the read never touches the live host. */
function harness(over: FleetAgentRosterDeps = {}): FleetAgentRosterDeps {
  return {
    now: () => Date.parse(OBSERVED),
    timeoutMs: 200,
    listPhantom: async () => phantomSnap,
    listDevinCloud: async () => devinPage,
    readDevinCliRoster: async () => null,
    readClaims: () => ({
      source: 'bus-work-fallback',
      claims: [
        { id: 'job-1', cursor: 1, receivedAt: 1, owner: 'mason', leaseUntil: Date.parse(OBSERVED) + 60_000, completedAt: null },
      ],
    }),
    readMesh: () => ({
      status: 'ok', schema: 'agent-mesh.v1', asOf: Date.parse(OBSERVED), skipped: 0,
      agents: [{
        agent: 'claude', address: 'agent:claude', displayName: 'claude', provider: 'claude',
        lane: 'claude', lastSeen: Date.parse(OBSERVED) - 1_000, currentTask: 'RQ-ROSTER',
        status: 'active', source: 'cli', observedAt: Date.parse(OBSERVED) - 1_000,
      }],
    }),
    exec: (argv) => {
      const key = argv.join(' ');
      if (key === 'claude agents --json') return Promise.resolve(result(claudeJson));
      if (key === 'claude agents --help') return Promise.resolve(result('claude agents --json\n'));
      return Promise.resolve(result('', { code: null, missing: true }));
    },
    fetchLoopback: async () => ({ unavailable: true }),
    ...over,
  };
}

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>) => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'fleet-agent-roster-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('fleet agent-roster', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('agent-roster')).toEqual({
      module: './fleet-agent-roster.js', exportName: 'cmdFleetAgentRoster' });
  });

  it('prints usage on --help/-h anywhere and exits 0', async () => {
    const log = output();
    expect(await cmdFleetAgentRoster(['--help'], harness())).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet agent-roster');
    log.mockClear();
    expect(await cmdFleetAgentRoster(['--json', '-h'], harness())).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet agent-roster');
    log.mockRestore();
  });

  it('refuses unknown flags, duplicates, conflicts and bad values at exit 2', async () => {
    const log = output(), err = errors();
    for (const args of [
      ['--bogus'], ['agent-roster'], ['--json', '--json'],
      ['--root', 'relative/path'], ['--root'], ['--root', '--json'], ['--root='],
      ['--frame', 'nope'], ['--frame', 'codex', '--frame', 'devin'],
      ['--principal'], ['--principal='], ['--principal', '--json'],
      ['--all-owners', '--all-owners'],
      ['--all-owners', '--principal', 'local'], ['--principal', 'local', '--frame', 'codex'],
      ['--all-owners', '--frame', 'devin'],
      ['extra'], ['--principal', 'not a principal'],
    ]) {
      expect(await cmdFleetAgentRoster(args, harness()), args.join(' ')).toBe(2);
    }
    expect(err).toHaveBeenCalled();
    log.mockRestore();
    err.mockRestore();
  });

  it('answers a --json usage refusal with the typed read-only envelope', async () => {
    const log = output(), err = errors();
    // The failing token can precede --json — the envelope still answers.
    expect(await cmdFleetAgentRoster(['--bogus', '--json'], harness())).toBe(2);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      schemaVersion: 1, command: 'agent-roster', readOnly: true,
      error: { code: 'usage', message: expect.stringContaining('Usage: ashlr fleet agent-roster'),
        fix: expect.stringContaining('--help') } });
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet agent-roster');
    log.mockRestore();
    err.mockRestore();
  });

  it('prints the same agent-roster.v1 projection phm agents roster serves', async () => {
    const log = output();
    expect(await cmdFleetAgentRoster(['--json'], harness())).toBe(0);
    const roster = lastJson(log);
    expect(roster).toMatchObject({ schema: 'agent-roster.v1', principal: 'local' });
    expect(roster.sources).toHaveLength(9);
    const phantom = roster.sources.find((row: { source: string }) => row.source === 'phantom');
    expect(phantom).toMatchObject({ ok: true, availability: 'known' });
    // A missing probe degrades only its own source to unknown, never the read.
    const codex = roster.sources.find((row: { source: string }) => row.source === 'codex');
    expect(codex).toMatchObject({ ok: false, availability: 'unknown' });
    const job = roster.sessions.find((row: { sessionId: string }) => row.sessionId === 'job-1');
    expect(job?.claims).toEqual([expect.objectContaining({ store: 'bus-work-fallback', id: 'job-1', owner: 'mason' })]);
    expect(roster.claims.source).toBe('bus-work-fallback');
    expect(roster.members).toEqual([expect.objectContaining({ handle: 'claude', kind: 'local' })]);
    log.mockClear();
    expect(await cmdFleetAgentRoster([], harness())).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('Agent roster agent-roster.v1');
    expect(text).toContain('job-1');
    expect(text).toContain('devin-cloud  known');
    log.mockRestore();
  });

  it('keeps the identical selector grammar — local detail, owner reduced view, all-owners', async () => {
    const log = output();
    // --principal local keeps the detailed local roster.
    expect(await cmdFleetAgentRoster(['--principal', 'local', '--json'], harness())).toBe(0);
    const local = lastJson(log);
    expect(local).toMatchObject({ schema: 'agent-roster.v1' });
    expect(local.sessions.length).toBeGreaterThan(0);
    // --all-owners projects every row to the four coarse fields.
    log.mockClear();
    expect(await cmdFleetAgentRoster(['--all-owners', '--json'], harness())).toBe(0);
    const view = lastJson(log);
    expect(Array.isArray(view)).toBe(true);
    for (const row of view) {
      expect(Object.keys(row).sort()).toEqual(['kind', 'lastSeen', 'qualifiedHandle', 'status']);
    }
    // An owner principal selects only rows stamped with it — none here, so
    // the reduced view is honestly empty rather than invented.
    log.mockClear();
    expect(await cmdFleetAgentRoster(['--principal', OWNER, '--json'], harness())).toBe(0);
    expect(lastJson(log)).toEqual([]);
    // localPrincipal stamps every session and registry member with the
    // owner — the reduced view then carries exactly those rows; only rows
    // carrying a handle qualify, sessions stay honestly unverified.
    log.mockClear();
    const owned = harness({ localPrincipal: OWNER });
    expect(await cmdFleetAgentRoster(['--principal', OWNER, '--json'], owned)).toBe(0);
    const ownedView = lastJson(log);
    expect(Array.isArray(ownedView)).toBe(true);
    expect(ownedView.length).toBeGreaterThan(0);
    const qualified = ownedView.filter((row: { qualifiedHandle: unknown }) => row.qualifiedHandle !== null);
    expect(qualified.length).toBeGreaterThan(0);
    for (const row of ownedView) {
      expect(Object.keys(row).sort()).toEqual(['kind', 'lastSeen', 'qualifiedHandle', 'status']);
      if (row.qualifiedHandle !== null) {
        expect(row.qualifiedHandle).toEqual({ handle: expect.any(String), owner: OWNER });
      }
    }
    log.mockRestore();
  });

  it('prints the reduced view as bounded lines without --json', async () => {
    const log = output();
    expect(await cmdFleetAgentRoster(['--all-owners'], harness())).toBe(0);
    const text = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(text).toContain('unverified');
    expect(text).toContain('active');
    expect(text).toContain('local');
    log.mockRestore();
  });

  it('narrows probed sessions with --provider and keeps source health, members and claims', async () => {
    const log = output(), err = errors();
    expect(await cmdFleetAgentRoster(['--provider', 'claude', '--json'], harness())).toBe(0);
    const roster = lastJson(log);
    expect(roster.sessions.every((row: { provider: string }) => row.provider === 'claude')).toBe(true);
    expect(roster.sessions.map((row: { sessionId: string }) => row.sessionId)).toContain('claude-sess-1');
    expect(roster.sources).toHaveLength(9);
    expect(roster.sources.find((row: { source: string }) => row.source === 'phantom')).toMatchObject({ ok: true, availability: 'known', sessions: [] });
    expect(roster.claims.source).toBe('bus-work-fallback');
    expect(roster.members).toEqual([expect.objectContaining({ handle: 'claude' })]);
    expect(await cmdFleetAgentRoster(['--provider', 'not-a-source'], harness())).toBe(2);
    expect(err).toHaveBeenCalled();
    log.mockRestore();
    err.mockRestore();
  });

  it('frames the read as bounded untrusted data under the AGENT ROSTER markers', async () => {
    const log = output();
    expect(await cmdFleetAgentRoster(['--frame', 'codex'], harness())).toBe(0);
    const framed = String(log.mock.calls.at(-1)?.[0]);
    expect(framed).toContain(AGENT_ROSTER_FRAME_BEGIN);
    expect(framed).toContain(AGENT_ROSTER_FRAME_END);
    expect(framed).toContain('job-1');
    log.mockClear();
    expect(await cmdFleetAgentRoster(['--frame', 'devin', '--json'], harness())).toBe(0);
    const payload = lastJson(log);
    expect(payload.framed).toContain(AGENT_ROSTER_FRAME_BEGIN);
    expect(payload.schema).toBe('agent-roster.v1');
    log.mockRestore();
  });

  it('retargets the claims and mesh store reads through --root', async () => {
    const now = Date.now();
    const acquired = acquireCoordination({
      root, origin: 'message', key: 'queue:job-9', owner: 'mason', leaseMs: 60_000,
      leaseUntil: now + 60_000, sourceId: 'job-9:1:1', now,
    });
    expect(acquired.status).toBe('acquired');
    try {
      expect(registerAgentIdentity({ handle: 'codex' }, { root }).status).toBe('created');
      const observation: MeshObservation = {
        source: 'cli', agent: 'claude', displayName: 'claude', provider: 'claude', lane: 'claude',
        lastSeen: now - 1_000, currentTask: 'RQ-ROOT', status: 'active',
        expiresAt: now + 60_000,
      };
      expect(publishMeshObservation(observation, { root }).status).toBe('posted');
      // No readClaims/readMesh injection — the verb's own --root wiring must
      // reach both store reads; every live probe stays stubbed.
      const deps = harness({ now: () => now });
      delete deps.readClaims;
      delete deps.readMesh;
      const log = output();
      expect(await cmdFleetAgentRoster(['--root', root, '--json'], deps)).toBe(0);
      const roster = lastJson(log);
      expect(roster.claims.source).toBe('claim-store');
      expect(roster.claims.items).toEqual([
        expect.objectContaining({ store: 'claim-store', id: 'job-9', owner: 'mason' })]);
      const handles = (roster.members ?? []).map((row: { handle: string }) => row.handle);
      expect(handles).toContain('claude');
      expect(handles).toContain('codex');
      log.mockRestore();
    } finally {
      if (acquired.status === 'acquired' && acquired.token) {
        settleCoordination({ root, origin: 'message', key: 'queue:job-9', token: acquired.token, outcome: 'released', now });
      }
    }
  });

  it('degrades a throwing claims read and a throwing probe to unknown, never an invented roster', async () => {
    const log = output();
    // collectAgentRoster guards each read itself: a throwing claims reader
    // reports claims unavailable and a throwing probe reports its source
    // unknown — the roster still answers ok with honest holes.
    const deps = harness({
      readClaims: () => { throw new Error('claims exploded'); },
      listPhantom: async () => { throw new Error('probe exploded'); },
    });
    expect(await cmdFleetAgentRoster(['--json'], deps)).toBe(0);
    const roster = lastJson(log);
    expect(roster.claims.source).toBe('unavailable');
    expect(roster.sources.find((row: { source: string }) => row.source === 'phantom'))
      .toMatchObject({ ok: false, availability: 'unknown' });
    log.mockRestore();
  });

  it('answers unavailable when the roster read itself throws', async () => {
    const log = output();
    // An invalid injected localPrincipal fails the projection's own schema
    // parse before the probes settle — the one collect failure the verb's
    // catch must answer, never an invented empty roster.
    const deps = harness({ localPrincipal: 'not-a-principal' as LocalPrincipal });
    expect(await cmdFleetAgentRoster(['--json'], deps)).toBe(1);
    expect(lastJson(log)).toEqual({ status: 'unavailable', reason: 'agent-roster-unreadable' });
    log.mockClear();
    expect(await cmdFleetAgentRoster([], deps)).toBe(1);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('agent-roster-unreadable');
    log.mockRestore();
  });
});
