/**
 * fleet_comms_agent_runs: the Comms role's run-journal read over the
 * isolated fleet MCP server — the same commsRuns projection
 * `phm comms-agent runs --json` and the native
 * `ashlr_comms_agent_runs` tool serve under the shared argument rule:
 * since/before window each record's at stamp in one [since, before)
 * window, limit caps the page while matched keeps the true filtered
 * total, truncated marks a clipped page and skipped counts the damaged
 * runs.jsonl rows. fleet_comms_agent_status reports only lastRun — the
 * newest completed pass — so pass history had no fleet read.
 *
 * Hermetic: injected readers and crafted comms-agent stores under temp
 * dirs — never the real home, runs dir or standing-approvals file.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetCommsAgentRunsArgs, readFleetCommsAgentRuns } from '../src/mcp/fleet-comms-agent-runs.js';
import { commsRuns, type CommsRunsResult } from '../src/core/comms-agent/run.js';
import { appendRunRecord, type CommsRunRecord } from '../src/core/comms-agent/store.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_agent_runs';

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp runs root holding a crafted `<root>/comms-agent/` store. */
function runsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-agent-runs-'));
  roots.push(dir);
  mkdirSync(join(dir, 'comms-agent'), { recursive: true });
  return dir;
}

function runRecord(at: string, kept: number): CommsRunRecord {
  return {
    at,
    schema: 'comms-agent.run.v1',
    lane: 'local',
    laneReason: 'The router selected an available lane.',
    triage: { kept, archived: 1, drafted: 1, deleted: 0 },
    sends: [
      { transport: 'email', recipient: 'ada@example.com', status: 'drafted', reason: 'Needs owner approval.' },
      { transport: 'imessage', recipient: '+1555', status: 'refused', reason: 'Communications are paused.' },
    ],
    summaries: [{ id: 'mail-1', class: 'person', summary: 'Question from Ada' }],
  };
}

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-agent-runs-test', version: '1.0.0' });
  connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, args?: Record<string, unknown>) {
  const result = await client.callTool({ name: TOOL, arguments: args });
  const content = result.content as Array<{ type: string; text: string }>;
  return { result, parsed: JSON.parse(content[0]!.text) as Record<string, unknown> };
}

