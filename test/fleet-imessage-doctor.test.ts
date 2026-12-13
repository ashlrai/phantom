import { afterEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetImessageDoctor } from '../src/cli/fleet-imessage-doctor.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { cmdFleet } from '../src/cli/fleet-entry.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { buildDoctorReport, type DoctorDeps } from '../src/core/integrations/imessage.js';
import type { AshlrConfig } from '../src/core/types.js';

const cfg = (enabled: boolean) => ({ comms: { enabled, imessageHandle: 'fake-private-handle' } }) as AshlrConfig;
const CHECK_IDS = ['config_handle', 'chat_db_readable', 'responsible_binary', 'sqlite3_present', 'automation_messages'];

/** The real builder with every probe seam stubbed — no Messages, chat.db, sqlite3 or ps escapes. */
const realBuild = (over: Partial<DoctorDeps> = {}) => (deps: DoctorDeps) =>
  buildDoctorReport({
    ...deps,
    probe: () => 'ok',
    parentApp: async () => 'TestApp',
    sqliteVersion: async () => '3.50.0',
    lastSend: () => null,
    ...over,
  });

afterEach(() => vi.restoreAllMocks());

describe('fleet imessage-doctor', () => {
  it('prints the shared five-check report verbatim under --json and exits 0 when every check passes', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await cmdFleetImessageDoctor(['--json'], { cfg: () => cfg(true), build: realBuild() })).toBe(0);
    const report = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(report.schemaVersion).toBe(1);
    expect(report.snapshotKind).toBe('local-persisted');
    expect(report.authority).toBe('none');
    expect(report.sourceState).toBe('ok');
    expect(report.coverage).toBe('local-evidence-only-permission-readiness-never-delivery-proof');
    expect(report.doctor.ok).toBe(true);
    expect(report.doctor.checks.map((c: { id: string }) => c.id)).toEqual(CHECK_IDS);
    const config = report.doctor.checks.find((c: { id: string }) => c.id === 'config_handle');
    expect(config.state).toBe('set');
    expect(config.detail).toContain('1 allowlisted handle');
    expect(String(log.mock.calls[0]?.[0])).not.toContain('fake-private-handle');
  });

  it('renders the same per-check lines phm imessage doctor prints, with fix hints on non-ok states', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // automation_messages stays 'unknown' (no send attempted) — a state that earns a fix hint.
    expect(await cmdFleetImessageDoctor([], { cfg: () => cfg(true), build: realBuild() })).toBe(0);
    const output = log.mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('iMessage intake readiness (local evidence only; never delivery proof)');
    for (const id of CHECK_IDS) expect(output).toContain(`${id}: `);
    expect(output).toContain('automation_messages: unknown');
    expect(output).toContain('fix:');
    expect(output).not.toContain('fake-private-handle');
  });

  it('exits 1 on a failing check and keeps the honest state in the report', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    // No handle configured: config_handle reports not_set, doctor.ok stays false.
    expect(await cmdFleetImessageDoctor(['--json'], { cfg: () => ({ comms: { enabled: true } }) as AshlrConfig, build: realBuild() })).toBe(1);
    const report = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(report.sourceState).toBe('ok');
    expect(report.doctor.ok).toBe(false);
    expect(report.doctor.checks.find((c: { id: string }) => c.id === 'config_handle').state).toBe('not_set');
  });

  it('degrades a throwing builder to sourceState unavailable with null doctor evidence — never raw error text', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const build = async () => { throw new Error('fake-private-handle'); };
    expect(await cmdFleetImessageDoctor(['--json'], { cfg: () => cfg(true), build })).toBe(1);
    const report = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(report.sourceState).toBe('unavailable');
    expect(report.doctor).toBeNull();
    expect(report.coverage).toBe('local-evidence-only-permission-readiness-never-delivery-proof');
    expect(String(log.mock.calls[0]?.[0])).not.toContain('fake-private-handle');
    log.mockClear();
    expect(await cmdFleetImessageDoctor([], { cfg: () => cfg(true), build })).toBe(1);
    expect(log.mock.calls.map(call => String(call[0])).join('\n')).toContain('unavailable');
  });

  it('prints usage on --help and refuses every token but --json with exit 2', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const spy = { cfg: () => cfg(true), build: realBuild() };
    expect(await cmdFleetImessageDoctor(['--help'], spy)).toBe(0);
    expect(String(log.mock.calls[0]?.[0])).toContain('Usage: ashlr fleet imessage-doctor');
    for (const args of [['--json', '--json'], ['--bogus'], ['positional'], ['--json', '--bogus'], ['--root', '/tmp']]) {
      log.mockClear(); error.mockClear();
      expect(await cmdFleetImessageDoctor(args, spy)).toBe(2);
      if (args.includes('--json')) {
        const envelope = JSON.parse(String(log.mock.calls[0]?.[0]));
        expect(envelope).toMatchObject({ schemaVersion: 1, command: 'imessage-doctor', readOnly: true });
        expect(envelope.error.code).toBe('usage');
      }
      expect(error.mock.calls.map(call => String(call[0])).join('')).toContain('Usage: ashlr fleet imessage-doctor');
    }
  });

  it('dispatches the registered command through the fleet surface', async () => {
    expect(resolveFleetSubcommand('imessage-doctor')?.exportName).toBe('cmdFleetImessageDoctor');
    expect(Object.hasOwn(FLEET_SUBCOMMAND_LOADERS, 'imessage-doctor')).toBe(true);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await cmdFleet(['imessage-doctor', '--bogus'])).toBe(2);
    expect(error.mock.calls.map(call => String(call[0])).join('')).toContain('Usage: ashlr fleet imessage-doctor');
  });
});
