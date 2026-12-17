/**
 * ashlr_comms_slack_evidence: the durable per-thread Slack evidence
 * bundle over the native MCP surface — the same `readSlackEvidenceBundle`
 * collector `phm fleet slack-evidence`/`ashlr fleet slack-evidence` and
 * the isolated fleet server's `fleet_slack_evidence` serve (through the
 * `src/mcp/fleet-slack-evidence.ts` shim re-exporting the shared
 * `src/core/comms/slack-evidence-mcp.ts` adapter), where
 * `ashlr_comms_channel_health` reports only the Slack bridge's one
 * LIVE/DEGRADED verdict with its request-coverage proof,
 * `ashlr_comms_channels` the owner-channel matrix row and no other
 * native read answers "for this Slack thread, which ingested requests
 * have a same-thread `sent` receipt and which do not" in one call.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the argument rules that refuse caller roots, runs/state dirs, send,
 * enqueue and claim options and every other key before any store read,
 * the read-class KILL exemption and the shared secret scrub every
 * native result passes — while the read itself runs against the
 * hermetic HOME exactly as `phm` resolves it: the Slack journal under
 * `<home>/.ashlr-runs/slack-bridge/journal.jsonl` and the send store
 * under `<home>/.ashlr/fleet/slack-transport/messages.json`, the same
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
  handleCommsSlackEvidenceTool, parseCommsSlackEvidenceArgs, readCommsSlackEvidence,
  type CommsSlackEvidenceBundle,
} from '../src/core/comms/slack-evidence-mcp.js';
import {
  parseFleetSlackEvidenceArgs, readFleetSlackEvidence,
} from '../src/mcp/fleet-slack-evidence.js';
import { readSlackEvidenceBundle } from '../src/core/agents/slack-evidence-bundle.js';
import { fakeRequestId, replyKey, storeRow } from './helpers/slack-causal.js';

const TOOL_NAME = 'ashlr_comms_slack_evidence';
const THREAD = '1731000000.000100';
const CHANNEL_A = 'C0FAKE0001';
const CHANNEL_B = 'C0FAKE0002';
const TARGET_TS = '1731000010.000100';
const SIBLING_TS = '1731000020.000100';

let home: string;
let runsDir: string;
let stateDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-slack-evidence-mcp-'));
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
function fixture(journal?: string, messages?: Record<string, unknown>) {
  const base = mkdtempSync(join(home, 'fx-'));
  const runs = join(base, 'runs');
  const state = join(base, 'state');
  mkdirSync(join(runs, 'slack-bridge'), { recursive: true, mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  if (journal !== undefined) writeFileSync(join(runs, 'slack-bridge', 'journal.jsonl'), journal, { mode: 0o600 });
  if (messages !== undefined) writeFileSync(join(state, 'messages.json'), JSON.stringify({ version: 1, messages }), { mode: 0o600 });
  return { runsDir: runs, stateRoot: state, now: () => new Date('2024-11-07T18:00:00.000Z') };
}

/** Same on-disk shapes under the stubbed HOME for the real native read. */
function writeHomeFixture(journal: string, messages: Record<string, unknown>): void {
  mkdirSync(join(runsDir, 'slack-bridge'), { recursive: true, mode: 0o700 });
  writeFileSync(join(runsDir, 'slack-bridge', 'journal.jsonl'), journal, { mode: 0o600 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, 'messages.json'), JSON.stringify({ version: 1, messages }), { mode: 0o600 });
}

const requestId = fakeRequestId('comms-slack-evidence');
const journalRow = (extra: object = {}) => JSON.stringify({
  at: '2024-11-07T12:00:00.000Z', decision: 'ingested', bus: 'posted',
  channelId: CHANNEL_A, threadTs: THREAD, messageTs: TARGET_TS,
  authorId: 'UFAKE', text: 'private request text', requestId, ...extra,
});
const sentReceipt = storeRow({ channel: CHANNEL_A, thread: THREAD, state: 'sent', ts: '1731000050.000100' });

describe('ashlr_comms_slack_evidence registration', () => {
  it('is a read-class native tool requiring thread with the shared argument set', () => {
    expect(nativeToolSafety(TOOL_NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === TOOL_NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object',
      properties: {
        thread: { type: 'string', pattern: '^\\d{1,20}\\.\\d{1,10}$', description: expect.any(String) },
        channelId: { type: 'string', pattern: '^[CDG][A-Z0-9]{2,32}$', description: expect.any(String) },
        messageTs: { type: 'string', pattern: '^\\d{1,20}\\.\\d{1,10}$', description: expect.any(String) },
        maxAgeSeconds: { type: 'integer', minimum: 1, description: expect.any(String) },
      },
      required: ['thread'],
      additionalProperties: false,
    });
    const schema = tool!.inputSchema as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual(['thread', 'channelId', 'messageTs', 'maxAgeSeconds']);
  });
});

