/**
 * fleet_comms_diagnose: the comms-wide read-only diagnostic over the
 * isolated fleet MCP server — the same diagnoseComms projection `phm
 * comms diagnose --json` prints: transport/enabled/configured and
 * credential presence, per-leg Telegram poller or iMessage runtime
 * verdicts, request-ledger pending/outstanding counts with
 * windowed/skipped coverage, the local bus and local receiver source
 * states, the email-drop evidence and the owner-thread leg counts, plus
 * the always-unsupported end-to-end delivery check. fleet_comms_health
 * answers only the Telegram poller leg, fleet_comms_status the
 * owner-thread rollup, fleet_channels_overview the channel matrix,
 * fleet_comms_agent_status the Comms role and fleet_email_diagnosis the
 * email-drop slice; none answers "is comms healthy overall" in one call.
 *
 * Hermetic: injected readers and crafted stores under temp dirs — never
 * the real home, runs dir, comms config or channel credentials.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFleetServer, type FleetReaders } from '../src/mcp/fleet-server.js';
import { FLEET_MCP_TOOL_NAMES } from './support/fleet-mcp-tools.js';
import { parseFleetCommsDiagnoseArgs, readFleetCommsDiagnose } from '../src/mcp/fleet-comms-diagnose.js';
import { diagnoseComms, type CommsDiagnoseResult, type IMessageDoctorRead } from '../src/core/comms/diagnose.js';
import type { EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';
import type { OwnerCommsStatus } from '../src/core/comms/owner-thread.js';
import { OWNER_THREAD_CLAIM_KEY, OWNER_THREAD_ID } from '../src/core/comms/leader-mailbox.js';
import type { AshlrConfig } from '../src/core/types.js';

const connections: Client[] = [];
const roots: string[] = [];
const TOOL = 'fleet_comms_diagnose';
const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-comms-diagnose-'));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map(client => client.close()));
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function connect(extra: Partial<FleetReaders> = {}) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createFleetServer({ status: async () => ({}), loop: async () => ({}), ...extra });
  const client = new Client({ name: 'comms-diagnose-test', version: '1.0.0' });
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

const DIAGNOSIS: CommsDiagnoseResult = {
  schemaVersion: 1,
  readOnly: true,
  transport: 'imessage',
  enabled: true,
  configured: true,
  credential: null,
  requests: { pending: 0, outstanding: 0, sendFailing: 0, availability: 'not-established' },
  ownerThread: { availability: 'ok', awaitingReply: 0, archivesCoverage: null, undeliveredReplies: 0, receiptsCoverage: null, pendingMirrors: 0, pendingPlanReplies: 0, replyGapLate: 0, halted: false },
  email: {
    config: 'ok', polling: 'enabled', sendReplies: 'enabled', outbox: 'ok',
    counts: { queued: 1, drafted: 0, sent: 2, stuck: 0 }, replies: 'send-enabled', coverage: COVERAGE,
  },
  commsAgent: {
    inbox: 0, drafts: 0,
    lastRun: { source: 'missing', at: null },
    standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
    halted: false,
  },
  checks: [
    { id: 'transport', state: 'ok', reason: 'transport-configured-not-delivery-proof', nextStep: 'phm comms diagnose --json' },
    { id: 'requests', state: 'ok', reason: 'no-requests-observed-reader-may-degrade', nextStep: 'phm comms diagnose --json' },
    { id: 'delivery', state: 'unsupported', reason: 'local-evidence-cannot-verify-end-to-end-delivery', nextStep: 'phm comms diagnose --json' },
  ],
};

/** A fully-ready `buildDoctorReport` shape: every readiness gate passes and
 * the info-only responsible_binary row carries prose that must never cross
 * into the rollup. */
const DOCTOR_READY: IMessageDoctorRead = {
  schemaVersion: 1, readOnly: true, ok: true,
  checks: [
    { id: 'config_handle', state: 'set', detail: '1 allowlisted handle(s), comms enabled', fixHint: 'fix-hint-config' },
    { id: 'chat_db_readable', state: 'ok', detail: 'chat.db opens read-only', fixHint: 'fix-hint-db' },
    { id: 'responsible_binary', state: 'info', detail: 'execPath=/secret/path parentApp=Terminal', fixHint: 'fix-hint-app' },
    { id: 'sqlite3_present', state: 'ok', detail: 'sqlite3 3.40.1', fixHint: 'fix-hint-sqlite' },
    { id: 'automation_messages', state: 'ok', detail: 'last send succeeded', fixHint: 'fix-hint-automation' },
  ],
};

