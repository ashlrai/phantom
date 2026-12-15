/**
 * ashlr_comms_slack_trace: the per-request Slack trace over the native
 * MCP surface — the same `readSlackTraceView` composition
 * `phm fleet slack-trace --json`/`ashlr fleet slack-trace` and the
 * isolated fleet server's `fleet_slack_trace` serve (through the
 * `src/mcp/fleet-slack-trace.ts` shim re-exporting the shared
 * `src/core/comms/slack-trace-mcp.ts` adapter over
 * `src/core/comms/slack-trace-view.ts`), where
 * `ashlr_comms_slack_evidence` answers one thread's sent-receipt
 * bundle, `ashlr_comms_slack_replies` the reply-binding counters,
 * `ashlr_comms_slack_status` the whole offline bridge report and
 * `ashlr_comms_work_state`/`ashlr_comms_work_trace` the bus
 * work-item state — none walks every ingested Slack request from
 * its journal receipt to its same-thread reply outcome in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, runs/state dirs, send,
 * enqueue and claim options and every other key before any store read,
 * the messageTs-requires-thread-and-channelId rule, the read-class
 * KILL exemption and the shared secret scrub every native result
 * passes — while the read itself runs against the hermetic HOME
 * exactly as `phm` resolves it: the Slack journal under
 * `<runs>/slack-bridge/journal.jsonl` and the send store under
 * `<home>/.ashlr/fleet/slack-transport/messages.json`, the same
 * server-owned roots the CLI reads.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID are stubbed per test into a
 * mkdtemp root; fixtures are written through the same on-disk shapes
 * the collectors read. No Slack, transport or provider calls; a `sent`
 * receipt is recorded send evidence, never delivery proof.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  handleCommsSlackTraceTool, parseCommsSlackTraceArgs, readCommsSlackTrace,
} from '../src/core/comms/slack-trace-mcp.js';
import {
  parseFleetSlackTraceArgs, readFleetSlackTrace,
} from '../src/mcp/fleet-slack-trace.js';
import { recordSlackObservation, type SlackObservation } from '../src/core/agents/slack-journal.js';
import { readSlackRequestTrace } from '../src/core/agents/slack-request-trace.js';
import { fakeRequestId, replyKey } from './helpers/slack-causal.js';
import type { SlackTraceClaim } from '../src/core/comms/slack-trace-work-items.js';

const TOOL_NAME = 'ashlr_comms_slack_trace';
const CH = 'C0FAKE0001';
const T1 = '1731000000.000100';
const MSG1 = '1731000010.000100';
const REPLY = '1731000050.000100';
const NOW = () => new Date('2025-11-07T18:00:00.000Z');
const AT1 = '2025-11-07T17:00:00.000Z';
const DIGEST = 'a'.repeat(64);
const CLIENT = '11111111-1111-1111-1111-111111111111';

let home: string;
let runsDir: string;
let stateDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-slack-trace-mcp-'));
  runsDir = join(home, '.ashlr-runs');
  stateDir = join(home, '.ashlr', 'fleet', 'slack-transport');
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

/** Journal/send-store fixture roots for the adapter-level deps seam. */
function fixture() {
  const base = mkdtempSync(join(home, 'fx-'));
  const runs = join(base, 'runs');
  const state = join(base, 'state');
  return { runsDir: runs, stateRoot: state, now: NOW };
}

const ingest = (deps: { runsDir: string }, at: string, messageTs: string, threadTs = T1,
  extra: Partial<SlackObservation> = {}) => {
  recordSlackObservation({ at, decision: 'ingested', channelId: CH, messageTs, threadTs,
    requestId: fakeRequestId(messageTs), bus: 'posted', authorId: 'UFAKE', ...extra },
    { runsDir: deps.runsDir });
};

function writeStore(stateRoot: string, forMessage: string): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateRoot, 'messages.json'), JSON.stringify({ version: 1, messages: {
    [replyKey(fakeRequestId(forMessage))]: { digest: DIGEST, clientId: CLIENT, expiresAt: 9e12,
      channel: CH, thread: T1, state: 'sent', ts: REPLY },
  } }), { mode: 0o600 });
}

const answeredFixture = () => {
  const deps = fixture();
  ingest(deps, AT1, MSG1);
  writeStore(deps.stateRoot, MSG1);
  return deps;
};

describe('ashlr_comms_slack_trace registration', () => {
  it('is a read-class native tool with the shared optional argument set', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        thread: { type: 'string', pattern: '^\\d{1,20}\\.\\d{1,10}$', description: expect.any(String) },
        channelId: { type: 'string', pattern: '^[CDG][A-Z0-9]{2,32}$', description: expect.any(String) },
        messageTs: { type: 'string', pattern: '^\\d{1,20}\\.\\d{1,10}$', description: expect.any(String) },
        workState: { type: 'boolean', description: expect.any(String) },
      },
      additionalProperties: false,
    });
    const schema = tool!.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual(['thread', 'channelId', 'messageTs', 'workState']);
  });
});

