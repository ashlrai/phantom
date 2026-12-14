/**
 * `ashlr fleet imessage-doctor` — the fleet-CLI spelling of the
 * iMessage permission-readiness read (`readCommsImessageDoctor` in
 * `src/core/comms/imessage-doctor-mcp.ts`). The fleet CLI,
 * `fleet_imessage_doctor` and `ashlr_comms_imessage_doctor` all run the
 * one shared adapter and `buildDoctorReport` collector, so the
 * surfaces can never disagree: same five fixed checks, same states,
 * details, fix hints and ok verdict, same coverage marker, same exit
 * codes (0 read with no failing check — the report.ok verdict `phm
 * imessage doctor` applies, so unknown and info still pass — 1
 * unavailable read or a failing check, 2 usage).
 *
 * The gap this closes: `phm imessage doctor` is a `phm`-only spelling
 * and the two MCP tools are not reachable from a shell, while the
 * sibling fleet verbs `imessage-path`, `imessage-acks` and
 * `imessage-tasks` cover the path states, the bounded ack tail and the
 * task ledger — none answers the five-check readiness question, so an
 * agent confined to `ashlr fleet` had to shell out to `phm`.
 *
 * Invariants:
 *   - registered under the fleet naming convention and classified a
 *     read by the verb catalog
 *   - --help/-h anywhere prints usage on stdout and exits 0 without
 *     running the read
 *   - every other token is a usage error: exit 2, usage on stderr, and
 *     under --json the typed command envelope on stdout — no caller
 *     root, path, cwd, config, probe or send option is accepted,
 *     matching the MCP tools' refuse-everything argument rule
 *   - --json prints the readCommsImessageDoctor document verbatim —
 *     the shared envelope plus sourceState/coverage/doctor; the human
 *     view prints the same `iMessage intake (local evidence only)`
 *     head and `id: state (detail)` check lines with the indented
 *     `fix:` hint `phm imessage doctor` prints
 *   - a throwing read reports unavailable — never an invented healthy
 *     report or raw exception text
 *   - the deps seams pass through to the real adapter: an injected
 *     cfg/build pair runs the genuine readCommsImessageDoctor, which
 *     hands the builder the basename execPath and the pinned
 *     ~/.ashlr-runs last-send store and sanitizes the payload
 *
 * Hermetic: injected reads, cfg/build seams and canned reports —
 * never the real home, chat.db, sqlite3, ps or last-send store.
 */

import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetImessageDoctor, type FleetImessageDoctorDeps } from '../src/cli/fleet-imessage-doctor.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { inferVerbEffect } from '../src/core/fleet/fleet-verb-catalog.js';
import type {
  CommsImessageDoctorEvidence, CommsImessageDoctorReport,
} from '../src/core/comms/imessage-doctor-mcp.js';
import type { DoctorDeps } from '../src/core/integrations/imessage.js';
import type { AshlrConfig } from '../src/core/types.js';

const CHECKS: CommsImessageDoctorEvidence['checks'] = [
  { id: 'config_handle', state: 'set', detail: '1 allowlisted handle(s), comms enabled', fixHint: 'Set comms.imessageHandle.' },
  { id: 'chat_db_readable', state: 'ok', detail: 'chat.db opens read-only', fixHint: 'Open Full Disk Access.' },
  { id: 'responsible_binary', state: 'info', detail: 'execPath=node parentApp=Terminal', fixHint: 'Grant the app.' },
  { id: 'sqlite3_present', state: 'ok', detail: 'sqlite3 3.50.0', fixHint: 'Install sqlite3.' },
  { id: 'automation_messages', state: 'unknown', detail: 'no send attempted yet; permission is requested on first send', fixHint: 'Open Automation.' },
];

const DOCTOR: CommsImessageDoctorEvidence = { schemaVersion: 1, readOnly: true, ok: true, checks: CHECKS };

const report = (doctor: CommsImessageDoctorEvidence | null, over: Partial<CommsImessageDoctorReport> = {}): CommsImessageDoctorReport => ({
  schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
  generatedAt: '2023-11-14T22:13:20.000Z',
  sourceState: doctor === null ? 'unavailable' : 'ok',
  coverage: 'local-evidence-only-permission-readiness-never-delivery-proof',
  doctor, ...over,
});

const OK_LINES = [
  'iMessage intake (local evidence only)',
  'config_handle: set (1 allowlisted handle(s), comms enabled)',
  'chat_db_readable: ok (chat.db opens read-only)',
  'responsible_binary: info (execPath=node parentApp=Terminal)',
  'sqlite3_present: ok (sqlite3 3.50.0)',
  'automation_messages: unknown (no send attempted yet; permission is requested on first send)\n  fix: Open Automation.',
].join('\n');

afterEach(() => vi.restoreAllMocks());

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

const fleet = (args: string[], d: FleetImessageDoctorDeps = {}) =>
  capture(() => cmdFleetImessageDoctor(args, d));

