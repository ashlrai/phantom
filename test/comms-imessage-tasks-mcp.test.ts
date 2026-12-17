/**
 * ashlr_comms_imessage_tasks: the local teammate task ledger's bounded
 * read-only evidence over the native MCP surface — the same
 * `listTeammateTasks` collector plus queue-binding join
 * `phm fleet imessage-tasks list`/`ashlr fleet imessage-tasks`, the Verse
 * `/api/verse/fleet/control/teammate-tasks` read and the isolated fleet
 * server's `fleet_imessage_tasks` serve, where `ashlr_comms_channel_health`
 * reports only the bridge's one LIVE/DEGRADED/BLOCKED/UNKNOWN verdict,
 * `ashlr_comms_imessage_path` the fixed-code path states and
 * `ashlr_comms_imessage_acks` the bounded intake-ack tail — none
 * enumerates the Dot/Instinct task reservations themselves.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, runs dirs, configs,
 * send/enqueue/poll/claim options and every other key before any store
 * read, the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the reads themselves run against the
 * hermetic HOME exactly as `phm` resolves it: the ledger, queue store and
 * reserved-identity index all stay under the stubbed home's
 * `~/.ashlr-runs` and every store root stays server-owned.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the same on-disk shapes the
 * collector reads (`<home>/.ashlr-runs/imessage/teammate-tasks.json`,
 * `<home>/.ashlr-runs/queue/queue.v1.json`), so the read can never
 * disagree with the CLI about a row. No Messages, transport, provider or
 * queue dispatch calls.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsImessageTasksTool, parseCommsImessageTasksArgs, readCommsImessageTasks,
  type CommsImessageTasksDeps,
} from '../src/core/comms/imessage-tasks-mcp.js';
import {
  parseFleetImessageTasksArgs, readFleetImessageTasks,
} from '../src/mcp/fleet-imessage-tasks.js';

const TOOL_NAME = 'ashlr_comms_imessage_tasks';
const COVERAGE = 'local-evidence-only-peer-reported-results-unverified';

let home: string;
let runsDir: string;
let imessageDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-imessage-tasks-mcp-'));
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, '.ashlr-runs');
  imessageDir = join(runsDir, 'imessage');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** A stored ledger row in the exact taskSchema shape listTeammateTasks validates. */
const ledgerTask = (jobId: string, index: number, extra: object = {}) => ({
  jobId, peer: 'dot', kind: 'research', repo: 'ashlrai/phantom',
  scope: 'private scope', format: 'private format', deadline: '2027-06-01T00:00:00.000Z',
  token: index.toString(16).padStart(32, '0'), createdAt: index, state: 'queued',
  metrics: [], settled: false, prRefs: [], ...extra,
});

const REPLIED = {
  state: 'replied', attemptedAt: 5,
  receipt: { rowid: 11, sent: true, delivered: true, error: 0 },
  result: { rowid: 12, status: 'DONE', summary: 'private summary', at: 6 },
};

function writeLedger(tasks: unknown[]): void {
  mkdirSync(imessageDir, { recursive: true });
  writeFileSync(join(imessageDir, 'teammate-tasks.json'),
    JSON.stringify({ v: 1, tasks, attempts: { dot: [], instinct: [] } }));
}

function breakQueue(): void {
  const dir = join(runsDir, 'queue');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'queue.v1.json'), '{broken');
}

describe('ashlr_comms_imessage_tasks registration', () => {
  it('is a read-class native tool whose arguments are the bounded selectors', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        jobId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$', description: expect.any(String) },
        peer: { type: 'string', enum: ['dot', 'instinct'], description: expect.any(String) },
        state: { type: 'string', enum: ['queued', 'sending', 'pending', 'replied', 'expired', 'cancelled'], description: expect.any(String) },
        kind: { type: 'string', enum: ['research', 'triage', 'report', 'rebase'], description: expect.any(String) },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20, description: expect.any(String) },
      },
      additionalProperties: false,
    });
  });
});