describe('fleet_comms_diagnose argument parsing', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseFleetCommsDiagnoseArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' }, { home: '/tmp' },
      { runsDir: '/tmp/x' }, { dir: '/tmp/x' }, { configDir: '/tmp/x' }, { limit: 1 },
      { json: true }, { channel: 'telegram' }, { apply: true },
    ]) expect(parseFleetCommsDiagnoseArgs(bad)).toBeNull();
  });
});

describe('fleet_comms_diagnose reader', () => {
  it('spreads the shared projection beside the envelope metadata', async () => {
    const result = await readFleetCommsDiagnose({ diagnose: () => Promise.resolve(DIAGNOSIS) });
    expect(result).toMatchObject({
      snapshotKind: 'local-persisted', authority: 'none',
      ...DIAGNOSIS,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('runs the real projection: injected legs join with honest missing-store verdicts', async () => {
    const runsDir = tempRoot();
    const cfg = {
      comms: { enabled: true, channel: 'imessage', imessageHandle: '+15550001111' },
    } as AshlrConfig;
    const email: Omit<EmailDiagnosis, 'checks'> = {
      config: 'ok', polling: 'enabled', sendReplies: 'disabled', outbox: 'ok',
      counts: { queued: 2, drafted: 0, sent: 0, stuck: 0 }, replies: 'draft-only', coverage: COVERAGE,
    };
    const ownerStatus: OwnerCommsStatus = {
      schema: 'comms.owner-thread.status.v1',
      claimKey: OWNER_THREAD_CLAIM_KEY,
      threadId: OWNER_THREAD_ID,
      kill: false, paused: false,
      messages: 4, awaitingReply: 1, undeliveredReplies: 0, pendingMirrors: 2, pendingPlanReplies: 0,
      adapters: [], replyGap: [], receiptsCoverage: null, archivesCoverage: null,
    };
    const result = await readFleetCommsDiagnose({
      diagnose: () => diagnoseComms({
        runsDir,
        cfg: () => cfg,
        diagnoseEmail: async () => ({ ...email, checks: [
          { id: 'email-send', state: 'unsupported', reason: 'send-replies-disabled-draft-only', nextStep: 'phm comms setup-email' },
        ] }),
        ownerStatus: () => ownerStatus,
        imessageDoctor: async () => DOCTOR_READY,
      }),
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      readOnly: true, transport: 'imessage', enabled: true, configured: true,
      email, ownerThread: { availability: 'ok', awaitingReply: 1, pendingMirrors: 2, pendingPlanReplies: 0, replyGapLate: 0, halted: false },
    });
    if (!('checks' in result)) throw new Error('diagnose read reported unavailable');
    const byId = new Map(result.checks.map(check => [check.id, check]));
    expect(byId.get('transport')).toMatchObject({ state: 'ok' });
    expect(byId.get('requests')).toMatchObject({ state: 'ok' });
    // The temp-home stores are genuinely absent: missing reports
    // unavailable — never an invented healthy bus or receiver.
    expect(byId.get('local-bus')).toMatchObject({ state: 'unavailable', reason: 'bus-source-missing' });
    expect(byId.get('local-receiver')).toMatchObject({ state: 'unavailable' });
    expect(byId.get('email-send')).toMatchObject({ state: 'unsupported', reason: 'send-replies-disabled-draft-only' });
    expect(byId.get('owner-thread')).toMatchObject({ state: 'blocked', reason: 'owner-messages-awaiting-reply' });
    // The injected replyGap is a verified-empty read: the leg reports ok,
    // never an unproven all-clear.
    expect(byId.get('teammate-reply-gap')).toMatchObject({ state: 'ok', reason: 'no-teammate-texts-observed' });
    // The Comms-role leg reads the real commsStatus over the temp runs
    // dir: every store is verified-absent, so the leg reports a clear
    // role with real zeros — never an unreadable-store unavailable.
    expect(byId.get('comms-agent')).toMatchObject({ state: 'ok', reason: 'comms-agent-clear' });
    expect(result.commsAgent).toEqual({
      inbox: 0, drafts: 0,
      lastRun: { source: 'missing', at: null },
      standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
      halted: false,
    });
    expect(byId.get('delivery')).toMatchObject({ state: 'unsupported' });
    // Check order is the CLI's: email legs before owner-thread, the
    // reply-gap and Comms-role legs beside it, delivery last.
    const ids = result.checks.map(check => check.id);
    expect(ids.at(-1)).toBe('delivery');
    expect(ids.indexOf('owner-thread')).toBeGreaterThan(ids.indexOf('email-send'));
    expect(ids.indexOf('teammate-reply-gap')).toBeGreaterThan(ids.indexOf('owner-thread'));
    expect(ids.indexOf('comms-agent')).toBeGreaterThan(ids.indexOf('teammate-reply-gap'));
    // The handle and temp paths never leave the projection.
    const text = JSON.stringify(result);
    expect(text).not.toContain('+15550001111');
    expect(text).not.toContain(runsDir);
  });

  it('keeps an unreadable owner thread unknown — null counts, never zeros', async () => {
    const result = await readFleetCommsDiagnose({
      diagnose: () => diagnoseComms({
        runsDir: tempRoot(),
        cfg: () => ({ comms: { enabled: false } } as AshlrConfig),
        diagnoseEmail: async () => ({
          config: 'missing', polling: 'unknown', sendReplies: 'unknown', outbox: 'not-established',
          counts: null, replies: 'not-configured', coverage: COVERAGE, checks: [],
        }),
        ownerStatus: () => ({
          schema: 'comms.owner-thread.status.v1', claimKey: OWNER_THREAD_CLAIM_KEY, threadId: OWNER_THREAD_ID,
          kill: false, paused: false, messages: null, awaitingReply: null, undeliveredReplies: null,
          pendingMirrors: null, pendingPlanReplies: null, adapters: [], replyGap: [], receiptsCoverage: null, archivesCoverage: null,
        }),
      }),
    });
    if (!('checks' in result)) throw new Error('diagnose read reported unavailable');
    const byId = new Map(result.checks.map(check => [check.id, check]));
    expect(byId.get('owner-thread')).toMatchObject({ state: 'unavailable', reason: 'owner-thread-unreadable' });
    expect(result.ownerThread).toEqual({
      availability: 'unavailable', awaitingReply: null, archivesCoverage: null, undeliveredReplies: null, receiptsCoverage: null, pendingMirrors: null, pendingPlanReplies: null, replyGapLate: 0, halted: false,
    });
  });

  it('flags a proven-late teammate reply gap and keeps an unproven one unknown', async () => {
    const base: OwnerCommsStatus = {
      schema: 'comms.owner-thread.status.v1',
      claimKey: OWNER_THREAD_CLAIM_KEY,
      threadId: OWNER_THREAD_ID,
      kill: false, paused: false,
      messages: 2, awaitingReply: 0, undeliveredReplies: 0, pendingMirrors: 0, pendingPlanReplies: 0,
      adapters: [], replyGap: [], receiptsCoverage: null, archivesCoverage: null,
    };
    const email: Omit<EmailDiagnosis, 'checks'> = {
      config: 'ok', polling: 'enabled', sendReplies: 'enabled', outbox: 'ok',
      counts: { queued: 0, drafted: 0, sent: 0, stuck: 0 }, replies: 'send-enabled', coverage: COVERAGE,
    };
    const diagnose = (replyGap: OwnerCommsStatus['replyGap']) => diagnoseComms({
      runsDir: tempRoot(),
      cfg: () => ({ comms: { enabled: true, channel: 'imessage', imessageHandle: '+15550001111' } } as AshlrConfig),
      diagnoseEmail: async () => ({ ...email, checks: [] }),
      ownerStatus: () => ({ ...base, replyGap }),
      imessageDoctor: async () => DOCTOR_READY,
    });
    const checkOf = (result: Awaited<ReturnType<typeof diagnose>>, id: string) =>
      result.checks.find(check => check.id === id);

    // A proven-late row blocks the leg and counts in the evidence; the
    // teammate label never leaves the projection — counts and fixed
    // codes only.
    const late = await diagnose([
      { teammate: 'Dot', lastInboundAt: 1, lastOutboundAt: null, unansweredCount: 2, oldestUnansweredMs: 600_000, state: 'late' },
      { teammate: 'Ashlr.', lastInboundAt: 1, lastOutboundAt: 2, unansweredCount: 0, oldestUnansweredMs: 0, state: 'ok' },
    ]);
    expect(checkOf(late, 'teammate-reply-gap')).toMatchObject({
      state: 'blocked', reason: 'teammate-replies-late', nextStep: 'phm fleet teammate-texts',
    });
    expect(late.ownerThread?.replyGapLate).toBe(1);
    expect(JSON.stringify(late)).not.toContain('Dot');

    // The synthetic 'unknown' row means the bounded teammate-store read
    // could not prove coverage: unavailable with a null count, never a
    // fabricated zero or all-clear.
    const unproven = await diagnose([
      { teammate: 'Teammates', lastInboundAt: null, lastOutboundAt: null, unansweredCount: 0, oldestUnansweredMs: 0, state: 'unknown' },
    ]);
    expect(checkOf(unproven, 'teammate-reply-gap')).toMatchObject({
      state: 'unavailable', reason: 'teammate-reply-gap-unproven',
    });
    expect(unproven.ownerThread?.replyGapLate).toBeNull();

    // Proven rows with nothing waiting report ok — distinguished from a
    // verified-empty read only by the reason.
    const current = await diagnose([
      { teammate: 'Dot', lastInboundAt: 1, lastOutboundAt: 2, unansweredCount: 0, oldestUnansweredMs: 0, state: 'ok' },
    ]);
    expect(checkOf(current, 'teammate-reply-gap')).toMatchObject({ state: 'ok', reason: 'teammate-replies-current' });
    expect(current.ownerThread?.replyGapLate).toBe(0);
    const empty = await diagnose([]);
    expect(checkOf(empty, 'teammate-reply-gap')).toMatchObject({ state: 'ok', reason: 'no-teammate-texts-observed' });

    // A thrown status read leaves the leg unreadable beside the
    // owner-thread leg's own unavailable verdict.
    const unreadable = await diagnoseComms({
      runsDir: tempRoot(),
      cfg: () => ({ comms: { enabled: false } } as AshlrConfig),
      diagnoseEmail: async () => ({ ...email, checks: [] }),
      ownerStatus: () => { throw new Error('owner status store corrupt'); },
    });
    expect(checkOf(unreadable, 'owner-thread')).toMatchObject({ state: 'unavailable', reason: 'owner-thread-unreadable' });
    expect(checkOf(unreadable, 'teammate-reply-gap')).toMatchObject({ state: 'unavailable', reason: 'owner-comms-status-unreadable' });
    expect(unreadable.ownerThread).toBeNull();
  });

  it('joins the iMessage doctor readiness leg as fixed-code checks', async () => {
    const cfg = { comms: { enabled: true, channel: 'imessage', imessageHandle: '+15550001111' } } as AshlrConfig;
    const checkOf = (result: CommsDiagnoseResult, id: string) => result.checks.find(check => check.id === id);

    // A fully-ready doctor read projects one ok check per readiness gate —
    // the info-only responsible_binary row and every detail/fixHint prose
    // field stay behind.
    const ready = await diagnoseComms({
      runsDir: tempRoot(), cfg: () => cfg, imessageDoctor: async () => DOCTOR_READY,
    });
    for (const [id, reason] of [
      ['imessage-config', 'imessage-handle-configured'],
      ['imessage-chat-db', 'imessage-chat-db-readable'],
      ['imessage-sqlite3', 'imessage-sqlite3-present'],
      ['imessage-automation', 'imessage-automation-authorized'],
    ] as const) {
      expect(checkOf(ready, id), id).toMatchObject({ state: 'ok', reason, nextStep: 'phm imessage doctor --json' });
    }
    expect(ready.checks.some(check => check.id === 'imessage-responsible-app')).toBe(false);
    const readyText = JSON.stringify(ready);
    for (const marker of ['fix-hint-', '/secret/path', 'execPath', 'allowlisted handle(s)']) {
      expect(readyText).not.toContain(marker);
    }

    // Each doctor verdict maps to its fixed code: a denied permission
    // blocks, an unproven one reports unavailable — never an all-clear —
    // and a state outside the doctor's vocabulary degrades the same way.
    const degraded = await diagnoseComms({
      runsDir: tempRoot(), cfg: () => cfg,
      imessageDoctor: async () => ({
        schemaVersion: 1, readOnly: true, ok: false,
        checks: [
          { id: 'config_handle', state: 'not_set', detail: 'd', fixHint: 'f' },
          { id: 'chat_db_readable', state: 'blocked_full_disk_access', detail: 'd', fixHint: 'f' },
          { id: 'sqlite3_present', state: 'missing', detail: 'd', fixHint: 'f' },
          { id: 'automation_messages', state: 'unknown', detail: 'd', fixHint: 'f' },
        ],
      }),
    });
    expect(checkOf(degraded, 'imessage-config')).toMatchObject({ state: 'blocked', reason: 'imessage-handle-not-set' });
    expect(checkOf(degraded, 'imessage-chat-db')).toMatchObject({ state: 'blocked', reason: 'imessage-full-disk-access-required' });
    expect(checkOf(degraded, 'imessage-sqlite3')).toMatchObject({ state: 'blocked', reason: 'imessage-sqlite3-missing' });
    expect(checkOf(degraded, 'imessage-automation')).toMatchObject({ state: 'unavailable', reason: 'imessage-automation-unproven' });
    const drifted = await diagnoseComms({
      runsDir: tempRoot(), cfg: () => cfg,
      imessageDoctor: async () => ({
        schemaVersion: 1, readOnly: true, ok: true,
        checks: [{ id: 'chat_db_readable', state: 'sideways', detail: 'd', fixHint: 'f' }],
      }),
    });
    expect(checkOf(drifted, 'imessage-chat-db')).toMatchObject({ state: 'unavailable', reason: 'imessage-chat-db-unknown' });

    // A throwing or malformed read degrades the whole leg to one
    // unavailable check — never an invented healthy report.
    for (const imessageDoctor of [
      async () => { throw new Error('doctor exploded /secret/path'); },
      async () => ({ schemaVersion: 1, readOnly: true, ok: true, checks: 'corrupt' }) as unknown as IMessageDoctorRead,
    ]) {
      const result = await diagnoseComms({ runsDir: tempRoot(), cfg: () => cfg, imessageDoctor });
      expect(checkOf(result, 'imessage-doctor')).toMatchObject({
        state: 'unavailable', reason: 'imessage-doctor-unreadable', nextStep: 'phm imessage doctor --json',
      });
      expect(JSON.stringify(result)).not.toContain('/secret/path');
      expect(JSON.stringify(result)).not.toContain('doctor exploded');
    }

    // The gate is the configured handle: an iMessage channel with no
    // handle never spends the doctor read's probes, and a disabled comms
    // section still gets readiness evidence while the handle is set.
    let called = 0;
    const unconfigured = await diagnoseComms({
      runsDir: tempRoot(),
      cfg: () => ({ comms: { enabled: true, channel: 'imessage' } } as AshlrConfig),
      imessageDoctor: async () => { called += 1; return DOCTOR_READY; },
    });
    expect(called).toBe(0);
    expect(unconfigured.checks.some(check => check.id.startsWith('imessage-') && check.id !== 'imessage-runtime')).toBe(false);
    const disabled = await diagnoseComms({
      runsDir: tempRoot(),
      cfg: () => ({ comms: { enabled: false, channel: 'imessage', imessageHandle: '+15550001111' } } as AshlrConfig),
      imessageDoctor: async () => { called += 1; return DOCTOR_READY; },
    });
    expect(called).toBe(1);
    expect(checkOf(disabled, 'imessage-chat-db')).toMatchObject({ state: 'ok' });
  });

  it('fails closed on reader failures without returning raw exceptions', async () => {
    const report = await readFleetCommsDiagnose({
      diagnose: () => Promise.reject(new Error('fake private exception /secret/path')),
    });
    expect(report).toMatchObject({ status: 'unavailable', reason: 'comms-diagnose-unreadable' });
    expect(JSON.stringify(report)).not.toContain('fake private exception');
    expect(JSON.stringify(report)).not.toContain('/secret/path');
  });
});

describe('fleet_comms_diagnose over MCP', () => {
  it('is advertised in tools/list order and serves the injected read', async () => {
    expect(FLEET_MCP_TOOL_NAMES).toContain(TOOL);
    const client = await connect({ commsDiagnose: () => readFleetCommsDiagnose({ diagnose: () => Promise.resolve(DIAGNOSIS) }) });
    const tools = (await client.listTools()).tools;
    const tool = tools.find(entry => entry.name === TOOL);
    expect(tool?.inputSchema).toMatchObject({ properties: {}, additionalProperties: false });
    const { parsed } = await call(client, {});
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.snapshotKind).toBe('local-persisted');
    expect(parsed.authority).toBe('none');
    expect(parsed.readOnly).toBe(true);
    expect(parsed).toMatchObject(DIAGNOSIS);
    expect(typeof parsed.generatedAt).toBe('string');
    await expect(call(client, { runsDir: '/tmp/x' })).rejects.toThrow();
  });

  it('surfaces a throwing read as a tool error, never raw exception text', async () => {
    const client = await connect({ commsDiagnose: async () => { throw new Error('secret-shaped detail /tmp/x'); } });
    const result = await client.callTool({ name: TOOL, arguments: {} });
    const content = result.content as Array<{ type: string; text: string }>;
    expect(result.isError).toBe(true);
    expect(content[0]!.text).toBe('Fleet observation unavailable; inspect local configuration and fleet stores.');
  });

  it('documents the tool in the MCP catalogs', () => {
    const fleetMd = readFileSync(new URL('../docs/FLEET-MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(fleetMd).toMatch(/^\| `fleet_comms_diagnose` \|/m);
    const md = readFileSync(new URL('../docs/MCP-TOOLS.md', import.meta.url), 'utf8');
    expect(md).toMatch(/^\| phantom-fleet \| `fleet_comms_diagnose` \|/m);
  });
});