describe('adapter argument parsing', () => {
  it('accepts thread alone and the full channel/message/age combination', () => {
    expect(parseCommsSlackEvidenceArgs({ thread: THREAD })).toEqual({ thread: THREAD });
    expect(parseCommsSlackEvidenceArgs({ thread: THREAD, channelId: CHANNEL_A })).toEqual({ thread: THREAD, channelId: CHANNEL_A });
    expect(parseCommsSlackEvidenceArgs({
      thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60,
    })).toEqual({ thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60 });
  });

  it('rejects malformed values, messageTs without channelId and every foreign key', () => {
    for (const bad of [
      {}, { thread: null }, { thread: 'not-a-ts' }, { thread: '123' }, { thread: '1.2.3' }, { thread: 42 },
      { thread: THREAD, channelId: 'bad-channel' }, { thread: THREAD, channelId: null },
      { thread: THREAD, messageTs: TARGET_TS },
      { thread: THREAD, channelId: CHANNEL_A, messageTs: 'bad' },
      { thread: THREAD, channelId: CHANNEL_A, messageTs: null },
      { thread: THREAD, maxAgeSeconds: 0 }, { thread: THREAD, maxAgeSeconds: -1 },
      { thread: THREAD, maxAgeSeconds: 1.5 }, { thread: THREAD, maxAgeSeconds: '60' },
      { thread: THREAD, maxAgeSeconds: null }, { thread: THREAD, maxAgeSeconds: 9007199254740992 },
      { thread: THREAD, runsDir: '/tmp' }, { thread: THREAD, stateRoot: '/tmp' },
      { thread: THREAD, root: '/tmp' }, { thread: THREAD, path: '/tmp' }, { thread: THREAD, cwd: '/tmp' },
      { thread: THREAD, send: true }, { thread: THREAD, enqueue: true }, { thread: THREAD, claim: true },
      { thread: THREAD, probe: true }, { thread: THREAD, now: 'x' }, { thread: THREAD, extra: 1 },
    ]) expect(parseCommsSlackEvidenceArgs(bad)).toBeNull();
  });
});

describe('adapter readers', () => {
  it('returns the collector bundle verbatim and forwards the scoped options', async () => {
    const f = fixture(journalRow() + '\n', { [replyKey(requestId)]: sentReceipt });
    const seen: unknown[][] = [];
    const bundle = readSlackEvidenceBundle(THREAD, f);
    const result = await readCommsSlackEvidence(
      { thread: THREAD, channelId: CHANNEL_A, maxAgeSeconds: 60 },
      { ...f, readBundle: (thread, options) => { seen.push([thread, options]); return bundle; } },
    );
    expect(result).toBe(bundle);
    expect(seen).toEqual([[THREAD, {
      runsDir: f.runsDir, stateRoot: f.stateRoot, now: f.now,
      channelId: CHANNEL_A, maxAgeSeconds: 60,
    }]]);
    expect(result).toMatchObject({
      schema: 'phantom.fleet.slack-evidence.v1', thread: THREAD,
      sources: { journal: 'ok', sends: 'ok' },
    });
    expect(result.rows).toEqual([expect.objectContaining({ outcome: 'answered', replyTs: sentReceipt.ts })]);
  });

  it('recomputes rows, counts, freshness and echoes selection for messageTs', async () => {
    const asOf = '2026-01-02T03:00:00.000Z';
    const bundle = {
      schema: 'phantom.fleet.slack-evidence.v1',
      scope: 'scope', thread: THREAD, collectionScope: { thread: THREAD },
      asOf,
      rows: [
        { at: '2026-01-02T02:00:00.000Z', channelId: CHANNEL_A, threadTs: THREAD, messageTs: TARGET_TS, ingress: 'posted', outcome: 'answered', replyTs: '1731000050.000100' },
        { at: '2026-01-02T02:30:00.000Z', channelId: CHANNEL_A, threadTs: THREAD, messageTs: SIBLING_TS, ingress: 'posted', outcome: 'unanswered' },
        { at: '2026-01-02T02:40:00.000Z', channelId: CHANNEL_B, threadTs: THREAD, messageTs: TARGET_TS, ingress: 'posted', outcome: 'uncertain', evidence: 'unverified' },
      ],
      counts: { total: 3, answered: 1, uncertain: 1, busFailed: 0, unanswered: 1 },
      sources: { journal: 'ok', sends: 'ok' },
    } as unknown as CommsSlackEvidenceBundle;
    const result = await readCommsSlackEvidence(
      { thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60 },
      { readBundle: () => bundle },
    );
    expect(result).toMatchObject({ selection: { channelId: CHANNEL_A, messageTs: TARGET_TS } });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ channelId: CHANNEL_A, messageTs: TARGET_TS, outcome: 'answered' });
    expect(result.counts).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });
    // The selected row is one hour older than asOf — stale even though siblings are fresher.
    expect(result).toMatchObject({ freshness: { verdict: 'stale', maxAgeSeconds: 60 } });
  });

  it('degrades a throwing collector to fixed unavailable evidence, never raw detail', async () => {
    const result = await readCommsSlackEvidence(
      { thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS },
      { now: () => new Date('2024-11-07T18:00:00.000Z'), readBundle: () => { throw new Error('private-collector-detail /secret/path'); } },
    );
    expect(result).toMatchObject({
      schema: 'phantom.fleet.slack-evidence.v1', thread: THREAD,
      collectionScope: { thread: THREAD, channelId: CHANNEL_A },
      selection: { channelId: CHANNEL_A, messageTs: TARGET_TS },
      asOf: '2024-11-07T18:00:00.000Z',
      rows: [], counts: { total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 },
      sources: { journal: 'degraded', sends: 'degraded' }, sourceState: 'unavailable',
    });
    expect(JSON.stringify(result)).not.toContain('private-collector-detail');
    expect(JSON.stringify(result)).not.toContain('/secret/path');
  });
});

