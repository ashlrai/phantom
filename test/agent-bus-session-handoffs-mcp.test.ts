/**
 * ashlr_agent_bus_session_handoff / ashlr_agent_bus_session_handoffs:
 * the session-handoff checkpoint-journal reads over the native MCP
 * surface — the same `readSessionHandoff`/`listSessionHandoffs`
 * projections `phm checkpoint handoff show|list` and the isolated fleet
 * server's `fleet_session_handoff`/`fleet_session_handoffs` serve.
 * `ashlr_agent_bus_work`'s sessions section and `ashlr_comms_inbox`'s
 * session-handoff source already rank every open journal as pending
 * work — job, lane, repo, signal, state and HEAD — but carry no
 * packet, and no other native read answers "where did the worker
 * holding this checkpoint stop" or "which checkpoints across this
 * computer's journals await resume or failover" in one call; this is
 * the journal read itself, with the CLI dry-run filters (`state`,
 * `job`, `lane`, `repo`, `signal`, `pressure`, `capabilities`,
 * `model`, `tier`, `needs`, `since`, `before`), server-owned roots and
 * the missing/unavailable honesty proven against a temp home.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument schema that refuses unknown keys and malformed values
 * before any store read, the read-class KILL exemption and the shared
 * secret scrub every native result passes — while the read itself runs
 * against the hermetic HOME exactly as the fleet tools resolve
 * `~/.ashlr-runs`: journals are written as `<home>/.ashlr-runs/
 * handffs/<job>.jsonl` fixtures.
 *
 * Hermetic: HOME/ASHLR_HOME are stubbed per test into a mkdtemp root;
 * no real ~/.ashlr-runs is touched.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseAgentBusSessionHandoffArgs, parseAgentBusSessionHandoffsArgs,
  readAgentBusSessionHandoff, readAgentBusSessionHandoffs,
} from '../src/core/agents/session-handoff-mcp.js';
import type { SessionHandoff } from '../src/core/agents/session-handoff-schema.js';

const SINGLE = 'ashlr_agent_bus_session_handoff';
const INDEX = 'ashlr_agent_bus_session_handoffs';

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'bus-session-handoffs-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, '.ashlr-runs');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, any>;

const now = () => new Date('2026-11-15T00:00:00.000Z');

const row = (job: string, revision: number, extra: Record<string, unknown> = {}): SessionHandoff => ({
  schema: 'session-handoff.v1', revision, at: '2026-11-14T12:00:00.000Z', signal: { kind: 'checkpoint' },
  job, attempt: 'att-1', repo: 'fake/repo', lane: 'lane-a', model: 'fake-model', minTier: 'mid',
  needs: ['git'], goal: 'Do the fake thing', plan: [{ action: `step ${revision}`, state: 'pending' }],
  filesTouched: ['src/a.ts'], decisions: ['d1'], evidence: ['e1'], nextAction: `next ${revision}`,
  contextDigest: 'opaque-context', repoState: { root: '/fake/host/root', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
  ...extra,
} as SessionHandoff);

/** Write one validated journal under the stubbed home's runs dir. */
function journal(job: string, records: SessionHandoff[]) {
  const dir = join(runsDir, 'handffs');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(runsDir, 0o700);
  const path = join(dir, `${job}.jsonl`);
  writeFileSync(path, records.map(record => JSON.stringify(record)).join('\n') + '\n', { mode: 0o600 });
  chmodSync(path, 0o600);
}

describe('session-handoff native registration', () => {
  it('registers both reads as read-class tools with their argument schemas', () => {
    expect(nativeToolSafety(SINGLE)).toBe('read');
    expect(nativeToolSafety(INDEX)).toBe('read');
    const tools = listNativeTools();
    const single = tools.find(tool => tool.name === SINGLE);
    const index = tools.find(tool => tool.name === INDEX);
    expect(single).toBeDefined();
    expect(index).toBeDefined();
    expect(single!.inputSchema).toEqual({
      type: 'object',
      properties: {
        job: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$', description: expect.any(String) },
      },
      required: ['job'],
      additionalProperties: false,
    });
    const indexSchema = index!.inputSchema as { properties: Record<string, unknown>; required: unknown; additionalProperties: boolean };
    expect(indexSchema.required).toEqual([]);
    expect(indexSchema.additionalProperties).toBe(false);
    expect(Object.keys(indexSchema.properties).sort()).toEqual(
      ['before', 'capabilities', 'job', 'key', 'lane', 'model', 'needs', 'pressure', 'repo', 'signal', 'since', 'state', 'tier'].sort(),
    );
  });
});