describe('adapter argument parsing', () => {
  it('accepts the empty call and every well-formed filter combination', () => {
    expect(parseCommsSlackTraceArgs({})).toEqual({});
    expect(parseCommsSlackTraceArgs({ thread: T1 })).toEqual({ thread: T1 });
    expect(parseCommsSlackTraceArgs({ channelId: CH })).toEqual({ channelId: CH });
    expect(parseCommsSlackTraceArgs({ thread: T1, channelId: CH, messageTs: MSG1, workState: true }))
      .toEqual({ thread: T1, channelId: CH, messageTs: MSG1, workState: true });
    expect(parseCommsSlackTraceArgs({ workState: false })).toEqual({ workState: false });
  });

  it('rejects malformed values, messageTs without thread+channelId and every foreign key', () => {
    for (const bad of [
      { thread: 'not-a-ts' }, { thread: '123' }, { thread: '1.2.3' }, { thread: null }, { thread: 42 },
      { channelId: 'bad-channel' }, { channelId: null }, { channelId: 7 },
      { messageTs: MSG1 }, { thread: T1, messageTs: MSG1 }, { channelId: CH, messageTs: MSG1 },
      { thread: T1, channelId: CH, messageTs: 'bad' }, { thread: T1, channelId: CH, messageTs: null },
      { workState: 'yes' }, { workState: 1 }, { workState: null },
      { thread: T1, runsDir: '/tmp' }, { thread: T1, stateRoot: '/tmp' },
      { thread: T1, root: '/tmp' }, { thread: T1, path: '/tmp' }, { thread: T1, cwd: '/tmp' },
      { thread: T1, send: true }, { thread: T1, enqueue: true }, { thread: T1, claim: true },
      { thread: T1, probe: true }, { thread: T1, now: 'x' }, { thread: T1, extra: 1 },
    ]) expect(parseCommsSlackTraceArgs(bad)).toBeNull();
  });
});

describe('adapter readers [comms-slack-trace-mcp]', () => {
  it('returns the CLI trace document verbatim and forwards the collection filters', async () => {
    const deps = answeredFixture();
    const seen: unknown[] = [];
    const result = await readCommsSlackTrace(
      { thread: T1, channelId: CH, messageTs: MSG1 },
      { ...deps, readTrace: (options) => { seen.push(options); return readSlackRequestTrace(options); } },
    );
    expect(result).toMatchObject({
      asOf: NOW().toISOString(),
      sources: { journal: 'ok', sends: 'ok' },
      counts: { total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 },
      collectionScope: { thread: T1, channelId: CH, messageTs: MSG1 },
    });
    expect((result as { rows: unknown[] }).rows).toHaveLength(1);
    // Only thread reaches the collector (the CLI --thread collection filter);
    // channelId/messageTs are the view's post-filters, echoed in collectionScope.
    expect(seen).toEqual([{ runsDir: deps.runsDir, stateRoot: deps.stateRoot, now: deps.now, thread: T1 }]);
  });

  it('adds work-state rows and claimSources only when asked', async () => {
    const deps = answeredFixture();
    const claims: SlackTraceClaim[] = [{ claimId: 'claim-fake-1', repo: 'fake/repo', agent: 'fake-agent', threadKey: `slack:T0FAKE0001:${CH}:${T1}` }];
    const plain = await readCommsSlackTrace({}, deps) as Record<string, unknown>;
    expect(plain['claimSources']).toBeUndefined();
    expect((plain['rows'] as Record<string, unknown>[])[0]!['state']).toBeUndefined();

    const classified = await readCommsSlackTrace({ workState: true }, { ...deps, readClaims: () => claims }) as Record<string, unknown>;
    expect(classified['claimSources']).toEqual({ board: 'ok', bindings: 'ok' });
    expect((classified['rows'] as Record<string, unknown>[])[0]).toMatchObject({ state: 'ASSIGNED', stateAsOf: AT1, stateMissing: [] });
  });

  it('degrades a throwing collector to the fixed unavailable document, never raw detail', async () => {
    const result = await readCommsSlackTrace(
      { thread: T1 },
      { now: NOW, readTrace: () => { throw new Error('private-collector-detail /secret/path'); } },
    );
    expect(result).toMatchObject({
      asOf: NOW().toISOString(), rows: [],
      counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
      collectionScope: { thread: T1 },
    });
    expect(JSON.stringify(result)).not.toContain('private-collector-detail');
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });

  it('bounds a read that never resolves to the timeout verdict', async () => {
    const result = await readCommsSlackTrace({}, { readTrace: () => new Promise<never>(() => {}), timeoutMs: 20 });
    expect(result).toEqual({ status: 'unknown', reason: 'slack-trace-timeout' });
  });
});

describe('ashlr_comms_slack_trace argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      { thread: 'bad' }, { channelId: 'bad' }, { messageTs: MSG1 }, { thread: T1, messageTs: MSG1 },
      { workState: 'yes' }, { thread: T1, runsDir: '/tmp/x' }, { thread: T1, stateRoot: '/tmp' },
      { thread: T1, root: '/tmp' }, { thread: T1, path: '/tmp' }, { thread: T1, cwd: '/tmp' },
      { thread: T1, send: true }, { thread: T1, enqueue: true }, { thread: T1, claim: true },
      { thread: T1, extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, {});
    expect(result.isError).not.toBe(true);
    expect(payload(result)['sources']).toEqual({ journal: 'missing', sends: 'missing' });
  });
});