describe('ashlr_comms_slack_evidence argument gates', () => {
  it('refuses malformed arguments and every foreign key before any store read', async () => {
    for (const args of [
      {}, { thread: 'bad' }, { thread: THREAD, messageTs: TARGET_TS },
      { thread: THREAD, maxAgeSeconds: 0 }, { thread: THREAD, channelId: 'bad' },
      { thread: THREAD, runsDir: '/tmp/x' }, { thread: THREAD, stateRoot: '/tmp' },
      { thread: THREAD, root: '/tmp' }, { thread: THREAD, path: '/tmp' }, { thread: THREAD, cwd: '/tmp' },
      { thread: THREAD, send: true }, { thread: THREAD, enqueue: true }, { thread: THREAD, claim: true },
      { thread: THREAD, extra: 1 },
    ]) {
      const result = await callNativeTool(TOOL_NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(TOOL_NAME, { thread: THREAD });
    expect(result.isError).not.toBe(true);
    expect(payload(result)['schema']).toBe('phantom.fleet.slack-evidence.v1');
  });
});

describe('ashlr_comms_slack_evidence read', () => {
  it('answers a verified-absent store as an honest empty bundle — never unavailable', async () => {
    const page = payload(await callNativeTool(TOOL_NAME, { thread: THREAD }));
    expect(page['schema']).toBe('phantom.fleet.slack-evidence.v1');
    expect(page['thread']).toBe(THREAD);
    expect(page['collectionScope']).toEqual({ thread: THREAD });
    expect(page['sources']).toEqual({ journal: 'missing', sends: 'missing' });
    expect(page['rows']).toEqual([]);
    expect(page['counts']).toEqual({ total: 0, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 });
    expect(page['sourceState']).toBeUndefined();
    expect(page['freshness']).toBeUndefined();
  });

  it('joins the journal and send store into a receipt-backed answered row without leaking private fields', async () => {
    writeHomeFixture(journalRow() + '\n', { [replyKey(requestId)]: sentReceipt });
    const page = payload(await callNativeTool(TOOL_NAME, { thread: THREAD }));
    expect(page['sources']).toEqual({ journal: 'ok', sends: 'ok' });
    const rows = page['rows'] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channelId: CHANNEL_A, threadTs: THREAD, messageTs: TARGET_TS,
      ingress: 'posted', outcome: 'answered', replyTs: sentReceipt.ts,
    });
    expect(page['counts']).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });
    const serialized = JSON.stringify(page);
    for (const forbidden of ['UFAKE', 'private request text', requestId, sentReceipt.digest, sentReceipt.clientId, home]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('scopes channelId and messageTs and reports freshness over persisted ingress times', async () => {
    const sibling = JSON.stringify({
      at: new Date(Date.now() - 30_000).toISOString(), decision: 'ingested', bus: 'posted',
      channelId: CHANNEL_A, threadTs: THREAD, messageTs: SIBLING_TS, requestId: fakeRequestId('sibling'),
    });
    writeHomeFixture(`${journalRow()}\n${sibling}\n`, { [replyKey(requestId)]: sentReceipt });

    const scoped = payload(await callNativeTool(TOOL_NAME, {
      thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60,
    }));
    expect(scoped['selection']).toEqual({ channelId: CHANNEL_A, messageTs: TARGET_TS });
    const rows = scoped['rows'] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ messageTs: TARGET_TS, outcome: 'answered' });
    expect(scoped['counts']).toEqual({ total: 1, answered: 1, uncertain: 0, busFailed: 0, unanswered: 0 });
    // The 2024 ingress is far older than 60s — stale, while the fresh sibling never leaks in.
    expect(scoped['freshness']).toMatchObject({ verdict: 'stale', maxAgeSeconds: 60 });

    const unscoped = payload(await callNativeTool(TOOL_NAME, { thread: THREAD, maxAgeSeconds: 3600 }));
    expect(unscoped['selection']).toBeUndefined();
    expect((unscoped['rows'] as unknown[]).length).toBe(2);
    expect(unscoped['counts']).toMatchObject({ total: 2, answered: 1, unanswered: 1 });
  });
});

