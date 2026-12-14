/**
 * `ashlr fleet comms-diagnose` — the fleet spelling of `phm comms
 * diagnose`, the comms-wide read-only diagnostic (`diagnoseComms`). Both
 * spellings run the one core projection and print through the one
 * `commsDiagnoseLines` renderer, so the surfaces can never disagree:
 * same checks, same counts, same lines, same exit codes (0 no check
 * blocked or unavailable, 1 any is, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout
 *   - --json prints the diagnoseComms result verbatim; the human view
 *     prints the same lines `phm comms diagnose` prints — byte-identical
 *     for the same stores and injected legs
 *   - an unreadable bus or receiver store reports unavailable with the
 *     projection's own counts — unknown stays unknown, never a
 *     fabricated all-clear; a blocked leg (owner messages awaiting a
 *     reply) exits 1
 *   - seeded private stores let every leg report ok/unsupported and the
 *     read exits 0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmdCommsDiagnose } from '../src/cli/comms-diagnose.js';
import { cmdFleetCommsDiagnose, type FleetCommsDiagnoseDeps } from '../src/cli/fleet-comms-diagnose.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import {
  type CommsAgentStatusRead, type CommsDiagnoseDeps, type CommsDiagnoseResult, type IMessageDoctorRead,
} from '../src/core/comms/diagnose.js';
import type { EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';
import { OWNER_THREAD_CLAIM_KEY, OWNER_THREAD_ID } from '../src/core/comms/leader-mailbox.js';
import type { OwnerCommsStatus } from '../src/core/comms/owner-thread.js';
import type { AshlrConfig } from '../src/core/types.js';

const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

const CFG = { comms: { enabled: true, channel: 'imessage', imessageHandle: '+15550001111' } } as AshlrConfig;

const EMAIL: Omit<EmailDiagnosis, 'checks'> = {
  config: 'ok', polling: 'enabled', sendReplies: 'enabled', outbox: 'ok',
  counts: { queued: 0, drafted: 0, sent: 0, stuck: 0 }, replies: 'send-enabled', coverage: COVERAGE,
};

const OWNER_CLEAR: OwnerCommsStatus = {
  schema: 'comms.owner-thread.status.v1',
  claimKey: OWNER_THREAD_CLAIM_KEY,
  threadId: OWNER_THREAD_ID,
  kill: false, paused: false,
  messages: 4, awaitingReply: 0, undeliveredReplies: 0, pendingMirrors: 0, pendingPlanReplies: 0,
  adapters: [], replyGap: [], receiptsCoverage: null, archivesCoverage: null,
};

const COMMS_AGENT_CLEAR: CommsAgentStatusRead = {
  inbox: 0, drafts: 0, kill: 'inactive', paused: false,
  standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
  lastRun: { source: 'missing', run: null },
};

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

let tmpHome: string;
let prevHome: string | undefined;
let prevAshlrHome: string | undefined;
let prevRunsDir: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  prevAshlrHome = process.env.ASHLR_HOME;
  prevRunsDir = process.env.ASHLR_RUNS_DIR;
  tmpHome = mkdtempSync(join(tmpdir(), 'fleet-comms-diagnose-'));
  process.env.HOME = tmpHome;
  // The bus store and receiver inbox resolve through these roots, not the
  // injected legs — pin both under the per-test home so a seeded store in
  // one test can never leak into another's honest-missing verdict.
  process.env.ASHLR_HOME = join(tmpHome, '.ashlr');
  process.env.ASHLR_RUNS_DIR = join(tmpHome, '.ashlr-runs');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME; else process.env.ASHLR_HOME = prevAshlrHome;
  if (prevRunsDir === undefined) delete process.env.ASHLR_RUNS_DIR; else process.env.ASHLR_RUNS_DIR = prevRunsDir;
  rmSync(tmpHome, { recursive: true, force: true });
});

/** Every leg injected except the two real stores — the same dep surface
 * the MCP suite proves, now through the fleet CLI spelling. */
