/**
 * `ashlr fleet email-diagnosis` — the fleet spelling of the dedicated
 * email-drop diagnosis (`readCommsEmailDiagnosis` in
 * `src/core/comms/email-diagnosis-mcp.ts`). The fleet CLI,
 * `fleet_email_diagnosis` and `ashlr_comms_email_diagnosis` all run the
 * one shared adapter and `diagnoseEmailDrop` collector, so the surfaces
 * can never disagree: same fixed-code config/polling/sendReplies/
 * outbox/replies states, same observed counts, same checks, same
 * coverage marker, same exit codes (0 read with every check ok or
 * unsupported — draft-only is deliberate — 1 unavailable collector or
 * a blocked/unavailable check, 2 usage).
 *
 * Invariants:
 *   - registered under the fleet naming convention and classified a
 *     read by the verb catalog (the sendReplies verdict field is a
 *     read, never a send)
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout — no caller
 *     root, path, cwd or send option is accepted, matching the MCP
 *     tools' refuse-everything argument rule
 *   - --json prints the readCommsEmailDiagnosis document verbatim —
 *     the shared envelope plus sourceState/coverage/diagnosis; the
 *     human view prints the summary states, the email-outbox-counts
 *     line and the same `id: state (reason); next: step` check lines
 *     the comms diagnose human view shares
 *   - a throwing read reports unavailable — never an invented healthy
 *     diagnosis or raw exception text
 *   - seeded runs dirs let the real collector report a healthy
 *     send-enabled pipeline, a draft-only one and a missing config —
 *     unknown stays unknown, never an invented count
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cmdFleetEmailDiagnosis, type FleetEmailDiagnosisDeps } from '../src/cli/fleet-email-diagnosis.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { inferVerbEffect } from '../src/core/fleet/fleet-verb-catalog.js';
import { readFileSync } from 'node:fs';
import type { CommsEmailDiagnosisReport } from '../src/core/comms/email-diagnosis-mcp.js';
import type { EmailDiagnosis } from '../src/core/comms/email-diagnosis.js';

const COVERAGE = 'local-evidence-only-not-gmail-triage-or-proof-of-delivery';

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

let tmpHome: string;
let prevHome: string | undefined;
let prevAshlrHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.HOME;
  prevAshlrHome = process.env.ASHLR_HOME;
  tmpHome = mkdtempSync(join(tmpdir(), 'fleet-email-diagnosis-'));
  process.env.HOME = tmpHome;
  process.env.ASHLR_HOME = join(tmpHome, '.ashlr');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevAshlrHome === undefined) delete process.env.ASHLR_HOME; else process.env.ASHLR_HOME = prevAshlrHome;
  rmSync(tmpHome, { recursive: true, force: true });
});

/** The shared read's seams injected — the same dep surface the MCP suite proves. */
function deps(overrides: Partial<FleetEmailDiagnosisDeps> = {}): FleetEmailDiagnosisDeps {
  return {
    diagnose: () => Promise.resolve(DIAGNOSIS),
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

const fleet = (args: string[], d: FleetEmailDiagnosisDeps = deps()) =>
  capture(() => cmdFleetEmailDiagnosis(args, d));

/** Seed a valid saved email-drop config plus its outbox dir under a runs root. */
function seedEmailDrop(runsDir: string, config: Record<string, unknown> = {}): void {
  const inboxDir = join(runsDir, 'email-drop', 'inbox');
  const outboxDir = join(runsDir, 'email-drop', 'outbox');
  mkdirSync(inboxDir, { recursive: true });
  mkdirSync(outboxDir, { recursive: true });
  mkdirSync(join(runsDir, 'queue'), { recursive: true });
  writeFileSync(join(runsDir, 'queue', 'email-drop.json'), JSON.stringify({
    v: 1,
    inboxDir,
    outboxDir,
    from: ['mason@example.com'],
    ...config,
  }));
}

describe('fleet email-diagnosis', () => {
  it('is registered under the fleet naming convention and classified a read', () => {
    expect(resolveFleetSubcommand('email-diagnosis')).toEqual({
      module: './fleet-email-diagnosis.js', exportName: 'cmdFleetEmailDiagnosis' });
    // The sendReplies verdict field is a read, never a send — the catalog
    // must not report this verb 'writes' over the real source.
    const source = readFileSync(new URL('../src/cli/fleet-email-diagnosis.ts', import.meta.url), 'utf8');
    expect(inferVerbEffect(source)).toBe('read');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    // A throwing read would exit 1 if it ran — help must win.
    const d = deps({ read: async () => { throw new Error('must not run'); } });
    const { code, out, err } = await fleet(['--json', '--help'], d);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet email-diagnosis');
    expect(err).toHaveLength(0);
    const short = await fleet(['-h']);
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet email-diagnosis');
  });

  it('rejects every other token as usage — exit 2, usage on stderr, no caller root/path/send option', async () => {
    for (const args of [
      ['--bogus'], ['extra'], ['--root', '/tmp'], ['--runs-dir', '/tmp'], ['--dir', '/tmp'],
      ['--send'], ['--send-replies'], ['--json', '--json'], ['--json', 'x'], ['--json', '--root', '/tmp'],
    ]) {
      const { code, out, err } = await fleet(args);
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet email-diagnosis');
      if (args.includes('--json')) {
        // --json anywhere in a refused argv still answers the typed
        // envelope — a --json consumer never parses prose on stderr.
        expect(out).toHaveLength(1);
        expect(JSON.parse(out[0]!).error.code).toBe('usage');
      } else {
        expect(out).toHaveLength(0);
      }
    }
  });

  it('answers a --json usage error with the typed command envelope on stdout', async () => {
    const { code, out, err } = await fleet(['--bogus', '--json']);
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('Usage: ashlr fleet email-diagnosis');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'email-diagnosis', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet email-diagnosis --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet email-diagnosis');
  });

  it('prints the readCommsEmailDiagnosis document verbatim under --json and exits 0', async () => {
    const { code, out, err } = await fleet(['--json']);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const result = JSON.parse(out[0]!) as CommsEmailDiagnosisReport;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'ok', coverage: COVERAGE,
    });
    expect(result.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.diagnosis).toEqual(DIAGNOSIS);
    // The document is the same one both MCP tools return — fixed codes
    // and counts only, never paths, addresses, subjects or bodies.
    const text = JSON.stringify(result);
    expect(text).not.toContain(tmpHome);
    expect(text).not.toContain('@');
  });

  it('prints the email-scoped human lines and exits 0 on a healthy read', async () => {
    const { code, out, err } = await fleet([]);
    expect(err).toHaveLength(0);
    expect(code).toBe(0);
    // One console.log of the \n-joined lines — the coverage head, the
    // summary states, the counts line and one check line per email check
    // in the commsDiagnoseLines shape.
    expect(out).toEqual([
      `Email-drop diagnosis (local evidence only; not Gmail triage coverage or proof of delivery)\n` +
      'config=ok polling=enabled sendReplies=enabled outbox=ok replies=send-enabled\n' +
      'email-outbox-counts: queued=1 drafted=0 sent=2 stuck=0 (local evidence only)\n' +
      'email-config: ok (email-config-present); next: phm comms diagnose --json\n' +
      'email-polling: ok (email-polling-enabled); next: phm comms setup-email\n' +
      'email-send: ok (send-replies-enabled); next: phm comms setup-email\n' +
      'email-outbox: ok (queued-replies-await-send-cycle); next: phm comms email-cycle',
    ]);
  });

  it('reports a throwing read as unavailable — never an invented healthy diagnosis or raw exception text', async () => {
    const d = deps({ read: async () => { throw new Error('fake private exception /secret/path'); } });
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(1);
    const result = JSON.parse(json.out[0]!) as CommsEmailDiagnosisReport;
    expect(result).toMatchObject({
      schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
      sourceState: 'unavailable', coverage: COVERAGE, diagnosis: null,
    });
    expect(JSON.stringify(result)).not.toContain('fake private exception');
    const human = await fleet([], d);
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: email-diagnosis-unreadable']);
    expect(human.err).toHaveLength(0);
  });

  it('degrades an injected collector failure to the same unavailable verdict the MCP tools report', async () => {
    const d = deps({ diagnose: () => Promise.reject(new Error('private-collector-detail')) });
    const { code, out } = await fleet(['--json'], d);
    expect(code).toBe(1);
    const result = JSON.parse(out[0]!) as CommsEmailDiagnosisReport;
    expect(result).toMatchObject({ sourceState: 'unavailable', coverage: COVERAGE, diagnosis: null });
    expect(JSON.stringify(result)).not.toContain('private-collector-detail');
  });

  it('exits 1 when an email check is blocked — a paused poll is a verdict, not an all-clear', async () => {
    const paused: EmailDiagnosis = {
      ...DIAGNOSIS,
      polling: 'paused',
      replies: 'paused',
      checks: DIAGNOSIS.checks.map(check =>
        check.id === 'email-polling'
          ? { ...check, state: 'blocked' as const, reason: 'email-polling-paused' }
          : check),
    };
    const { code, out } = await fleet([], deps({ diagnose: () => Promise.resolve(paused) }));
    expect(code).toBe(1);
    expect(out[0]).toContain('email-polling: blocked (email-polling-paused)');
  });

  it('exits 0 on a draft-only read — send-replies-disabled is unsupported, deliberate, not a failure', async () => {
    const draftOnly: EmailDiagnosis = {
      ...DIAGNOSIS,
      sendReplies: 'disabled',
      replies: 'draft-only',
      counts: { queued: 0, drafted: 1, sent: 0, stuck: 0 },
      checks: DIAGNOSIS.checks.map(check =>
        check.id === 'email-send'
          ? { ...check, state: 'unsupported' as const, reason: 'send-replies-disabled-draft-only' }
          : check.id === 'email-outbox'
            ? { ...check, reason: 'drafted-replies-await-approval' }
            : check),
    };
    const { code, out } = await fleet([], deps({ diagnose: () => Promise.resolve(draftOnly) }));
    expect(code).toBe(0);
    expect(out[0]).toContain('sendReplies=disabled');
    expect(out[0]).toContain('email-send: unsupported (send-replies-disabled-draft-only)');
  });

  it('runs the real diagnoseEmailDrop collector against a seeded send-enabled pipeline and exits 0', async () => {
    const runsDir = join(tmpHome, 'runs');
    seedEmailDrop(runsDir, { sendReplies: true });
    const { code, out } = await fleet(['--json'], { runsDir });
    expect(code).toBe(0);
    const result = JSON.parse(out[0]!) as CommsEmailDiagnosisReport;
    expect(result.sourceState).toBe('ok');
    expect(result.diagnosis).toMatchObject({
      config: 'ok', polling: 'enabled', sendReplies: 'enabled',
      outbox: 'ok', replies: 'send-enabled',
      counts: { queued: 0, drafted: 0, sent: 0, stuck: 0 },
    });
    expect(result.diagnosis!.checks.every(check => check.state === 'ok')).toBe(true);
  });

  it('reports a missing saved config honestly through the real collector — unknown stays unknown, exit 1', async () => {
    const runsDir = join(tmpHome, 'runs-empty');
    mkdirSync(runsDir, { recursive: true });
    const { code, out } = await fleet(['--json'], { runsDir });
    expect(code).toBe(1);
    const result = JSON.parse(out[0]!) as CommsEmailDiagnosisReport;
    expect(result.sourceState).toBe('ok');
    expect(result.diagnosis).toMatchObject({
      config: 'missing', polling: 'unknown', sendReplies: 'unknown',
      outbox: 'not-established', counts: null, replies: 'not-configured',
    });
    // The unavailable checks are the collector's own fixed verdicts —
    // never an invented healthy pipeline.
    expect(result.diagnosis!.checks.every(check => check.state === 'unavailable')).toBe(true);
    const human = await fleet([], { runsDir });
    expect(human.code).toBe(1);
    expect(human.out[0]).toContain('config=missing polling=unknown sendReplies=unknown outbox=not-established replies=not-configured');
    expect(human.out[0]).not.toContain('email-outbox-counts:');
  });

  it('reports a paused saved config through the real collector — polling paused blocks, exit 1', async () => {
    const runsDir = join(tmpHome, 'runs-paused');
    seedEmailDrop(runsDir, { enabled: false });
    const { code, out } = await fleet(['--json'], { runsDir });
    expect(code).toBe(1);
    const result = JSON.parse(out[0]!) as CommsEmailDiagnosisReport;
    expect(result.diagnosis).toMatchObject({
      config: 'ok', polling: 'paused', replies: 'paused',
    });
    expect(result.diagnosis!.checks.find(check => check.id === 'email-polling'))
      .toMatchObject({ state: 'blocked', reason: 'email-polling-paused' });
  });
});
