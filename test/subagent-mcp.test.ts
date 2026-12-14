/**
 * ashlr_subagent / fleet_subagent: the subagent record-store reads over
 * both MCP surfaces — the same `listSubagents`/`readSubagentResult`
 * projections `phm subagent list --parent` and `phm subagent result`
 * serve through the one shared adapter in
 * `src/core/subagent/subagent-mcp.ts`. The unified inbox's subagents
 * source itemizes only unsettled records fleet-wide, `agents bus status`'s
 * subagents probe reports counts only and `fleet live-sessions` folds the
 * store into the session tree — none answers "which children did this
 * parent spawn, or what did one record resolve to" in one call, so an
 * MCP-connected agent that planned a bounded child through
 * `phm subagent spawn` had to shell out to `phm`.
 *
 * Two layers are covered: `callNativeTool` proves the gated native
 * pipeline — schema validation, the strict argument allowlist that
 * refuses caller roots/paths/clocks/homes and every malformed op before
 * any store read, the KILL switch never gating a read, and the shared
 * secret scrub every native result passes — while `createFleetServer`
 * proves the isolated surface advertises the tool read-only, enforces
 * the same parse and dispatches to the same projection. Both reads run
 * against the hermetic HOME exactly as `phm` resolves
 * `<home>/.ashlr/subagents`, seeded through the same `writeSubagentRecord`
 * verb the store's own writer uses.
 *
 * Hermetic: HOME/ASHLR_HOME are stubbed per test into a mkdtemp root; no
 * real ~/.ashlr is touched.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { createFleetServer } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import {
  parseSubagentArgs, readSubagentRecordTool, handleSubagentTool, SUBAGENT_OPS,
} from '../src/core/subagent/subagent-mcp.js';
import { writeSubagentRecord, type SubagentRecord } from '../src/core/subagent/spawn.js';

const NATIVE = 'ashlr_subagent';
const FLEET = 'fleet_subagent';

let home: string;
const connections: Client[] = [];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'subagent-mcp-'));
  // store() resolves <homedir()>/.ashlr/subagents — the test setup mocks
  // homedir() to follow HOME on every platform, so stubbing HOME places
  // the store inside the temp root exactly as a default install resolves.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(connections.splice(0).map(client => client.close()));
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const read = async (args: Record<string, unknown> = {}) => {
  const result = await callNativeTool(NATIVE, args);
  expect(result.isError, JSON.stringify(args)).not.toBe(true);
  return payload(result);
};

/** One valid subagent.v1 record — the strict schema writeSubagentRecord parses. */
function record(over: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    schema: 'subagent.v1',
    id: 'sa-0123456789abcdef',
    parent_id: 'job:root',
    depth: 1,
    tier: 'fast',
    lane: 'local',
    model: 'local-coder:small',
    tools_allowed: ['read', 'search'],
    write_scope: ['src/**'],
    max_tokens: 16000,
    max_cost_class: 'local',
    state: 'held',
    result_ref: null,
    created_at: '2026-11-17T12:00:00.000Z',
    reason_codes: [],
    task_digest: 'a'.repeat(64),
    ...over,
  };
}

async function seed(records: SubagentRecord[]) {
  for (const item of records) await writeSubagentRecord(item, { home });
}

async function connectFleet(extra: Record<string, unknown> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'subagent-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function callFleet(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: FLEET, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('subagent MCP argument parsing', () => {
  it('accepts the two ops with their per-op required argument and nothing else', () => {
    expect(parseSubagentArgs({ op: 'list', parent: 'job:root' })).toEqual({ op: 'list', parent: 'job:root' });
    expect(parseSubagentArgs({ op: 'result', id: 'sa-0123456789abcdef' })).toEqual({ op: 'result', id: 'sa-0123456789abcdef' });
    expect(SUBAGENT_OPS).toEqual(['list', 'result']);
  });

  it.each([
    [{}], [{ op: 'bogus' }], [{ op: 'LIST' }], [{ op: 1 }], [{ op: null }], [{ op: ['list'] }],
    // Per-op allowlist: parent on list only, id on result only.
    [{ op: 'list' }], [{ op: 'list', id: 'sa-0123456789abcdef' }],
    [{ op: 'result' }], [{ op: 'result', parent: 'job:root' }],
    // Grammar: parent is the session/job identifier rule, id the sa- record rule.
    [{ op: 'list', parent: '' }], [{ op: 'list', parent: 'has space' }],
    [{ op: 'list', parent: '-lead' }], [{ op: 'list', parent: 'x'.repeat(129) }],
    [{ op: 'list', parent: 5 }], [{ op: 'list', parent: null }],
    [{ op: 'result', id: 'bogus' }], [{ op: 'result', id: 'sa-XYZ' }],
    [{ op: 'result', id: 'sa-0123456789abcde' }], [{ op: 'result', id: 5 }], [{ op: 'result', id: null }],
    // Caller roots, paths, cwds, homes, runs-roots and clocks are all refused.
    [{ op: 'list', parent: 'job:root', root: '/tmp/x' }],
    [{ op: 'list', parent: 'job:root', home: '/tmp/x' }],
    [{ op: 'list', parent: 'job:root', dir: '/tmp/x' }],
    [{ op: 'list', parent: 'job:root', cwd: '/tmp' }],
    [{ op: 'list', parent: 'job:root', path: '/tmp/x' }],
    [{ op: 'list', parent: 'job:root', runsRoot: '/tmp/x' }],
    [{ op: 'list', parent: 'job:root', now: 5 }],
    [{ op: 'list', parent: 'job:root', nowMs: 5 }],
    [{ op: 'result', id: 'sa-0123456789abcdef', extra: 1 }],
  ])('rejects invalid arguments: %j', async args => {
    expect(parseSubagentArgs(args)).toBeNull();
    await expect(handleSubagentTool(args)).resolves.toEqual({ error: 'invalid' });
  });
});