describe('fleet_comms_agent_runs argument parsing', () => {
  it('parses the shared filter set into the commsRuns filter', () => {
    expect(parseFleetCommsAgentRunsArgs({})).toEqual({});
    expect(parseFleetCommsAgentRunsArgs({
      since: '2026-01-01T00:00:00.000Z', before: '15m', limit: 5, contains: 'deploy',
    })).toEqual({
      since: Date.parse('2026-01-01T00:00:00.000Z'), before: expect.any(Number), limit: 5, contains: 'deploy',
    });
  });

  it('rejects unknown keys and every malformed value before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { runsDir: '/tmp/x' },
      { since: 'bogus' }, { before: 12 }, { limit: 0 }, { limit: 201 }, { limit: 1.5 },
      { contains: '' }, { contains: '   ' }, { contains: 42 }, { contains: 'x'.repeat(513) },
      { transport: 'email' }, { class: 'owner' }, { status: 'sent' }, { extra: 1 },
    ]) expect(parseFleetCommsAgentRunsArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_agent_runs reader', () => {
  it('hands the parsed filter and resolved runs root to the shared read', async () => {
    const seen: Array<{ dir: string; filter: unknown }> = [];
    const result = await readFleetCommsAgentRuns(
      { since: 1700000000000, limit: 3 },
      {
        runsDir: () => '/tmp/agent-runs',
        runs: (dir, filter) => {
          seen.push({ dir, filter });
          return Promise.resolve({
            ok: true as const, schema: 'comms-agent.runs.v1' as const,
            matched: 0, truncated: false, skipped: 0, runs: [],
          });
        },
      },
    );
    expect(seen).toEqual([{ dir: '/tmp/agent-runs', filter: { since: 1700000000000, limit: 3 } }]);
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      ok: true, schema: 'comms-agent.runs.v1', matched: 0, truncated: false, skipped: 0,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('reads the real projection: crafted journals page newest-first with the window and limit honesty', async () => {
    const root = runsDir();
    await appendRunRecord(root, runRecord('2026-01-01T00:00:00.000Z', 1));
    await appendRunRecord(root, runRecord('2026-01-02T00:00:00.000Z', 2));
    await appendRunRecord(root, runRecord('2026-01-03T00:00:00.000Z', 3));
    // A damaged row could be a completed pass: skipped names it, never silent.
    writeFileSync(join(root, 'comms-agent', 'runs.jsonl'), '{ not json\n', { flag: 'a', mode: 0o600 });

    const runs = (filter = {}) => readFleetCommsAgentRuns(filter, {
      runsDir: () => root,
      runs: (dir, f) => commsRuns(dir, f),
    });

    const all = await runs();
    expect(all).toMatchObject({
      schemaVersion: 1, ok: true, schema: 'comms-agent.runs.v1',
      matched: 3, truncated: false, skipped: 1,
    });
    const rows = (all as { runs: Array<{ at: string; kept: number; sendOutcomes: { sent: number; drafted: number; refused: number }; summaries: unknown[] | null }> }).runs;
    // Newest first; each entry is the lastRun projection — triage depth,
    // send outcome counts and the pass's per-message decisions.
    expect(rows.map(row => row.at)).toEqual([
      '2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
    ]);
    expect(rows[0]).toMatchObject({
      lane: 'local', kept: 3,
      sendOutcomes: { sent: 0, drafted: 1, refused: 1 },
      summaries: [{ id: 'mail-1', class: 'person', summary: 'Question from Ada' }],
    });

    // limit clips the page while matched keeps the true filtered total.
    const clipped = await runs({ limit: 2 });
    expect(clipped).toMatchObject({ matched: 3, truncated: true });
    expect((clipped as { runs: unknown[] }).runs).toHaveLength(2);

    // since/before window on the completion stamp under [since, before) —
    // the same rule the CLI's --since/--before applies, bounds as epoch ms.
    const windowed = await runs({
      since: Date.parse('2026-01-02T00:00:00.000Z'),
      before: Date.parse('2026-01-03T00:00:00.000Z'),
    });
    expect(windowed).toMatchObject({ matched: 1, truncated: false });
    expect((windowed as { runs: Array<{ at: string }> }).runs.map(row => row.at)).toEqual(['2026-01-02T00:00:00.000Z']);
  });

  it('filters passes on laneReason and triage summary text under --contains', async () => {
    const root = runsDir();
    const record = (at: string, laneReason: string, summary: string | null): CommsRunRecord => ({
      at,
      schema: 'comms-agent.run.v1',
      lane: 'local',
      laneReason,
      triage: { kept: 1, archived: 0, drafted: 0, deleted: 0 },
      sends: [],
      ...(summary === null ? {} : { summaries: [{ id: 'mail-1', class: 'person' as const, summary }] }),
    });
    await appendRunRecord(root, record('2026-01-01T00:00:00.000Z', 'The router picked the deploy lane.', 'Question about the billing export'));
    await appendRunRecord(root, record('2026-01-02T00:00:00.000Z', 'The router picked the review lane.', 'Newsletter digest'));
    // A pre-summaries record carries no per-message decisions: it can match
    // on its laneReason alone, never on decisions it never recorded.
    await appendRunRecord(root, record('2026-01-03T00:00:00.000Z', 'The router picked the deploy lane.', null));

    const runs = (filter = {}) => readFleetCommsAgentRuns(filter, {
      runsDir: () => root,
      runs: (dir, f) => commsRuns(dir, f),
    });

    // Summary text matches case-insensitively with whitespace collapsed.
    const billing = await runs({ contains: 'BILLING   export' });
    expect(billing).toMatchObject({ matched: 1, truncated: false });
    expect((billing as { runs: Array<{ at: string }> }).runs.map(row => row.at))
      .toEqual(['2026-01-01T00:00:00.000Z']);

    // laneReason is searchable free text too — both deploy-lane passes list,
    // newest first, the pre-summaries record included.
    const deploy = await runs({ contains: 'deploy lane' });
    expect(deploy).toMatchObject({ matched: 2 });
    expect((deploy as { runs: Array<{ at: string }> }).runs.map(row => row.at))
      .toEqual(['2026-01-03T00:00:00.000Z', '2026-01-01T00:00:00.000Z']);

    // A needle no free-text field carries is an honest empty match.
    const none = await runs({ contains: 'no such pass text' });
    expect(none).toMatchObject({ matched: 0 });
    expect((none as { runs: unknown[] }).runs).toEqual([]);
  });

  it('reports an absent journal as an honest empty page', async () => {
    const root = runsDir();
    const result = await readFleetCommsAgentRuns({}, {
      runsDir: () => root,
      runs: (dir, f) => commsRuns(dir, f),
    });
    expect(result).toMatchObject({ ok: true, schema: 'comms-agent.runs.v1', matched: 0, skipped: 0 });
    expect((result as { runs: unknown[] }).runs).toEqual([]);
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsAgentRuns(
      {},
      {
        runsDir: () => '/tmp/agent-runs',
        runs: () => Promise.reject(new Error('fake private exception /secret/path')),
      },
    );
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-agent-runs-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_agent_runs over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const result: CommsRunsResult = {
      ok: true,
      schema: 'comms-agent.runs.v1',
      matched: 1, truncated: false, skipped: 0,
      runs: [{
        at: '2026-01-03T00:00:00.000Z', lane: 'local',
        laneReason: 'The router selected an available lane.',
        kept: 3, archived: 1, drafted: 1,
        sendOutcomes: { sent: 0, drafted: 1, refused: 1 },
        summaries: [{ id: 'mail-1', class: 'person', summary: 'Question from ada@example.com about the deploy' }],
      }],
    };
    const client = await connect({
      commsAgentRuns: filter => readFleetCommsAgentRuns(filter, { runs: () => Promise.resolve(result) }),
    });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({
      properties: { since: { type: 'string' }, before: { type: 'string' }, limit: { type: 'integer' } },
      additionalProperties: false,
    });
    const { parsed } = await call(client, { since: '2026-01-01T00:00:00.000Z', limit: 10 });
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed).toMatchObject({
      ok: true, schema: 'comms-agent.runs.v1', matched: 1, truncated: false, skipped: 0,
    });
    const runs = (parsed as { runs: Array<{ at: string; summaries: Array<{ summary: string }> | null }> }).runs;
    expect(runs.map(row => row.at)).toEqual(['2026-01-03T00:00:00.000Z']);
    // The server's uniform private-text scrub redacts the feeder address
    // inside the triage summary exactly as every other fleet read
    // serializes private text.
    expect(runs[0]!.summaries![0]!.summary).not.toContain('ada@example.com');
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
    await expect(call(client, { since: 'bogus' })).rejects.toThrow();
    await expect(call(client, { limit: 0 })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsAgentRuns: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalog', () => {
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_agent_runs` \|/m);
  });
});
