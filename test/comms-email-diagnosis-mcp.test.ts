/**
 * ashlr_comms_email_diagnosis: the dedicated fixed-code "why are local
 * email replies not flowing" read over the native MCP surface — the
 * same `diagnoseEmailDrop` collector `phm comms diagnose`'s email-drop
 * leg and `fleet_email_diagnosis` serve, off the one shared
 * implementation in `src/core/comms/email-diagnosis-mcp.ts`.
 * `ashlr_comms_diagnose` rolls the same evidence up inside the
 * comms-wide check list, `ashlr_comms_email_outbox` reports the whole
 * reply-outbox census and `ashlr_comms_inbox`'s email sources itemize
 * only the pending/stuck slices; none answers the dedicated email-leg
 * question in one call, so an MCP-connected agent previously had to
 * shell out to `phm` or reach for the isolated fleet server.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the empty-argument schema that refuses every key, caller root, path,
 * cwd or send option before any filesystem read, the read-class safety
 * that keeps working under KILL, and the shared secret scrub every
 * native result passes — while the read itself is exercised through
 * the shared adapter's injected collector seam and, for the live call,
 * against the worker's relocated home exactly as the server-owned runs
 * dir resolves (`~/.ashlr-runs` — a missing config reports its own
 * fixed state, never an invented healthy diagnosis).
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
import type { EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';
import {
  handleCommsEmailDiagnosisTool, parseCommsEmailDiagnosisArgs, readCommsEmailDiagnosis,
} from '../src/core/comms/email-diagnosis-mcp.js';

const NAME = 'ashlr_comms_email_diagnosis';
const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

afterEach(() => {
  rmSync(join(dirname(fixedOwnerRunsDir()), '.ashlr', 'KILL'), { force: true });
});

const DIAGNOSIS: EmailDiagnosis = {
  config: 'ok',
  polling: 'enabled',
  sendReplies: 'enabled',
  outbox: 'ok',
  counts: { queued: 1, drafted: 0, sent: 2, stuck: 0 },
  replies: 'send-enabled',
  coverage: COVERAGE,
  checks: [
    { id: 'email-config', state: 'ok', reason: 'email-config-present', nextStep: 'phm comms diagnose --json' },
    { id: 'email-polling', state: 'ok', reason: 'email-polling-enabled', nextStep: 'phm comms setup-email' },
    { id: 'email-send', state: 'ok', reason: 'send-replies-enabled', nextStep: 'phm comms setup-email' },
    { id: 'email-outbox', state: 'ok', reason: 'queued-replies-await-send-cycle', nextStep: 'phm comms email-cycle' },
  ],
};

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

describe('ashlr_comms_email_diagnosis registration', () => {
  it('is a read-class native tool with the empty-argument schema', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('ashlr_comms_email_diagnosis argument gates', () => {
  it('refuses every key — caller roots, runs dirs, paths, cwds and send options — before any filesystem read', async () => {
    for (const key of ['root', 'runsDir', 'cwd', 'now', 'path', 'configDir', 'home', 'env', 'send', 'sendReplies', 'confirmedByMason', 'limit', 'extra']) {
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
    expect(report['sourceState']).toBe('ok');
    expect(report['coverage']).toBe(COVERAGE);
  });
});

describe('ashlr_comms_email_diagnosis read', () => {
  it('serves the shared diagnoseEmailDrop diagnosis verbatim with the MCP envelope', async () => {
    const result = await readCommsEmailDiagnosis({ diagnose: () => Promise.resolve(DIAGNOSIS) });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.diagnosis).toEqual(DIAGNOSIS);
  });

  it('reports a throwing collector as fixed unavailable evidence — never an invented healthy diagnosis', async () => {
    const result = await readCommsEmailDiagnosis({
      diagnose: () => Promise.reject(new Error('private-collector-detail')),
    });
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'unavailable', coverage: COVERAGE, diagnosis: null,
    });
    expect(JSON.stringify(result)).not.toContain('private-collector-detail');
  });

  it('runs the real diagnoseEmailDrop collector through the native pipeline', async () => {
    const result = await callNativeTool(NAME, {});
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    const report = payload(result);
    expect(report['schemaVersion']).toBe(1);
    expect(report['snapshotKind']).toBe('local-persisted');
    expect(report['authority']).toBe('none');
    expect(report['sourceState']).toBe('ok');
    expect(report['coverage']).toBe(COVERAGE);
    // Unknown stays unknown: the relocated worker home has no saved
    // email-drop config, so the collector reports its own fixed missing
    // state — never an invented healthy pipeline.
    const diagnosis = report['diagnosis'] as EmailDiagnosis;
    expect(diagnosis.config).toBe('missing');
    expect(diagnosis.polling).toBe('unknown');
    expect(diagnosis.sendReplies).toBe('unknown');
    expect(diagnosis.counts).toBeNull();
    expect(diagnosis.checks.every(check => typeof check.id === 'string' && typeof check.state === 'string')).toBe(true);
  });
});

describe('ashlr_comms_email_diagnosis shared adapter', () => {
  it('parses the empty argument set and refuses everything else', () => {
    expect(parseCommsEmailDiagnosisArgs({})).toEqual({});
    for (const bad of [
      { root: '/tmp/fake' }, { runsDir: '/tmp/x' }, { cwd: '.' }, { path: '/etc' },
      { send: true }, { sendReplies: true }, { confirmedByMason: true }, { limit: 5 }, { extra: 1 },
    ]) expect(parseCommsEmailDiagnosisArgs(bad)).toBeNull();
  });

  it('returns an error payload for malformed arguments and the report verbatim otherwise', async () => {
    expect(await handleCommsEmailDiagnosisTool({ runsDir: '/tmp/evil' })).toEqual({ error: 'invalid' });
    expect(await handleCommsEmailDiagnosisTool({ send: true })).toEqual({ error: 'invalid' });
    const report = await handleCommsEmailDiagnosisTool({});
    expect(report).toMatchObject({ schemaVersion: 1, sourceState: 'ok', coverage: COVERAGE });
    expect((report as Record<string, unknown>)['diagnosis']).toBeDefined();
  });
});