function deps(overrides: Partial<CommsDiagnoseDeps> = {}): FleetCommsDiagnoseDeps {
  return {
    runsDir: join(tmpHome, 'runs'),
    cfg: () => CFG,
    diagnoseEmail: async () => ({ ...EMAIL, checks: [] }),
    ownerStatus: () => OWNER_CLEAR,
    commsAgentStatus: async () => COMMS_AGENT_CLEAR,
    imessageDoctor: async () => DOCTOR_READY,
    ...overrides,
  };
}

/** Run one spelling capturing exactly its own stdout/stderr lines. */
async function capture(run: () => Promise<number>): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [], err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(String(a[0])); });
  const error = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(String(a[0])); });
  try {
    return { code: await run(), out, err };
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
}

const fleet = (args: string[], d: FleetCommsDiagnoseDeps = deps()) =>
  capture(() => cmdFleetCommsDiagnose(args, d));
const comms = (json: boolean, d: CommsDiagnoseDeps = deps()) =>
  capture(() => cmdCommsDiagnose(json, d));

function checkOf(result: CommsDiagnoseResult, id: string) {
  const check = result.checks.find(row => row.id === id);
  if (!check) throw new Error(`diagnose result has no '${id}' check`);
  return check;
}

/** The two stores `diagnoseComms` reads without a dep seam — seeded at
 * their real private-store shapes so every leg can report ok. */
function seedStores(): void {
  const busDir = join(tmpHome, '.ashlr', 'fleet', 'bus-inbox');
  mkdirSync(busDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(busDir, 'messages.json'),
    JSON.stringify({ version: 2, highWater: 0, rows: [] }), { mode: 0o600 });
  const inboxDir = join(tmpHome, '.ashlr-runs', 'leader');
  mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(inboxDir, 'MASON-INBOX.md'), '# Mason inbox\n', { mode: 0o600 });
}