describe('fleet imessage-doctor', () => {
  it('is registered under the fleet naming convention, classified a read, and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('imessage-doctor')).toEqual({
      module: './fleet-imessage-doctor.js', exportName: 'cmdFleetImessageDoctor' });
    expect('imessage-doctor' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    const source = readFileSync(new URL('../src/cli/fleet-imessage-doctor.ts', import.meta.url), 'utf8');
    expect(inferVerbEffect(source)).toBe('read');
    // --help through the real dispatcher prints usage and exits 0 — the
    // convention path hands argv to the module before the generic scan.
    const { code, out } = await capture(() => cmdFleet(['imessage-doctor', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet imessage-doctor');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(async () => report(DOCTOR));
    const { code, out, err } = await fleet(['--json', '--help'], { read: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet imessage-doctor');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const short = await fleet(['-h'], { read: spy });
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet imessage-doctor');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(async () => report(DOCTOR));
    for (const args of [['--bogus'], ['doctor'], ['--json', '--json'], ['--json', 'x'], ['--apply'], ['--root', '/tmp']]) {
      const { code, out, err } = await fleet(args, { read: spy });
      expect(code).toBe(2);
      expect(err.join('\n')).toContain('Usage: ashlr fleet imessage-doctor');
      expect(spy).not.toHaveBeenCalled();
      if (args.includes('--json')) {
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
    expect(err.join('\n')).toContain('Usage: ashlr fleet imessage-doctor');
    expect(out).toHaveLength(1);
    const body = JSON.parse(out[0]!);
    expect(body).toMatchObject({
      schemaVersion: 1, command: 'imessage-doctor', readOnly: true,
      error: { code: 'usage', fix: 'Run: phm fleet imessage-doctor --help' },
    });
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message).toContain('Usage: ashlr fleet imessage-doctor');
  });

  it('prints the doctor check lines by default and the readCommsImessageDoctor document under --json', async () => {
    const d = { read: async () => report(DOCTOR) };
    const human = await fleet([], d);
    expect(human.code).toBe(0);
    expect(human.out).toEqual([OK_LINES]);
    expect(human.err).toHaveLength(0);
    const json = await fleet(['--json'], d);
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(report(DOCTOR));
  });

  it('prints the indented fix hint for every state outside ok/set/info and exits 1 on a failing check', async () => {
    const failing: CommsImessageDoctorEvidence = {
      schemaVersion: 1, readOnly: true, ok: false,
      checks: CHECKS.map(c => c.id === 'chat_db_readable'
        ? { ...c, state: 'blocked_full_disk_access', detail: 'macOS denied read access to chat.db' }
        : c.id === 'automation_messages'
          ? { ...c, state: 'blocked', detail: 'last send failed with -1743 (not authorized to control Messages)' }
          : c),
    };
    const { code, out } = await fleet([], { read: async () => report(failing) });
    expect(code).toBe(1);
    const text = out.join('\n');
    expect(text).toContain('chat_db_readable: blocked_full_disk_access (macOS denied read access to chat.db)\n  fix:');
    expect(text).toContain('automation_messages: blocked (last send failed with -1743 (not authorized to control Messages))\n  fix:');
    // ok/set/info states never print a fix hint.
    expect(text).not.toContain('chat.db opens read-only)\n  fix:');
    expect(text).not.toContain('1 allowlisted handle(s), comms enabled)\n  fix:');
    const json = await fleet(['--json'], { read: async () => report(failing) });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out[0]!).doctor.ok).toBe(false);
  });

  it('serves an unavailable read as the honest verdict — exit 1, never an invented report', async () => {
    const unavailable = report(null, { sourceState: 'unavailable' });
    const human = await fleet([], { read: async () => unavailable });
    expect(human.code).toBe(1);
    expect(human.out).toEqual(['unavailable: imessage-doctor-unreadable']);
    const json = await fleet(['--json'], { read: async () => unavailable });
    expect(json.code).toBe(1);
    const body = JSON.parse(json.out[0]!);
    expect(body).toMatchObject({
      sourceState: 'unavailable',
      coverage: 'local-evidence-only-permission-readiness-never-delivery-proof',
      doctor: null,
    });
  });

  it('degrades a throwing read to the same unavailable verdict — never raw exception text', async () => {
    const { code, out } = await fleet([], { read: async () => { throw new Error('fake-private-handle /Users/secret'); } });
    expect(code).toBe(1);
    expect(out).toEqual(['unavailable: imessage-doctor-unreadable']);
    expect(out.join('\n')).not.toContain('fake-private-handle');
    expect(out.join('\n')).not.toContain('/Users/secret');
  });

  it('passes the cfg/build seams through to the real readCommsImessageDoctor', async () => {
    const cfg = { comms: { enabled: true } } as AshlrConfig;
    const seen: DoctorDeps[] = [];
    const build = vi.fn(async (deps: DoctorDeps) => {
      seen.push(deps);
      return DOCTOR;
    });
    const { code, out } = await fleet(['--json'], { cfg: () => cfg, build });
    expect(code).toBe(0);
    expect(build).toHaveBeenCalledTimes(1);
    // The adapter hands the builder the same config, the executable's
    // basename (never the absolute install path) and the pinned
    // ~/.ashlr-runs last-send store.
    expect(seen[0]!.cfg).toBe(cfg);
    expect(seen[0]!.execPath).toBe(basename(process.execPath));
    expect(seen[0]!.execPath).not.toBe(process.execPath);
    expect(typeof seen[0]!.lastSend).toBe('function');
    const body = JSON.parse(out[0]!);
    expect(body.sourceState).toBe('ok');
    expect(body.doctor).toEqual(DOCTOR);
    expect(body.coverage).toBe('local-evidence-only-permission-readiness-never-delivery-proof');
  });
});
