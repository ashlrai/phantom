/**
 * ashlr_comms_diagnose: the comms-wide read-only diagnostic over the
 * native MCP surface — the same `diagnoseComms` projection `phm comms
 * diagnose --json` and `fleet_comms_diagnose` serve, off the one shared
 * implementation in `src/core/comms/diagnose-mcp.ts`. `ashlr_comms`
 * answers only the channel status slice, `ashlr_comms_agent_status`
 * the Comms role, `ashlr_comms_inbox` the ranked pending items and
 * `ashlr_comms_thread`/`ashlr_comms_owner_history` the owner thread;
 * none answers "is comms healthy overall — transport, credential,
 * poller, requests, local bus, local receiver, email drop, owner
 * thread — with each leg's fixed-code verdict" in one call, so an
 * MCP-connected agent previously had to shell out to `phm comms
 * diagnose` for the one comms question no native read covered.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the empty-argument schema that refuses every key, caller root, path,
 * cwd or environment override before any store read, the read-class
 * safety that keeps working under KILL, and the shared secret scrub
 * every native result passes — while the read itself is exercised
 * through the shared adapter's injected diagnose seam and, for the
 * live call, against the worker's relocated home exactly as the
 * server-owned roots resolve.
 *
 * Hermetic: the global setup relocates HOME/ASHLR_HOME into a
 * throwaway worker home; the diagnose deps seam is injected for the
 * crafted projections. No real ~/.ashlr is touched.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import { fixedOwnerRunsDir } from '../src/core/comms/owner-channel.js';
import type { CommsDiagnoseResult } from '../src/core/comms/diagnose.js';
import {
  handleCommsDiagnoseTool, parseCommsDiagnoseArgs, readCommsDiagnose,
} from '../src/core/comms/diagnose-mcp.js';

const NAME = 'ashlr_comms_diagnose';
const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

afterEach(() => {
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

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
    { id: 'local-bus', state: 'ok', reason: 'bus-source-available', nextStep: 'phm comms bus status' },
    { id: 'local-receiver', state: 'ok', reason: 'receiver-inbox-source-healthy', nextStep: 'phm comms inbox read --json' },
    { id: 'owner-thread', state: 'ok', reason: 'owner-thread-clear', nextStep: 'phm comms diagnose --json' },
    { id: 'comms-agent', state: 'ok', reason: 'comms-agent-clear', nextStep: 'phm comms diagnose --json' },
    { id: 'delivery', state: 'unsupported', reason: 'local-evidence-cannot-verify-end-to-end-delivery', nextStep: 'phm comms diagnose --json' },
  ],
};

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_diagnose registration', () => {
  it('is a read-class native tool with the empty-argument schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('ashlr_comms_diagnose argument gates', () => {
  it('refuses every key — caller roots, runs dirs, paths, cwds and unknown arguments — before any store read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'home', 'env', 'extra', 'json', 'limit']) {
      const result = await callNativeTool(NAME, { [key]: '/tmp/evil' });
      expect(result.isError, key).toBe(true);
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(dirname(fixedOwnerRunsDir()), '.ashlr'), { recursive: true });
    writeFileSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const report = payload(result);
    expect(report['schemaVersion']).toBe(1);
    expect(report['readOnly']).toBe(true);
    expect(Array.isArray(report['checks'])).toBe(true);
  });
});

describe('ashlr_comms_diagnose read', () => {
  it('serves the shared diagnoseComms projection with the MCP envelope', async () => {
    const result = await readCommsDiagnose({ diagnose: () => Promise.resolve(DIAGNOSIS) });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      readOnly: true, transport: 'imessage', enabled: true, configured: true,
      requests: { pending: 0, outstanding: 0, sendFailing: 0, availability: 'not-established' },
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    if (!('checks' in result)) throw new Error('expected a diagnose report, got unavailable');
    expect(result.checks).toEqual(DIAGNOSIS.checks);
    expect(result.email.coverage).toBe(COVERAGE);
    expect(result.ownerThread?.awaitingReply).toBe(0);
  });

  it('reports a throwing read as unavailable — never an invented healthy diagnosis', async () => {
    const result = await readCommsDiagnose({
      diagnose: () => Promise.reject(new Error('config store unreadable')),
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      status: 'unavailable', reason: 'comms-diagnose-unreadable',
    });
    expect('checks' in result).toBe(false);
    expect('transport' in result).toBe(false);
  });

  it('runs the real diagnoseComms projection through the native pipeline', async () => {
    const result = await callNativeTool(NAME, {});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const report = payload(result);
    expect(report['schemaVersion']).toBe(1);
    expect(report['snapshotKind']).toBe('local-persisted');
    expect(report['authority']).toBe('none');
    expect(report['readOnly']).toBe(true);
    expect(typeof report['generatedAt']).toBe('string');
    const checks = report['checks'] as Array<{ id: string; state: string }>;
    expect(checks.some(check => check.id === 'delivery' && check.state === 'unsupported')).toBe(true);
    // Unknown stays unknown: an unreadable request store reports null
    // counts under the honest availability marker, never invented zeros.
    const requests = report['requests'] as { availability: string; pending: number | null };
    expect(requests.availability).toBe('not-established');
  });
});

describe('ashlr_comms_diagnose shared adapter', () => {
  it('parses the empty argument set and refuses everything else', () => {
    expect(parseCommsDiagnoseArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { cwd: '.' }, { path: '/etc' },
      { limit: 5 }, { channel: 'telegram' }, { extra: 1 }, { json: true },
    ]) expect(parseCommsDiagnoseArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the report verbatim otherwise', async () => {
    expect(await handleCommsDiagnoseTool({ root: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsDiagnoseTool({ limit: 1 })).toEqual({ error: 'invalid' });
    const report = await handleCommsDiagnoseTool({});
    expect(report).toMatchObject({ schemaVersion: 1, readOnly: true });
    expect((report as Record<string, unknown>)['checks']).toBeDefined();
  });
});