describe('adapter argument parsing', () => {
  it('takes only the bounded selectors — default limit 20', () => {
    expect(parseCommsImessageTasksArgs({})).toEqual({ limit: 20 });
    expect(parseCommsImessageTasksArgs({ limit: 1 })).toEqual({ limit: 1 });
    expect(parseCommsImessageTasksArgs({ limit: 100 })).toEqual({ limit: 100 });
    expect(parseCommsImessageTasksArgs({
      jobId: 'RQ-PHX-EXAMPLE-1', peer: 'dot', state: 'queued', kind: 'research', limit: 5,
    })).toEqual({ jobId: 'RQ-PHX-EXAMPLE-1', peer: 'dot', state: 'queued', kind: 'research', limit: 5 });
  });

  it('refuses every other key and every malformed value before any store read', () => {
    for (const bad of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { send: true }, { enqueue: true },
      { poll: true }, { claim: true }, { dispatch: true }, { extra: 1 },
      { jobId: null }, { peer: null }, { state: null }, { kind: null }, { limit: null },
      { jobId: 'bad id!' }, { jobId: 'has space' }, { jobId: 5 }, { jobId: '' },
      { peer: 'grok' }, { peer: 'DOT' }, { state: 'RUNNING' }, { state: 'done' },
      { kind: 'hack' }, { kind: null },
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { limit: true },
    ]) expect(parseCommsImessageTasksArgs(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('spreads the collector rows through the whitelist projection beside the envelope', async () => {
    const viewTask = {
      jobId: 'RQ-PHX-1', peer: 'dot', kind: 'research', repo: 'ashlrai/phantom', prRefs: [4],
      scope: 'private scope', format: 'private format', token: 'a'.repeat(32),
      createdAt: 1, state: 'replied', attemptedAt: 5, deadline: '2027-06-01T00:00:00.000Z',
      metrics: ['launch'], settled: true, resource: 'imsg:dot', claimKey: 'queue:imsg.dot.RQ-PHX-1',
      receipt: { rowid: 11, sent: true, delivered: true, error: 0 },
      result: { rowid: 12, status: 'DONE', at: 6, evidence: 'peer-reported' },
    };
    const result = await readCommsImessageTasks({ limit: 20 }, {
      runsDir,
      listTasks: (() => ({ schema: 'imessage.teammate-tasks.v1', state: 'healthy', tasks: [viewTask] })) as CommsImessageTasksDeps['listTasks'],
      listIdentities: () => new Map(),
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE, limit: 20, jobId: null,
      ledgerState: 'missing', queueState: 'ok', matched: null, omitted: 0,
    });
    expect(result.tasks).toHaveLength(1);
    const row = result.tasks![0]!;
    expect(Object.keys(row).sort()).toEqual([
      'attemptedAt', 'claimKey', 'createdAt', 'deadline', 'jobId', 'peer',
      'queueBinding', 'queueClaim', 'resource', 'result', 'state', 'transportReceipt',
    ]);
    expect(row).toMatchObject({
      jobId: 'RQ-PHX-1', peer: 'dot', resource: 'imsg:dot', state: 'replied',
      claimKey: 'queue:imsg.dot.RQ-PHX-1', queueBinding: 'missing', queueClaim: null,
      createdAt: 1, attemptedAt: 5, deadline: '2027-06-01T00:00:00.000Z',
      transportReceipt: { rowid: 11, sent: true, delivered: true, error: 0 },
      result: { rowid: 12, status: 'DONE', at: 6, evidence: 'peer-reported' },
    });
    // The collector's token, scope, format, summary, repo and metrics never cross.
    const text = JSON.stringify(result);
    for (const privateField of ['private scope', 'private format', 'a'.repeat(32), 'ashlrai/phantom', 'peer report only']) {
      expect(text).not.toContain(privateField);
    }
  });

  it('keeps the newest limit matches in collector order with matched/omitted coverage', async () => {
    writeLedger([ledgerTask('RQ-A', 1), ledgerTask('RQ-B', 2), ledgerTask('RQ-C', 3)]);
    const result = await readCommsImessageTasks({ limit: 2 }, { runsDir });
    expect(result).toMatchObject({ sourceState: 'ok', matched: null, omitted: 1 });
    expect(result.tasks?.map(task => task.jobId)).toEqual(['RQ-B', 'RQ-C']);
    // An unmatched exact selector is an honest matched:0, never another task.
    const miss = await readCommsImessageTasks({ jobId: 'RQ-Z', limit: 1 }, { runsDir });
    expect(miss).toMatchObject({ sourceState: 'ok', matched: 0, omitted: 0, tasks: [] });
  });

  it('reports matched and omitted over the filtered set before truncation', async () => {
    writeLedger([ledgerTask('RQ-A', 1), ledgerTask('RQ-B', 2, { peer: 'instinct' }), ledgerTask('RQ-C', 3)]);
    const result = await readCommsImessageTasks({ peer: 'instinct', limit: 1 }, { runsDir });
    expect(result).toMatchObject({
      sourceState: 'ok', ledgerState: 'present', matched: 1, omitted: 0,
      peer: 'instinct',
    });
    expect(result.tasks?.map(task => task.jobId)).toEqual(['RQ-B']);
    const all = await readCommsImessageTasks({ limit: 2 }, { runsDir });
    expect(all).toMatchObject({ matched: null, omitted: 1 });
    expect(all.tasks).toHaveLength(2);
  });

  it('marks a verified-absent ledger missing with an honest empty page', async () => {
    const result = await readCommsImessageTasks({ limit: 20 }, { runsDir });
    expect(result).toMatchObject({
      sourceState: 'ok', ledgerState: 'missing', queueState: 'ok',
      matched: null, omitted: 0, tasks: [],
    });
  });

  it('degrades an unreadable queue store to unavailable binding without failing the read', async () => {
    writeLedger([ledgerTask('RQ-A', 1)]);
    breakQueue();
    const result = await readCommsImessageTasks({ limit: 20 }, { runsDir });
    expect(result).toMatchObject({ sourceState: 'ok', queueState: 'unavailable', ledgerState: 'present' });
    expect(result.tasks?.[0]).toMatchObject({ queueBinding: 'unavailable', queueClaim: null });
  });

  it('reports unavailable with null tasks when the collector cannot run', async () => {
    const listTasks = (() => { throw new Error('boom /secret/path'); }) as CommsImessageTasksDeps['listTasks'];
    const result = await readCommsImessageTasks({ limit: 3 }, { runsDir, listTasks });
    expect(result).toMatchObject({
      sourceState: 'unavailable', ledgerState: 'missing', matched: null, omitted: null, tasks: null, limit: 3,
    });
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });

  it('rejects a malformed collector report as unavailable, never stale rows', async () => {
    const listTasks = (() => ({ schema: 'imessage.teammate-tasks.v1', state: 'unavailable', tasks: [ledgerTask('RQ-A', 1)] })) as unknown as CommsImessageTasksDeps['listTasks'];
    const result = await readCommsImessageTasks({ jobId: 'RQ-A', limit: 1 }, { runsDir, listTasks });
    expect(result).toMatchObject({ sourceState: 'unavailable', matched: null, tasks: null });
  });
});

describe('ashlr_comms_imessage_tasks argument gates', () => {
  it('refuses every non-selector key and malformed value before any store read', async () => {
    for (const args of [
      { runsDir: '/tmp/x' }, { root: '/tmp' }, { path: '/tmp' }, { cwd: '/tmp' },
      { home: '/tmp' }, { config: {} }, { send: true }, { enqueue: true },
      { poll: true }, { claim: true }, { extra: 1 },
      { jobId: 'bad id!' }, { peer: 'grok' }, { state: 'RUNNING' }, { kind: 'hack' },
      { limit: 0 }, { limit: 101 }, { limit: 1.5 }, { limit: '5' }, { limit: null },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    writeLedger([ledgerTask('RQ-A', 1)]);
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    const page = payload(result);
    expect(page['sourceState']).toBe('ok');
    expect(page['ledgerState']).toBe('present');
  });
});

describe('ashlr_comms_imessage_tasks read', () => {
  it('answers a verified-absent ledger as an honest empty page — never unavailable', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['schemaVersion']).toBe(1);
    expect(page['snapshotKind']).toBe('local-persisted');
    expect(page['authority']).toBe('none');
    expect(page['coverage']).toBe(COVERAGE);
    expect(page['sourceState']).toBe('ok');
    expect(page['ledgerState']).toBe('missing');
    expect(page['limit']).toBe(20);
    expect(page['jobId']).toBeNull();
    expect(page['matched']).toBeNull();
    expect(page['omitted']).toBe(0);
    expect(page['tasks']).toEqual([]);
  });

  it('projects stored rows through the whitelist with honest coverage and no private fields', async () => {
    writeLedger([ledgerTask('RQ-A', 1), ledgerTask('RQ-B', 2, REPLIED)]);
    const page = payload(await callNativeTool(TOOL_NAME, { state: 'replied' }));
    expect(page['sourceState']).toBe('ok');
    expect(page['state']).toBe('replied');
    expect(page['matched']).toBe(1);
    expect(page['omitted']).toBe(0);
    const tasks = page['tasks'] as Array<Record<string, unknown>>;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      jobId: 'RQ-B', peer: 'dot', resource: 'imsg:dot', state: 'replied',
      claimKey: 'queue:imsg.dot.RQ-B', queueBinding: 'missing', queueClaim: null,
      transportReceipt: { rowid: 11, sent: true, delivered: true, error: 0 },
      result: { rowid: 12, status: 'DONE', at: 6, evidence: 'peer-reported' },
    });
    const text = JSON.stringify(page);
    for (const privateField of ['private scope', 'private format', 'private summary', 'ashlrai/phantom']) {
      expect(text).not.toContain(privateField);
    }
    // The 32-hex envelope token never leaves through any field.
    expect(text).not.toContain('2'.padStart(32, '0'));
  });

  it('echoes the selectors and keeps the newest limit rows', async () => {
    writeLedger([ledgerTask('RQ-A', 1), ledgerTask('RQ-B', 2), ledgerTask('RQ-C', 3)]);
    const page = payload(await callNativeTool(TOOL_NAME, { peer: 'dot', kind: 'research', limit: 2 }));
    expect(page['peer']).toBe('dot');
    expect(page['kind']).toBe('research');
    expect(page['state']).toBeUndefined();
    expect(page['matched']).toBe(3);
    expect(page['omitted']).toBe(1);
    const tasks = page['tasks'] as Array<Record<string, unknown>>;
    expect(tasks.map(task => task['jobId'])).toEqual(['RQ-B', 'RQ-C']);
  });
});

describe('handleCommsImessageTasksTool', () => {
  it('refuses malformed arguments as an error payload and accepts the well-formed calls', async () => {
    await expect(handleCommsImessageTasksTool({ runsDir: '/tmp/x' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageTasksTool({ limit: 0 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageTasksTool({ peer: 'grok' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsImessageTasksTool({})).resolves.toMatchObject({ sourceState: 'ok', limit: 20 });
    await expect(handleCommsImessageTasksTool({ limit: 7 })).resolves.toMatchObject({ sourceState: 'ok', limit: 7 });
    await expect(handleCommsImessageTasksTool({ jobId: 'RQ-X', state: 'queued' }))
      .resolves.toMatchObject({ sourceState: 'ok', jobId: 'RQ-X', state: 'queued' });
  });
});

describe('fleet shim parity [comms-imessage-tasks-mcp]', () => {
  it('validates arguments identically on both surfaces', () => {
    expect(parseFleetImessageTasksArgs({})).toEqual({ limit: 20 });
    expect(parseFleetImessageTasksArgs({ jobId: 'RQ-1', peer: 'instinct', state: 'expired', kind: 'rebase', limit: 50 }))
      .toEqual({ jobId: 'RQ-1', peer: 'instinct', state: 'expired', kind: 'rebase', limit: 50 });
    for (const bad of [
      { runsDir: '/tmp' }, { limit: 0 }, { limit: 101 }, { peer: 'grok' }, { jobId: 'bad id!' }, { extra: 1 },
    ]) {
      expect(parseFleetImessageTasksArgs(bad)).toBeNull();
      expect(parseCommsImessageTasksArgs(bad)).toBeNull();
    }
  });

  it('serves the same envelope through the fleet-facing reader', async () => {
    writeLedger([ledgerTask('RQ-A', 1), ledgerTask('RQ-B', 2, REPLIED)]);
    const report = await readFleetImessageTasks({ state: 'replied', limit: 10 }, { runsDir });
    expect(report).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE, limit: 10, state: 'replied',
      ledgerState: 'present', matched: 1, omitted: 0,
    });
    expect(report.tasks?.[0]).toMatchObject({
      jobId: 'RQ-B', state: 'replied', queueBinding: 'missing',
      result: { rowid: 12, status: 'DONE', evidence: 'peer-reported' },
    });
  });

  it('keeps the fleet unavailable verdict identical to the native read', async () => {
    const report = await readFleetImessageTasks({ limit: 5 }, {
      runsDir,
      listTasks: (() => { throw new Error('boom'); }) as CommsImessageTasksDeps['listTasks'],
    });
    expect(report).toMatchObject({ sourceState: 'unavailable', matched: null, omitted: null, tasks: null, limit: 5 });
  });
});
