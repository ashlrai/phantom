/**
 * `ashlr fleet imessage-doctor` — the fleet-CLI spelling of `phm imessage
 * doctor`, the iMessage intake readiness read (`buildDoctorReport`). Both
 * spellings run the one core projection and the one shared
 * `imessageDoctorLines` renderer, so the surfaces can never disagree:
 * same report object under --json, same human lines by default, same
 * `ok`-driven exit code. The gap this closes: `phm fleet imessage-path`,
 * `imessage-acks` and `imessage-tasks` already serve the bounded
 * evidence reads and both MCP surfaces already serve this report, but
 * an agent confined to `ashlr fleet` had no spelling for the readiness
 * verdict the channel-health deep links and the cutover-readiness
 * `phm imessage doctor --json` next step name.
 *
 * Hermetic: injected config loaders, report builders and DoctorDeps
 * seams — never the real home, config.json, chat.db, sqlite3 or the
 * process tree.
 */
import { describe, expect, it, vi } from 'vitest';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { cmdFleetImessageDoctor, type FleetImessageDoctorDeps } from '../src/cli/fleet-imessage-doctor.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { buildDoctorReport, imessageDoctorLines, type DoctorReport } from '../src/core/integrations/imessage.js';
import type { AshlrConfig } from '../src/core/types.js';

const cfg = (comms: Record<string, unknown>) => ({ comms }) as unknown as AshlrConfig;

/** A full ok report built through the real projection on injected seams. */
async function okReport(): Promise<DoctorReport> {
  return buildDoctorReport({
    cfg: cfg({ enabled: true, imessageHandle: 'fake-private-handle' }),
    probe: () => 'ok',
    parentApp: async () => 'Terminal',
    sqliteVersion: async () => '3.45.0',
    lastSend: () => null,
    execPath: '/usr/local/bin/node',
  });
}

/** A report with one failing check — automation blocked — so ok is false. */
async function blockedReport(): Promise<DoctorReport> {
  return buildDoctorReport({
    cfg: cfg({ enabled: true, imessageHandle: 'fake-private-handle' }),
    probe: () => 'ok',
    parentApp: async () => 'Terminal',
    sqliteVersion: async () => '3.45.0',
    lastSend: () => ({ ok: false, errorCode: '-1743', at: '2023-11-14T22:13:20.000Z' }),
    execPath: '/usr/local/bin/node',
  });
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

const fleet = (args: string[], d: FleetImessageDoctorDeps = {}) =>
  capture(() => cmdFleetImessageDoctor(args, d));

describe('fleet imessage-doctor', () => {
  it('is registered under the fleet naming convention and resolves through the dispatcher', async () => {
    expect(resolveFleetSubcommand('imessage-doctor')).toEqual({
      module: './fleet-imessage-doctor.js', exportName: 'cmdFleetImessageDoctor' });
    expect('imessage-doctor' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
    // --help through the real dispatcher prints usage and exits 0 — the
    // convention path hands argv to the module before the generic scan.
    const { code, out } = await capture(() => cmdFleet(['imessage-doctor', '--help']));
    expect(code).toBe(0);
    expect(out[0]).toContain('Usage: ashlr fleet imessage-doctor');
  });

  it('prints fleet usage for --help/-h anywhere and exits 0 without running the read', async () => {
    const spy = vi.fn(async () => okReport());
    const { code, out, err } = await fleet(['--json', '--help'], { build: spy });
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('Usage: ashlr fleet imessage-doctor');
    expect(err).toHaveLength(0);
    expect(spy).not.toHaveBeenCalled();
    const short = await fleet(['-h'], { build: spy });
    expect(short.code).toBe(0);
    expect(short.out[0]).toContain('Usage: ashlr fleet imessage-doctor');
    expect(spy).not.toHaveBeenCalled();
  });

  it('rejects every other token as usage — exit 2, usage on stderr', async () => {
    const spy = vi.fn(async () => okReport());
    for (const args of [['--bogus'], ['doctor'], ['poll'], ['--root', '/tmp'], ['--json', '--json'], ['--json', 'x'], ['--runs-dir', '/tmp/x']]) {
      const { code, out, err } = await fleet(args, { build: spy });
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

  it('prints the report verbatim under --json and the shared human lines by default', async () => {
    const report = await okReport();
    const build = vi.fn(async () => report);
    const json = await fleet(['--json'], { build });
    expect(json.code).toBe(0);
    expect(json.err).toHaveLength(0);
    expect(json.out).toHaveLength(1);
    expect(JSON.parse(json.out[0]!)).toEqual(report);
    const human = await fleet([], { build });
    expect(human.code).toBe(0);
    expect(human.out).toEqual([imessageDoctorLines(report).join('\n')]);
    // The report the real projection built on injected seams: five fixed
    // checks in order, the configured handle counted but never printed.
    expect(report.checks.map(c => c.id)).toEqual([
      'config_handle', 'chat_db_readable', 'responsible_binary', 'sqlite3_present', 'automation_messages']);
    expect(report.ok).toBe(true);
    expect(json.out[0]).not.toContain('fake-private-handle');
    expect(human.out[0]).not.toContain('fake-private-handle');
  });

  it('mirrors the report ok verdict in the exit code — 0 ok, 1 failing', async () => {
    const ok = await fleet(['--json'], { build: async () => okReport() });
    expect(ok.code).toBe(0);
    const blocked = await fleet([], { build: async () => blockedReport() });
    expect(blocked.code).toBe(1);
    // A failing check prints its fix hint on the human surface.
    expect(blocked.out[0]).toContain('automation_messages: blocked');
    expect(blocked.out[0]).toContain('fix:');
    const blockedJson = await fleet(['--json'], { build: async () => blockedReport() });
    expect(blockedJson.code).toBe(1);
    expect(JSON.parse(blockedJson.out[0]!).ok).toBe(false);
  });

  it('passes the loaded config into the report builder — a malformed config reads unavailable', async () => {
    const seen: unknown[] = [];
    const build: FleetImessageDoctorDeps['build'] = async (deps) => {
      seen.push(deps.cfg);
      return buildDoctorReport({ ...deps, probe: () => 'ok', parentApp: async () => 'Terminal',
        sqliteVersion: async () => '3.45.0', lastSend: () => null, execPath: '/usr/local/bin/node' });
    };
    const { code, out } = await fleet(['--json'], {
      cfg: () => cfg({ enabled: true, imessageHandle: 'fake-private-handle' }), build,
    });
    expect(code).toBe(0);
    expect(seen).toEqual([cfg({ enabled: true, imessageHandle: 'fake-private-handle' })]);
    const report = JSON.parse(out[0]!);
    expect(report.checks.find((c: { id: string }) => c.id === 'config_handle').state).toBe('set');
    // A null config — the tolerant loader's malformed-config verdict —
    // degrades the check to unavailable and the ok verdict to false,
    // never an invented config.
    const nullCfg = await fleet(['--json'], { cfg: () => null, build });
    expect(nullCfg.code).toBe(1);
    expect(JSON.parse(nullCfg.out.at(-1)!).checks
      .find((c: { id: string }) => c.id === 'config_handle').state).toBe('unavailable');
  });
});