describe('ashlr_comms_slack_trace read', () => {
  it('answers a verified-absent store as an honest empty trace — never unavailable', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['asOf']).toBeTruthy();
    expect(page['sources']).toEqual({ journal: 'missing', sends: 'missing' });
    expect(page['rows']).toEqual([]);
    expect(page['counts']).toEqual({ total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 });
    expect(page['sourceState']).toBeUndefined();
    expect(page['collectionScope']).toEqual({});
    expect(page['scope']).toContain('does not prove current runtime reachability');
  });

  it('joins the journal and send store into a receipt-backed answered row without leaking private fields', async () => {
    ingest({ runsDir }, AT1, MSG1);
    writeStore(stateDir, MSG1);
    const page = payload(await callNativeTool(TOOL_NAME, {}));
    expect(page['sources']).toEqual({ journal: 'ok', sends: 'ok' });
    const rows = page['rows'] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channelId: CH, threadTs: T1, messageTs: MSG1, at: AT1,
      ingress: 'posted', outcome: 'answered', replyTs: REPLY,
    });
    expect(page['counts']).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });
    const serialized = JSON.stringify(page);
    for (const forbidden of ['UFAKE', fakeRequestId(MSG1), DIGEST, CLIENT, home]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('scopes thread/channel/message filters and classifies work state against empty ownership stores', async () => {
    ingest({ runsDir }, AT1, MSG1);
    writeStore(stateDir, MSG1);

    const scoped = payload(await callNativeTool(TOOL_NAME, { thread: T1, channelId: CH, messageTs: MSG1 }));
    expect(scoped['collectionScope']).toEqual({ thread: T1, channelId: CH, messageTs: MSG1 });
    expect((scoped['rows'] as unknown[]).length).toBe(1);

    const classified = payload(await callNativeTool(TOOL_NAME, { workState: true }));
    expect(classified['claimSources']).toEqual({ board: 'ok', bindings: 'ok' });
    const row = (classified['rows'] as Array<Record<string, unknown>>)[0]!;
    expect(row['state']).toBe('RECEIVED');
    expect(row['stateMissing']).toEqual(expect.arrayContaining(['named owner', 'durable claim receipt']));
  });
});

describe('handleCommsSlackTraceTool', () => {
  it('refuses malformed arguments as an error payload and accepts the well-formed calls', async () => {
    await expect(handleCommsSlackTraceTool({ thread: 'bad' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackTraceTool({ messageTs: MSG1 })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackTraceTool({ thread: T1, runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackTraceTool({})).resolves.toMatchObject({ sources: { journal: 'missing', sends: 'missing' } });
  });
});

describe('fleet shim parity [comms-slack-trace-mcp]', () => {
  it('validates arguments identically on both surfaces', () => {
    expect(parseFleetSlackTraceArgs({})).toEqual({});
    expect(parseFleetSlackTraceArgs({ thread: T1, channelId: CH, messageTs: MSG1, workState: true }))
      .toEqual({ thread: T1, channelId: CH, messageTs: MSG1, workState: true });
    for (const bad of [
      { thread: 'bad' }, { messageTs: MSG1 }, { thread: T1, messageTs: MSG1 },
      { workState: 'yes' }, { thread: T1, runsDir: '/tmp' }, { thread: T1, send: true }, { thread: T1, extra: 1 },
    ]) {
      expect(parseFleetSlackTraceArgs(bad)).toBeNull();
      expect(parseCommsSlackTraceArgs(bad)).toBeNull();
    }
  });

  it('serves the identical document through the fleet-facing reader', async () => {
    const deps = answeredFixture();
    const native = await readCommsSlackTrace({ thread: T1 }, deps);
    const fleet = await readFleetSlackTrace({ thread: T1 }, deps);
    expect(fleet).toEqual(native);
    expect(fleet).toMatchObject({ rows: [expect.objectContaining({ outcome: 'answered', replyTs: REPLY })] });
  });

  it('keeps the fleet degraded verdict identical to the native read', async () => {
    const deps = { now: NOW, readTrace: () => { throw new Error('boom'); } };
    const native = await readCommsSlackTrace({ thread: T1, channelId: CH, messageTs: MSG1, workState: true }, deps);
    const fleet = await readFleetSlackTrace({ thread: T1, channelId: CH, messageTs: MSG1, workState: true }, deps);
    expect(fleet).toEqual(native);
    expect(fleet).toMatchObject({
      sourceState: 'unavailable', rows: [],
      collectionScope: { thread: T1, channelId: CH, messageTs: MSG1 },
      claimSources: { board: 'unavailable', bindings: 'unavailable' },
      sources: { journal: 'degraded', sends: 'degraded' },
    });
  });
});