describe('fleet comms-diagnose', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('comms-diagnose')).toEqual({
      module: './fleet-comms-diagnose.js', exportName: 'cmdFleetCommsDiagnose' });
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    // A blocked owner leg would exit 1 if the read ran — help must win.
    const d = deps({ ownerStatus: () => ({ ...OWNER_CLEAR, awaitingReply: 1 }) });
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet comms-diagnose');
    expect(err).toHaveLength(0);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet comms-diagnose');
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    for (const args of [['--bogus'], ['extra'], ['--root', '/tmp']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(out).toHaveLength(0);
      expect(err.join('\n')).toContain('Usage: ashlr fleet comms-diagnose');
    }
    // --json anywhere in a refused argv still answers the typed envelope —
    // a --json consumer never parses prose on stderr for the verdict.
    for (const args of [['--json', '--json'], ['--json', 'x']]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet comms-diagnose');
      expect(JSON.parse(out[0]!).error.code).toBe('usage');
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet comms-diagnose');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'comms-diagnose', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet comms-diagnose --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet comms-diagnose');
  });

  it('prints the diagnoseComms result verbatim under --json and exits 1 on unavailable legs', async () => {
    const { code, out, err } = await fleet(['--json']);
    expect(err).toHaveLength(0);
    expect(out).toHaveLength(1);
    const result = JSON.parse(out[0]!) as CommsDiagnoseResult;
    expect(result).toMatchObject({
      schemaVersion: 1, readOnly: true, transport: 'imessage',
      enabled: true, configured: true, credential: null,
    });
    // The temp-home stores are genuinely absent: missing reports
    // unavailable — never an invented healthy bus or receiver.
    expect(checkOf(result, 'local-bus')).toMatchObject({ state: 'unavailable', reason: 'bus-source-missing' });
    expect(checkOf(result, 'local-receiver')).toMatchObject({ state: 'unavailable', reason: 'receiver-inbox-source-missing' });
    expect(checkOf(result, 'transport')).toMatchObject({ state: 'ok' });
    expect(checkOf(result, 'requests')).toMatchObject({ state: 'ok' });
    expect(checkOf(result, 'owner-thread')).toMatchObject({ state: 'ok', reason: 'owner-thread-clear' });
    expect(checkOf(result, 'teammate-reply-gap')).toMatchObject({ state: 'ok', reason: 'no-teammate-texts-observed' });
    expect(checkOf(result, 'comms-agent')).toMatchObject({ state: 'ok', reason: 'comms-agent-clear' });
    expect(checkOf(result, 'delivery')).toMatchObject({ state: 'unsupported' });
    expect(result.ownerThread).toMatchObject({ availability: 'ok', awaitingReply: 0, pendingMirrors: 0 });
    expect(result.commsAgent).toEqual({
      inbox: 0, drafts: 0,
      lastRun: { source: 'missing', at: null },
      standingApprovals: { accepted: true, reason: 'missing', approvalCount: 0, ownerCount: 0 },
      halted: false,
    });
    // The configured handle and temp paths never leave the projection.
    const text = JSON.stringify(result);
    expect(text).not.toContain('+15550001111');
    expect(text).not.toContain(tmpHome);
    expect(code).toBe(1);
  });

  it('prints the shared human lines and exits 1 while any check is blocked or unavailable', async () => {
    const { code, out, err } = await fleet([]);
    expect(err).toHaveLength(0);
    expect(code).toBe(1);
    expect(out[0]).toBe('Channel diagnostics (local evidence only; delivery unverified)');
    expect(out).toContain('local-bus: unavailable (bus-source-missing); next: phm comms bus status');
    expect(out).toContain('local-receiver: unavailable (receiver-inbox-source-missing); next: phm comms inbox read --json');
    expect(out).toContain('delivery: unsupported (local-evidence-cannot-verify-end-to-end-delivery); next: phm comms diagnose --json');
    expect(out.at(-1)).toBe('email: config and counts are local evidence only; not Gmail triage coverage or proof of delivery');
  });

  it('is byte-identical to `phm comms diagnose` for the same stores and injected legs', async () => {
    const d = deps();
    const fleetJson = await fleet(['--json'], d);
    const commsJson = await comms(true, d);
    expect(fleetJson.code).toBe(commsJson.code);
    expect(fleetJson.out).toEqual(commsJson.out);
    const fleetHuman = await fleet([], d);
    const commsHuman = await comms(false, d);
    expect(fleetHuman.code).toBe(commsHuman.code);
    expect(fleetHuman.out).toEqual(commsHuman.out);
    expect(fleetHuman.out.length).toBeGreaterThan(10);
  });

  it('exits 1 when a leg blocks — owner messages awaiting a reply', async () => {
    const { code, out } = await fleet(['--json'], deps({
      ownerStatus: () => ({ ...OWNER_CLEAR, awaitingReply: 2 }),
    }));
    expect(code).toBe(1);
    const result = JSON.parse(out[0]!) as CommsDiagnoseResult;
    expect(checkOf(result, 'owner-thread')).toMatchObject({
      state: 'blocked', reason: 'owner-messages-awaiting-reply',
    });
    expect(result.ownerThread).toMatchObject({ availability: 'ok', awaitingReply: 2 });
  });

  it('exits 0 when every leg reports ok or unsupported — seeded private stores included', async () => {
    seedStores();
    const { code, out, err } = await fleet(['--json']);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    const result = JSON.parse(out[0]!) as CommsDiagnoseResult;
    expect(checkOf(result, 'local-bus')).toMatchObject({ state: 'ok', reason: 'bus-source-available' });
    expect(checkOf(result, 'local-receiver')).toMatchObject({ state: 'ok', reason: 'receiver-inbox-source-healthy' });
    for (const check of result.checks) {
      expect(['ok', 'unsupported']).toContain(check.state);
    }
    // The seeded all-clear still matches the comms spelling byte for byte.
    const commsJson = await comms(true, deps());
    expect(commsJson.out).toEqual(out);
    expect(commsJson.code).toBe(0);
  });
});