describe('handleCommsSlackEvidenceTool', () => {
  it('refuses malformed arguments as an error payload and accepts the well-formed calls', async () => {
    await expect(handleCommsSlackEvidenceTool({})).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackEvidenceTool({ thread: 'bad' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackEvidenceTool({ thread: THREAD, messageTs: TARGET_TS })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackEvidenceTool({ thread: THREAD, runsDir: '/tmp' })).resolves.toEqual({ error: 'invalid' });
    await expect(handleCommsSlackEvidenceTool({ thread: THREAD })).resolves.toMatchObject({
      schema: 'phantom.fleet.slack-evidence.v1', thread: THREAD,
    });
  });
});

describe('fleet shim parity [comms-slack-evidence-mcp]', () => {
  it('validates arguments identically on both surfaces', () => {
    expect(parseFleetSlackEvidenceArgs({ thread: THREAD })).toEqual({ thread: THREAD });
    expect(parseFleetSlackEvidenceArgs({
      thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60,
    })).toEqual({ thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS, maxAgeSeconds: 60 });
    for (const bad of [
      {}, { thread: 'bad' }, { thread: THREAD, messageTs: TARGET_TS },
      { thread: THREAD, maxAgeSeconds: 0 }, { thread: THREAD, channelId: 'bad' },
      { thread: THREAD, runsDir: '/tmp' }, { thread: THREAD, send: true }, { thread: THREAD, extra: 1 },
    ]) {
      expect(parseFleetSlackEvidenceArgs(bad)).toBeNull();
      expect(parseCommsSlackEvidenceArgs(bad)).toBeNull();
    }
  });

  it('serves the identical bundle through the fleet-facing reader', async () => {
    const f = fixture(journalRow() + '\n', { [replyKey(requestId)]: sentReceipt });
    const native = await readCommsSlackEvidence({ thread: THREAD }, f);
    const fleet = await readFleetSlackEvidence({ thread: THREAD }, f);
    expect(fleet).toEqual(native);
    expect(fleet).toEqual(readSlackEvidenceBundle(THREAD, f));
    expect(fleet.rows[0]).toMatchObject({ outcome: 'answered', replyTs: sentReceipt.ts });
  });

  it('keeps the fleet unavailable verdict identical to the native read', async () => {
    const deps = { now: () => new Date('2024-11-07T18:00:00.000Z'), readBundle: () => { throw new Error('boom'); } };
    const native = await readCommsSlackEvidence({ thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS }, deps);
    const fleet = await readFleetSlackEvidence({ thread: THREAD, channelId: CHANNEL_A, messageTs: TARGET_TS }, deps);
    expect(fleet).toEqual(native);
    expect(fleet).toMatchObject({
      sourceState: 'unavailable', rows: [],
      selection: { channelId: CHANNEL_A, messageTs: TARGET_TS },
      sources: { journal: 'degraded', sends: 'degraded' },
    });
  });
});