describe('adapter argument parsing', () => {
  it('accepts exactly one safe job id for the single-job read', () => {
    expect(parseAgentBusSessionHandoffArgs({ job: 'job-1' })).toEqual({ job: 'job-1' });
    for (const bad of [
      {}, { job: 'a', extra: 1 }, { job: 'a/b' }, { job: '..' }, { job: '../x' }, { job: 7 },
      { job: 'has space' }, { runs: '/x' }, { job: 'x'.repeat(97) },
    ]) expect(parseAgentBusSessionHandoffArgs(bad)).toBeNull();
  });

  it('accepts the shared filter set and refuses unknown keys and malformed values', () => {
    expect(parseAgentBusSessionHandoffsArgs({})).toEqual({});
    expect(parseAgentBusSessionHandoffsArgs({
      state: 'open', job: 'job-1', lane: 'lane-a', repo: 'Fake/Repo', signal: 'rate-limit',
      pressure: true, capabilities: 'git', model: 'fake-model', tier: 'mid', needs: ['git', 'ts'],
      key: 'repo:fake/repo', since: '2h', before: '2026-11-15T00:00:00.000Z',
    })).toEqual({
      state: 'open', job: 'job-1', lane: 'lane-a', repo: 'Fake/Repo', signal: 'rate-limit',
      pressure: true, capabilities: ['git'], model: 'fake-model', tier: 'mid', needs: ['git', 'ts'],
      key: 'repo:fake/repo', since: expect.any(Number), before: expect.any(Number),
    });
    expect(parseAgentBusSessionHandoffsArgs({ key: 'path:a/b:src/**' }))
      .toEqual({ key: 'path:a/b:src/**' });
    for (const bad of [
      { runs: '/x' }, { root: '/tmp' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { state: 'bogus' }, { state: 'OPEN' }, { job: 'a/b' }, { lane: 4 }, { repo: 'no-slash' },
      { repo: 'a/b/c' }, { signal: 'bogus' }, { pressure: 'yes' }, { pressure: 1 },
      { capabilities: 7 }, { capabilities: ['a', 3] }, { capabilities: Array(33).fill('x') },
      { model: 'has space' }, { tier: 'huge' }, { needs: {} }, { needs: 'x'.repeat(97) },
      { key: 3 }, { key: 'not-a-key' }, { key: 'repo:' }, { key: 'path:a/b:../x' }, { key: 'pr:a/b#0' },
      { since: 5 }, { before: 'not a time' }, { extra: 1 },
    ]) expect(parseAgentBusSessionHandoffsArgs(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('projects the latest revision without root or contextDigest', () => {
    const records = [row('job-1', 1), row('job-1', 2, { nextAction: 'resume here' })];
    const out = readAgentBusSessionHandoff({ job: 'job-1' }, {
      runsDir, read: (runs, job) => {
        expect(runs).toBe(runsDir);
        expect(job).toBe('job-1');
        return records.at(-1)!;
      }, now,
    }) as Record<string, any>;
    expect(out).toMatchObject({ v: 1, authority: 'none', asOf: '2026-11-15T00:00:00.000Z', job: 'job-1', status: 'ok' });
    expect(out.checkpoint.revision).toBe(2);
    expect(out.checkpoint.nextAction).toBe('resume here');
    expect(out.checkpoint.repoState).toEqual({ head: 'a'.repeat(40) });
    const text = JSON.stringify(out);
    expect(text).not.toContain('/fake/host/root');
    expect(text).not.toContain('opaque-context');
    expect(text).not.toContain('contextDigest');
  });

  it('reports none for a missing journal and unavailable for a broken one', () => {
    const missing = readAgentBusSessionHandoff({ job: 'nope' }, {
      runsDir, read: () => { throw new Error('No checkpoint available.'); }, now,
    }) as Record<string, any>;
    expect(missing).toMatchObject({ status: 'none', job: 'nope' });
    expect(missing).not.toHaveProperty('checkpoint');

    const broken = readAgentBusSessionHandoff({ job: 'job-1' }, {
      runsDir, read: () => { throw new Error('Invalid handoff journal. secret=/x'); }, now,
    }) as Record<string, any>;
    expect(broken).toMatchObject({ status: 'unavailable', reason: 'session-handoff-reader-failed' });
    expect(JSON.stringify(broken)).not.toContain('Invalid handoff');
  });

  it('passes the parsed filter through to the shared index read', () => {
    const seen: unknown[] = [];
    const out = readAgentBusSessionHandoffs({ state: 'open', lane: 'lane-a' }, {
      runsDir, list: (runs, filter) => {
        seen.push([runs, filter]);
        return { schema: 'session-handoff.list.v1', status: 'ok', handoffs: [], unreadable: [], truncated: false };
      }, now,
    }) as Record<string, any>;
    expect(seen).toEqual([[runsDir, { state: 'open', lane: 'lane-a' }]]);
    expect(out).toMatchObject({ v: 1, authority: 'none', status: 'ok', handoffs: [], unreadable: [], truncated: false });
  });

  it('keeps missing and unavailable honest — never an invented empty index', () => {
    const missing = readAgentBusSessionHandoffs({}, {
      runsDir, list: () => ({ schema: 'session-handoff.list.v1', status: 'missing', handoffs: [], unreadable: [], truncated: false }), now,
    }) as Record<string, any>;
    expect(missing).toMatchObject({ status: 'missing', handoffs: [], unreadable: [] });

    const broken = readAgentBusSessionHandoffs({}, {
      runsDir, list: () => { throw new Error('readdir blew up'); }, now,
    }) as Record<string, any>;
    expect(broken).toMatchObject({
      status: 'unavailable', reason: 'session-handoff-list-reader-failed',
      handoffs: null, unreadable: null, truncated: false,
    });
  });
});

describe('ashlr_agent_bus_session_handoff(s) argument gates', () => {
  it('refuses every key — filters, roots, limits and clocks alike — before any store read', async () => {
    for (const [name, args] of [
      [SINGLE, {}], [SINGLE, { job: 'a/b' }], [SINGLE, { job: 'job-1', runs: '/tmp' }],
      [SINGLE, { job: 'job-1', root: '/tmp' }], [SINGLE, { job: 'job-1', cwd: '/tmp' }],
      [INDEX, { runs: '/tmp' }], [INDEX, { root: '/tmp' }], [INDEX, { path: '/tmp' }],
      [INDEX, { state: 'bogus' }], [INDEX, { pressure: 'yes' }], [INDEX, { capabilities: 3 }],
      [INDEX, { since: 'bogus!!' }], [INDEX, { extra: 1 }], [INDEX, { limit: 5 }],
    ] as const) {
      const result = await callNativeTool(name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    journal('job-1', [row('job-1', 1)]);
    const single = payload(await callNativeTool(SINGLE, { job: 'job-1' }));
    expect(single['status']).toBe('ok');
    expect(single['checkpoint']['revision']).toBe(1);
    const index = payload(await callNativeTool(INDEX, { state: 'open' }));
    expect(index['status']).toBe('ok');
    expect(index['handoffs']).toHaveLength(1);
  });
});

describe('native session-handoff reads', () => {
  it('reports a missing store as verified-absent on both reads', async () => {
    const single = payload(await callNativeTool(SINGLE, { job: 'job-1' }));
    expect(single['status']).toBe('none');
    expect(single['job']).toBe('job-1');

    const index = payload(await callNativeTool(INDEX, {}));
    expect(index['status']).toBe('missing');
    expect(index['handoffs']).toEqual([]);
    expect(index['unreadable']).toEqual([]);
    expect(index['truncated']).toBe(false);
  });

  it('reads a real journal through the server-owned runs dir and projects the checkpoint', async () => {
    journal('job-1', [row('job-1', 1), row('job-1', 2, { nextAction: 'finish the fake thing' })]);
    journal('job-2', [row('job-2', 1, { lane: 'lane-b', repo: 'other/repo', signal: { kind: 'rate-limit', status: 429 } })]);

    const single = payload(await callNativeTool(SINGLE, { job: 'job-1' }));
    expect(single['status']).toBe('ok');
    expect(single['checkpoint']).toMatchObject({
      revision: 2, lane: 'lane-a', model: 'fake-model', minTier: 'mid',
      nextAction: 'finish the fake thing', repoState: { head: '[REDACTED]' },
    });
    expect(single['checkpoint']).not.toHaveProperty('job');
    const text = JSON.stringify(single);
    expect(text).not.toContain('/fake/host/root');
    expect(text).not.toContain('opaque-context');
    expect(text).not.toContain('contextDigest');

    const index = payload(await callNativeTool(INDEX, {}));
    expect(index['status']).toBe('ok');
    expect(index['handoffs']).toHaveLength(2);
    const byJob = index['handoffs'] as Record<string, any>[];
    expect(byJob.map(entry => entry.job).sort()).toEqual(['job-1', 'job-2']);
    expect(byJob.find(entry => entry.job === 'job-1')).toMatchObject({ state: 'open', revision: 2, lane: 'lane-a' });
    expect(byJob.find(entry => entry.job === 'job-2')).toMatchObject({ state: 'open', signal: { kind: 'rate-limit' } });
    // Index entries never carry the packet fields.
    expect(byJob[0]).not.toHaveProperty('goal');
    expect(byJob[0]).not.toHaveProperty('plan');
    expect(byJob[0]).not.toHaveProperty('contextDigest');
  });

  it('narrows the index with the shared filters', async () => {
    journal('job-1', [row('job-1', 1)]);
    journal('job-2', [row('job-2', 1, { lane: 'lane-b', repo: 'Other/Repo', signal: { kind: 'rate-limit', status: 429 } })]);

    const byLane = payload(await callNativeTool(INDEX, { lane: 'lane-b' }));
    expect((byLane['handoffs'] as unknown[]).map(entry => (entry as Record<string, unknown>)['job'])).toEqual(['job-2']);
    const byRepo = payload(await callNativeTool(INDEX, { repo: 'other/repo' }));
    expect((byRepo['handoffs'] as unknown[]).map(entry => (entry as Record<string, unknown>)['job'])).toEqual(['job-2']);
    const bySignal = payload(await callNativeTool(INDEX, { signal: 'rate-limit' }));
    expect((bySignal['handoffs'] as unknown[])).toHaveLength(1);
    const byPressure = payload(await callNativeTool(INDEX, { pressure: true }));
    expect((byPressure['handoffs'] as unknown[]).map(entry => (entry as Record<string, unknown>)['job'])).toEqual(['job-2']);
    const byState = payload(await callNativeTool(INDEX, { state: 'completed' }));
    expect(byState['handoffs']).toEqual([]);
    // capabilities keeps only checkpoints whose every declared need the
    // candidate's set covers — ['git','ts'] covers both journals' ['git'].
    const byCapabilities = payload(await callNativeTool(INDEX, { capabilities: ['git', 'ts'] }));
    expect((byCapabilities['handoffs'] as unknown[])).toHaveLength(2);
    const byMissingCapability = payload(await callNativeTool(INDEX, { capabilities: ['ts'] }));
    expect(byMissingCapability['handoffs']).toEqual([]);
    const byNeeds = payload(await callNativeTool(INDEX, { needs: 'git' }));
    expect((byNeeds['handoffs'] as unknown[])).toHaveLength(2);
  });

  it('lands a corrupt journal in unreadable without poisoning the index', async () => {
    journal('job-1', [row('job-1', 1)]);
    const dir = join(runsDir, 'handffs');
    writeFileSync(join(dir, 'job-bad.jsonl'), 'not json at all\n', { mode: 0o600 });
    chmodSync(join(dir, 'job-bad.jsonl'), 0o600);

    const index = payload(await callNativeTool(INDEX, {}));
    expect(index['status']).toBe('ok');
    expect((index['handoffs'] as unknown[])).toHaveLength(1);
    expect(index['unreadable']).toEqual(['job-bad']);

    const single = payload(await callNativeTool(SINGLE, { job: 'job-bad' }));
    expect(single['status']).toBe('unavailable');
    expect(single['reason']).toBe('session-handoff-reader-failed');
  });
});