describe('ashlr_subagent registration', () => {
  it('is a read-class native tool with the op/parent/id schema', () => {
    expect(nativeToolSafety(NATIVE)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NATIVE);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['list', 'result'] },
        parent: { type: 'string' },
        id: { type: 'string' },
      },
    });
    expect(Object.keys((tool!.inputSchema as { properties: object }).properties).sort())
      .toEqual(['id', 'op', 'parent']);
  });
});

describe('ashlr_subagent argument gates', () => {
  it('refuses missing and unknown ops before any store read', async () => {
    for (const args of [{}, { op: 'bogus' }, { op: 'LIST' }, { op: 1 }, { op: null }, { op: ['list'] }]) {
      const result = await callNativeTool(NATIVE, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('enforces the per-op allowlist — parent on list only, id on result only', async () => {
    const bad: Record<string, unknown>[] = [
      { op: 'list' }, { op: 'list', id: 'sa-0123456789abcdef' },
      { op: 'result' }, { op: 'result', parent: 'job:root' },
      { op: 'show' }, { op: 'spawn' },
    ];
    for (const args of bad) {
      const result = await callNativeTool(NATIVE, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('refuses caller roots, homes, dirs, clocks and unknown keys', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'nowMs', 'path', 'home', 'dir', 'store', 'extra']) {
      const result = await callNativeTool(NATIVE, { op: 'list', parent: 'job:root', [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const page = await read({ op: 'list', parent: 'job:root' });
    expect(page.op).toBe('list');
    expect(page.count).toBe(0);
  });
});

describe('ashlr_subagent list', () => {
  it('reports a verified-empty store on a missing directory — never an invented list', async () => {
    const page = await read({ op: 'list', parent: 'job:root' });
    expect(page.op).toBe('list');
    expect(page.schema).toBe('subagent.list.v1');
    expect(page.parent_id).toBe('job:root');
    expect(page.count).toBe(0);
    expect(page.subagents).toEqual([]);
    expect(page.schemaVersion).toBe(1);
    expect(page.snapshotKind).toBe('local-persisted');
    expect(page.authority).toBe('none');
    expect(typeof page.generatedAt).toBe('string');
  });

  it('lists only the named parent\'s persisted children oldest-first', async () => {
    await seed([
      record({ id: 'sa-aaaaaaaaaaaaaaaa', parent_id: 'job:root', created_at: '2026-11-17T12:00:01.000Z', state: 'held' }),
      record({ id: 'sa-bbbbbbbbbbbbbbbb', parent_id: 'job:root', created_at: '2026-11-17T12:00:02.000Z', state: 'running', depth: 2 }),
      record({ id: 'sa-cccccccccccccccc', parent_id: 'job:other', created_at: '2026-11-17T12:00:03.000Z' }),
    ]);
    const page = await read({ op: 'list', parent: 'job:root' });
    expect(page.schema).toBe('subagent.list.v1');
    expect(page.count).toBe(2);
    const rows = page.subagents as Array<Record<string, unknown>>;
    expect(rows.map(row => row.id)).toEqual(['sa-aaaaaaaaaaaaaaaa', 'sa-bbbbbbbbbbbbbbbb']);
    expect(rows[0]).toMatchObject({ parent_id: 'job:root', state: 'held', lane: 'local', depth: 1 });
    expect(rows[1]).toMatchObject({ state: 'running', depth: 2 });
    // A record carries a task digest, never raw task text.
    expect(JSON.stringify(page)).not.toContain('Review a bounded change');
    expect(JSON.stringify(page)).not.toContain('task_text');
  });
});

describe('ashlr_subagent result', () => {
  it('returns the outcome fields for a persisted record', async () => {
    await seed([record({
      id: 'sa-0123456789abcdef', state: 'completed',
      result_ref: 'run:abc123', lane: 'codex', reason_codes: ['apply-inert-no-scoped-live-path'],
    })]);
    const page = await read({ op: 'result', id: 'sa-0123456789abcdef' });
    expect(page.op).toBe('result');
    expect(page.schema).toBe('subagent.result.v1');
    expect(page.id).toBe('sa-0123456789abcdef');
    expect(page.found).toBe(true);
    expect(page.state).toBe('completed');
    expect(page.result_ref).toBe('run:abc123');
    expect(page.lane).toBe('codex');
    expect(page.depth).toBe(1);
    expect(page.reason_codes).toEqual(['apply-inert-no-scoped-live-path']);
  });

  it('reports found:false with null fields for a proven-absent record — never an invented one', async () => {
    await seed([record({ id: 'sa-ffffffffffffffff' })]);
    const page = await read({ op: 'result', id: 'sa-0123456789abcdef' });
    expect(page.found).toBe(false);
    expect(page.state).toBeNull();
    expect(page.result_ref).toBeNull();
    expect(page.lane).toBeNull();
    expect(page.depth).toBeNull();
    expect(page.reason_codes).toEqual([]);
  });
});

describe('readSubagentRecordTool honesty', () => {
  it('reports unavailable — never an invented empty or healthy set — when a read throws', async () => {
    const list = await readSubagentRecordTool(
      { op: 'list', parent: 'job:root' },
      { list: (() => { throw new Error('store boom'); }) as never },
    );
    expect(list).toMatchObject({ status: 'unavailable', op: 'list', schemaVersion: 1 });
    const result = await readSubagentRecordTool(
      { op: 'result', id: 'sa-0123456789abcdef' },
      { result: (() => { throw new Error('store boom'); }) as never },
    );
    expect(result).toMatchObject({ status: 'unavailable', op: 'result' });
  });
});

describe('fleet_subagent MCP tool', () => {
  it('is advertised read-only in the catalog order with the op/parent/id schema', async () => {
    const client = await connectFleet();
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual([...FLEET_MCP_TOOL_NAMES]);
    const tool = tools.find(candidate => candidate.name === FLEET);
    expect(tool?.annotations).toEqual({
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    expect(tool?.description).toContain('listSubagents');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['list', 'result'] },
        parent: { type: 'string' },
        id: { type: 'string' },
      },
    });
  });

  it.each([
    [{}], [{ op: 'bogus' }], [{ op: 'spawn' }],
    [{ op: 'list' }], [{ op: 'list', id: 'sa-0123456789abcdef' }],
    [{ op: 'result' }], [{ op: 'result', parent: 'job:root' }],
    [{ op: 'list', parent: 'job:root', home: '/tmp/x' }],
    [{ op: 'result', id: 'sa-0123456789abcdef', root: '/tmp/x' }],
  ])('rejects invalid arguments before invoking the reader: %j', async args => {
    const subagent = vi.fn();
    const client = await connectFleet({ subagent });
    await expect(client.callTool({ name: FLEET, arguments: args }))
      .rejects.toMatchObject({ code: -32602 });
    expect(subagent).not.toHaveBeenCalled();
  });

  it('serves the same list and result projections the native surface does', async () => {
    await seed([
      record({ id: 'sa-aaaaaaaaaaaaaaaa', parent_id: 'job:root', state: 'held', created_at: '2026-11-17T12:00:01.000Z' }),
      record({ id: 'sa-bbbbbbbbbbbbbbbb', parent_id: 'job:root', state: 'running', created_at: '2026-11-17T12:00:02.000Z' }),
    ]);
    const client = await connectFleet();
    const list = await callFleet(client, { op: 'list', parent: 'job:root' });
    expect(list.parsed).toMatchObject({
      op: 'list', schema: 'subagent.list.v1', parent_id: 'job:root', count: 2,
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    });
    expect((list.parsed.subagents as Array<Record<string, unknown>>).map(row => row.id))
      .toEqual(['sa-aaaaaaaaaaaaaaaa', 'sa-bbbbbbbbbbbbbbbb']);
    const result = await callFleet(client, { op: 'result', id: 'sa-aaaaaaaaaaaaaaaa' });
    expect(result.parsed).toMatchObject({
      op: 'result', schema: 'subagent.result.v1', id: 'sa-aaaaaaaaaaaaaaaa',
      found: true, state: 'held',
    });
    const absent = await callFleet(client, { op: 'result', id: 'sa-ffffffffffffffff' });
    expect(absent.parsed).toMatchObject({ found: false, state: null });
  });
});
