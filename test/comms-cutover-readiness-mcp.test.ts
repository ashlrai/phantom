/**
 * ashlr_comms_readiness: the comms cutover-readiness report over the
 * native MCP surface — the same `buildCommsCutoverReadiness` projection
 * `ashlr fleet comms-readiness`/`phm fleet comms-readiness` and the
 * isolated fleet server's `fleet_comms_readiness` serve through the one
 * shared adapter in `src/core/comms/cutover-readiness-mcp.ts`. Every
 * other native comms read answers its own slice — `ashlr_comms_diagnose`
 * rolls the legs up to fixed-code checks but answers "is comms healthy",
 * not "which parts of the email/iMessage cutover are ready" — so this is
 * the per-capability `ready`/`blocked`/`unsupported`/`unverified` read an
 * agent runs before treating Commsbot as retirable, with no arguments
 * accepted and the projection's own honesty passed through untouched.
 *
 * Two layers are covered: `callNativeTool` proves the gated pipeline —
 * the zero-argument schema that refuses every key before any store read,
 * the read-class KILL exemption and the shared secret scrub every native
 * result passes — while the read itself runs against the hermetic
 * ASHLR_HOME/HOME/ASHLR_RUNS_DIR exactly as `phm` resolves it: the runs
 * dir, email-drop config, iMessage path evidence and the saved Gmail
 * stores all stay server-owned under the stubbed roots. The deps seam is
 * exercised directly for the observed-count bound and reader-failure
 * degradation the live readers cannot be made to produce on demand.
 *
 * Hermetic: ASHLR_HOME/HOME/PHM_AGENT_ID/ASHLR_RUNS_DIR are stubbed per
 * test into a mkdtemp root; no real ~/.ashlr, ~/.ashlr-runs or
 * ~/Library/Messages is touched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callNativeTool, listNativeTools, nativeToolSafety } from '../src/core/mcp-native.js';
import {
  parseCommsReadinessArgs, readCommsReadiness, handleCommsReadinessTool,
} from '../src/core/comms/cutover-readiness-mcp.js';
import type { EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';

const NAME = 'ashlr_comms_readiness';
const CAPABILITIES = [
  'emailPolling', 'emailOutbox', 'ownerImessageIntake', 'ownerImessageDelivery',
  'teammateImessageIntake', 'teammateImessageDelivery', 'gmailInboxTriage', 'linkedin',
] as const;

let home: string;
let runsDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'comms-readiness-mcp-'));
  // Mirror the bus-status fixture: ASHLR_HOME relocates the data root,
  // HOME the policy authority (KILL sentinel) and the iMessage path
  // evidence roots, and ASHLR_RUNS_DIR the local-evidence runs root the
  // CLI resolves first — every store root stays server-owned.
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('PHM_AGENT_ID', '');
  runsDir = join(home, 'runs');
  vi.stubEnv('ASHLR_RUNS_DIR', runsDir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const payload = (result: Awaited<ReturnType<typeof callNativeTool>>) =>
  JSON.parse(result.content[0]!.text) as Record<string, unknown>;

const email = (counts: EmailDiagnosis['counts'] = { queued: 2, drafted: 1, sent: 0, stuck: 0 }): EmailDiagnosis => ({
  config: 'ok', polling: 'enabled', sendReplies: 'disabled', outbox: 'ok', replies: 'draft-only',
  counts,
  coverage: 'local-evidence-only-not-gmail-triage-or-proof-of-delivery', checks: [],
});

const throwingImessage = () => { throw new Error('fake private exception'); };
const noGmail = () => null;

describe('ashlr_comms_readiness registration', () => {
  it('is a read-class native tool that takes no arguments', () => {
    expect(nativeToolSafety(NAME)).toBe('read');
    const tool = listNativeTools().find(candidate => candidate.name === NAME);
    expect(tool).toBeDefined();
    expect(tool!.inputSchema).toEqual({
      type: 'object', properties: {}, additionalProperties: false,
    });
  });
});

describe('adapter argument parsing [comms-cutover-readiness-mcp]', () => {
  it('accepts only an empty argument object — every store root stays server-owned', () => {
    expect(parseCommsReadinessArgs({})).toEqual({});
  });

  it('rejects every key before any read runs', () => {
    for (const bad of [
      { runsDir: '/tmp/fake' }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { home: '/tmp' }, { limit: 1 }, { extra: 1 }, { json: true },
    ]) expect(parseCommsReadinessArgs(bad)).toBeNull();
  });

  it('refuses malformed calls at the handler with the invalid verdict', async () => {
    await expect(handleCommsReadinessTool({ runsDir: '/tmp/fake' })).resolves.toEqual({ error: 'invalid' });
  });
});

describe('adapter reader', () => {
  it('runs the shared projection and returns the report verbatim — fixed states, never an envelope', async () => {
    const seen: string[] = [];
    const result = await readCommsReadiness({
      runsDir,
      diagnoseEmail: async dir => { seen.push(dir); return email(); },
      checkIMessage: throwingImessage,
      readGmailTriage: noGmail,
      readGmailPlans: noGmail,
      now: () => Date.parse('2026-01-01T00:00:00.000Z'),
    });
    expect(seen).toEqual([runsDir]);
    expect(result).toMatchObject({
      schema: 'fleet.comms-cutover-readiness.v1',
      coverage: 'local-evidence-only-not-delivery-proof',
      capabilities: {
        emailPolling: { state: 'ready', reason: 'email-polling-enabled' },
        emailOutbox: { state: 'ready', reason: 'email-outbox-readable-draft-only', counts: { queued: 2, drafted: 1, sent: 0, stuck: 0 } },
        ownerImessageIntake: { state: 'unverified', reason: 'imessage-reader-unavailable' },
        ownerImessageDelivery: { state: 'unverified', reason: 'imessage-reader-unavailable' },
        gmailInboxTriage: { state: 'unverified' },
        linkedin: { state: 'unverified', reason: 'no-local-evidence-for-linkedin' },
      },
      overall: { state: 'incomplete', commsbotRetirement: 'not-evidenced' },
    });
    // Local evidence can never retire Commsbot and draft-only posture is
    // never a blocker — the blockers list names only non-ready legs.
    expect(result.overall.blockers).not.toContain('emailOutbox');
    expect(result.overall.blockers).toContain('ownerImessageIntake');
    expect(result.overall.blockers).toContain('linkedin');
    // No MCP envelope is invented — the versioned report is the contract.
    expect('schemaVersion' in result).toBe(false);
    expect('generatedAt' in result).toBe(false);
  });

  it('bounds emailOutbox.counts to the four safe integers — extras dropped, malformed counts dropped whole', async () => {
    const widened = await readCommsReadiness({
      runsDir,
      diagnoseEmail: async () => email({ queued: 1, drafted: 0, sent: 0, stuck: 0, internal: 9 } as EmailDiagnosis['counts']),
      checkIMessage: throwingImessage,
      readGmailTriage: noGmail,
      readGmailPlans: noGmail,
    });
    expect(widened.capabilities.emailOutbox.counts).toEqual({ queued: 1, drafted: 0, sent: 0, stuck: 0 });

    for (const bad of [
      { queued: -1, drafted: 0, sent: 0, stuck: 0 },
      { queued: 1.5, drafted: 0, sent: 0, stuck: 0 },
      { queued: Number.MAX_SAFE_INTEGER + 1, drafted: 0, sent: 0, stuck: 0 },
    ]) {
      const result = await readCommsReadiness({
        runsDir,
        diagnoseEmail: async () => email(bad as EmailDiagnosis['counts']),
        checkIMessage: throwingImessage,
        readGmailTriage: noGmail,
        readGmailPlans: noGmail,
      });
      expect(result.capabilities.emailOutbox.counts, JSON.stringify(bad)).toBeUndefined();
      // The capability itself stays honest — the count bound never
      // fabricates a state change.
      expect(result.capabilities.emailOutbox.state).toBe('ready');
    }
  });

  it('degrades a throwing email reader to unverified legs — never an invented ready', async () => {
    const result = await readCommsReadiness({
      runsDir,
      diagnoseEmail: async () => { throw new Error('fake private exception'); },
      checkIMessage: throwingImessage,
      readGmailTriage: noGmail,
      readGmailPlans: noGmail,
    });
    expect(result.capabilities.emailPolling).toMatchObject({ state: 'unverified', reason: 'email-reader-unavailable' });
    expect(result.capabilities.emailOutbox).toMatchObject({ state: 'unverified', reason: 'email-reader-unavailable' });
    expect(result.overall.state).toBe('incomplete');
    expect(JSON.stringify(result)).not.toContain('fake private exception');
  });
});

describe('ashlr_comms_readiness argument gates', () => {
  it('refuses every key — roots, paths, limits and filters alike — before any store read', async () => {
    for (const args of [
      { runsDir: '/tmp/fake' }, { root: '/tmp/fake' }, { path: '/tmp/x' }, { cwd: '/tmp' },
      { home: '/tmp' }, { limit: 10 }, { extra: 1 }, { capability: 'emailPolling' },
    ]) {
      const result = await callNativeTool(NAME, args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(payload(result)).toEqual({ error: 'invalid' });
    }
  });

  it('keeps reading while the kill switch is engaged — reads are never KILL-gated', async () => {
    mkdirSync(join(home, '.ashlr'), { recursive: true });
    writeFileSync(join(home, '.ashlr', 'KILL'), 'killed\n');
    const result = await callNativeTool(NAME, {});
    expect(result.isError).not.toBe(true);
    const report = payload(result);
    expect(report['schema']).toBe('fleet.comms-cutover-readiness.v1');
    expect(report['overall']).toMatchObject({ commsbotRetirement: 'not-evidenced' });
  });
});

describe('ashlr_comms_readiness read', () => {
  it('reports the stubbed-root evidence honestly — every capability present, nothing invented', async () => {
    const report = payload(await callNativeTool(NAME, {}));
    expect(report['schema']).toBe('fleet.comms-cutover-readiness.v1');
    expect(report['coverage']).toBe('local-evidence-only-not-delivery-proof');
    const capabilities = report['capabilities'] as Record<string, { state: string; reason: string; nextStep: string }>;
    for (const id of CAPABILITIES) {
      expect(capabilities[id], id).toBeDefined();
      expect(['ready', 'blocked', 'unsupported', 'unverified'], id).toContain(capabilities[id]!.state);
      expect(typeof capabilities[id]!.reason, id).toBe('string');
      expect(typeof capabilities[id]!.nextStep, id).toBe('string');
    }
    // An empty stubbed runs dir has no email-drop config — the honest
    // verdict is blocked/unverified, never a fabricated ready.
    expect(capabilities['emailPolling']!.state).not.toBe('ready');
    // Saved config is never proof of delivery.
    expect(report['overall']).toMatchObject({ state: 'incomplete', commsbotRetirement: 'not-evidenced' });
    const blockers = (report['overall'] as { blockers: string[] }).blockers;
    expect(blockers.length).toBeGreaterThan(0);
    // Counts and verdicts only — no runs dir, home path or handle leaks.
    const text = JSON.stringify(report);
    expect(text).not.toContain(runsDir);
    expect(text).not.toContain(home);
  });
});
