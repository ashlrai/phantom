import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetHealthAge } from '../src/cli/fleet-health-age.js';
import { readGuardianServiceHealth } from '../src/core/fleet/health-age.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

describe('fleet health-age', () => {
  let runsDir: string;
  const now = () => new Date(2026, 10, 3, 12, 0, 0).getTime();
  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), 'health-age-'));
    mkdirSync(join(runsDir, 'supervisor'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(runsDir, { recursive: true, force: true }); });
  it.each([
    ['2026-11-03 11:59:00', 'fresh', 60, 0],
    ['2026-11-03 11:30:00', 'fresh', 1800, 0],
    ['2026-11-03 11:29:59', 'stale', 1801, 1],
    ['2026-11-03 12:01:00', 'future timestamp', -60, 1],
    ['2026-02-30 11:59:00', 'malformed timestamp', null, 1],
    ['bad', 'malformed timestamp', null, 1],
  ])('reports %s as %s', async (stamp, status, ageSeconds, exit) => {
    const file = join(runsDir, 'supervisor/status-main-guardian.md');
    const text = `# Main guardian status (${stamp})\n`;
    writeFileSync(file, text);
    expect(await cmdFleetHealthAge(['--json'], { runsDir, now })).toBe(exit);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({
      v: 1, readOnly: true, status, ageSeconds, maxAgeSeconds: 1800,
    });
    expect(readFileSync(file, 'utf8')).toBe(text);
  });
  it.each([false, true])('reports absent evidence (file present: %s)', async present => {
    if (present) writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# No timestamp\n');
    expect(await cmdFleetHealthAge(['--json'], { runsDir, now })).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({
      status: present ? 'missing timestamp' : 'missing file', statusAt: null, ageSeconds: null,
    });
  });
  it('prints plain words and rejects invalid arguments', async () => {
    expect(await cmdFleetHealthAge([], { runsDir, now })).toBe(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Guardian status: missing file; age: unknown'));
    expect(await cmdFleetHealthAge(['--unknown'], { runsDir, now })).toBe(2);
    expect(await cmdFleetHealthAge(['--json', '--json'], { runsDir, now })).toBe(2);
    expect(await cmdFleetHealthAge(['--help'], { runsDir, now })).toBe(0);
  });
  it('registers the typed CLI handler', async () => {
    expect((await FLEET_SUBCOMMAND_LOADERS['health-age']!()).cmdFleetHealthAge).toBe(cmdFleetHealthAge);
  });
  it('reports an unreadable source without guessing its age', async () => {
    mkdirSync(join(runsDir, 'supervisor/status-main-guardian.md'));
    expect(await cmdFleetHealthAge(['--json'], { runsDir, now })).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0])).toMatchObject({
      status: 'unreadable file', statusAt: null, ageSeconds: null,
    });
  });
  it.each([
    [true, 'last exit code = 0', 'loaded', 0],
    [true, 'last exit code = 42', 'loaded', 42],
    [true, 'last exit code = -9', 'loaded', -9],
    [true, 'last exit code = 999999999999999999999999', 'loaded', null],
    [true, 'no exit recorded', 'loaded', null],
    [false, 'Could not find service', 'not-loaded', null],
    [false, 'permission denied', 'unknown', null],
  ])('classifies launchd evidence without exposing it (#%#)', async (ok, output, state, code) => {
    const probe = vi.fn().mockResolvedValue({ ok, output });
    const service = await readGuardianServiceHealth({ platform: 'darwin', uid: 123, probe });
    expect(probe).toHaveBeenCalledWith('gui/123/ai.ashlr.main-guardian');
    expect(service).toMatchObject({ state, lastExitCode: code });
    expect(JSON.stringify(service)).not.toContain(output);
  });
  it('combines fresh status and service evidence into a health verdict', async () => {
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    for (const [state, lastExitCode, exit] of [['loaded', 0, 0], ['loaded', 1, 1], ['loaded', null, 1], ['not-loaded', null, 1], ['unknown', null, 1]] as const) {
      const service = vi.fn().mockResolvedValue({ state, lastExitCode, diagnostic: 'Check service.' });
      expect(await cmdFleetHealthAge(['--service', '--json'], { runsDir, now, service })).toBe(exit);
      expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0])).toMatchObject({ status: 'fresh', service: { state, lastExitCode } });
    }
    const service = vi.fn().mockResolvedValue({ state: 'loaded', lastExitCode: 0, diagnostic: 'OK' });
    expect(await cmdFleetHealthAge(['--service'], { runsDir, now: () => now() + 3600_000, service })).toBe(1);
  });
  it('reports recent log errors and uncertain evidence without exposing contents', async () => {
    mkdirSync(join(runsDir, 'guardian'));
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    const log = join(runsDir, 'guardian/guardian.log');
    const fixture = [
      '2026-11-03 11:00:00 ERROR private detail',
      '2026-11-01 11:00:00 failed old',
      '2026-11-03 12:01:00 failure future',
      'error without a timestamp',
      '2026-11-03 11:59:00 normal',
    ].join('\n');
    writeFileSync(log, fixture);
    expect(await cmdFleetHealthAge(['--log', '--json'], { runsDir, now })).toBe(1);
    const output = vi.mocked(console.log).mock.lastCall![0] as string;
    expect(JSON.parse(output).log).toEqual({ source: 'healthy', windowSeconds: 86400, recentErrors: 1, unparseableErrors: 2 });
    expect(output).not.toContain('private detail');
    expect(readFileSync(log, 'utf8')).toBe(fixture);
    writeFileSync(log, '2026-11-03 11:59:00 normal\n');
    expect(await cmdFleetHealthAge(['--log', '--json'], { runsDir, now })).toBe(0);
    rmSync(log);
    expect(await cmdFleetHealthAge(['--log', '--json'], { runsDir, now })).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).log).toMatchObject({ source: 'missing', recentErrors: null });
    mkdirSync(log);
    expect(await cmdFleetHealthAge(['--log', '--json'], { runsDir, now })).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).log.source).toBe('degraded');
  });
  it('reports unsupported systems and failed probes as unknown', async () => {
    expect((await readGuardianServiceHealth({ platform: 'linux' })).state).toBe('unknown');
    expect((await readGuardianServiceHealth({ platform: 'darwin', uid: 1, probe: async () => { throw new Error('private'); } })).state).toBe('unknown');
  });
  it.each([
    ['Traceback (most recent call last):', 0, 1],
    ['ModuleNotFoundError: private-detail', 0, 1],
    ['  subprocess.TimeoutExpired: private-detail', 0, 1],
    ['2026-11-03 11:59:00 PermissionError: private-detail', 1, 0],
    ['[2026-11-03 11:59:00] RuntimeError: private-detail', 1, 0],
    ['2026-11-01 11:59:00 ImportError: private-detail', 0, 0],
    ['2026-11-03 12:01:00 ValueError: private-detail', 0, 1],
    ['2026-11-03 11:59:00 ModuleNotFoundError handler installed', 0, 0],
    ['2026-11-03 11:59:00 Traceback reporting enabled', 0, 0],
  ])('diagnoses Python crash evidence without leaking it (#%#)', async (line, recentErrors, unparseableErrors) => {
    mkdirSync(join(runsDir, 'guardian'));
    mkdirSync(join(runsDir, 'queue'));
    const queue = join(runsDir, 'queue/ready.tsv');
    writeFileSync(queue, 'existing guardian repair\n');
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    const log = join(runsDir, 'guardian/guardian.log');
    writeFileSync(log, `${line}\n`);
    const service = vi.fn().mockResolvedValue({ state: 'loaded', lastExitCode: 0, diagnostic: 'OK' });
    const healthy = recentErrors + unparseableErrors === 0;
    expect(await cmdFleetHealthAge(['--diagnose', '--json'], { runsDir, now, service })).toBe(healthy ? 0 : 1);
    const output = vi.mocked(console.log).mock.lastCall![0] as string;
    expect(JSON.parse(output)).toMatchObject({ log: { recentErrors, unparseableErrors }, diagnosis: { healthy } });
    expect(output).not.toContain('private-detail');
    expect(readFileSync(log, 'utf8')).toBe(`${line}\n`);
    expect(readFileSync(queue, 'utf8')).toBe('existing guardian repair\n');
  });
  it('reports a signal exit as unhealthy without creating repair jobs', async () => {
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    const service = () => readGuardianServiceHealth({ platform: 'darwin', uid: 123,
      probe: async () => ({ ok: true, output: 'last exit code = -9' }) });
    expect(await cmdFleetHealthAge(['--service', '--json'], { runsDir, now, service })).toBe(1);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0])).toMatchObject({ service: { lastExitCode: -9, diagnostic: expect.stringContaining('error') } });
    expect(() => readFileSync(join(runsDir, 'queue', 'ready.tsv'))).toThrow();
  });
  it('--diagnose lists one repair per problem across status, service and log', async () => {
    mkdirSync(join(runsDir, 'guardian'));
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 10:00:00)\n');
    writeFileSync(join(runsDir, 'guardian/guardian.log'), '2026-11-03 11:00:00 ERROR secret-detail\n');
    const service = vi.fn().mockResolvedValue({ state: 'not-loaded', lastExitCode: null, diagnostic: 'x' });
    expect(await cmdFleetHealthAge(['--diagnose', '--json'], { runsDir, now, service })).toBe(1);
    const output = vi.mocked(console.log).mock.lastCall![0] as string;
    const { diagnosis } = JSON.parse(output);
    expect(diagnosis.healthy).toBe(false);
    expect(diagnosis.problems.map((p: { kind: string }) => p.kind)).toEqual(['status', 'service', 'log']);
    expect(diagnosis.problems.every((p: { repair: string }) => p.repair.length > 0)).toBe(true);
    expect(output).not.toContain('secret-detail');
    expect(await cmdFleetHealthAge(['--diagnose'], { runsDir, now, service })).toBe(1);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain('Repairs:');
  });
  it('--diagnose reports healthy with no problems', async () => {
    mkdirSync(join(runsDir, 'guardian'));
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    writeFileSync(join(runsDir, 'guardian/guardian.log'), '2026-11-03 11:59:00 normal\n');
    const service = vi.fn().mockResolvedValue({ state: 'loaded', lastExitCode: 0, diagnostic: 'OK' });
    expect(await cmdFleetHealthAge(['--diagnose', '--json'], { runsDir, now, service })).toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall![0]).diagnosis).toEqual({ state: 'healthy', healthy: true, problems: [] });
  });
  it('--diagnose flags a nonzero last exit and a missing log', async () => {
    writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), '# Main guardian status (2026-11-03 11:59:00)\n');
    const service = vi.fn().mockResolvedValue({ state: 'loaded', lastExitCode: 78, diagnostic: 'x' });
    expect(await cmdFleetHealthAge(['--diagnose', '--json'], { runsDir, now, service })).toBe(1);
    const { problems } = JSON.parse(vi.mocked(console.log).mock.lastCall![0]).diagnosis;
    expect(problems.map((p: { problem: string }) => p.problem)).toEqual(['Last exit code was 78.', 'Guardian log is missing.']);
  });
});

describe('fleet health-age --recover', () => {
  const now = () => new Date(2026, 10, 3, 12, 0, 0).getTime();
  let home: string, runsDir: string;
  const loaded = (lastExitCode: number | null) => async () => ({ state: 'loaded' as const, lastExitCode, diagnostic: '' });
  const write = (stamp: string) => writeFileSync(join(runsDir, 'supervisor/status-main-guardian.md'), `# Main guardian status (${stamp})\n`);
  const out = () => JSON.parse(vi.mocked(console.log).mock.calls[0]![0]);
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'recover-home-'));
    runsDir = join(home, '.ashlr-runs');
    for (const d of ['supervisor', 'guardian', 'queue']) mkdirSync(join(runsDir, d), { recursive: true });
    writeFileSync(join(runsDir, 'guardian/guardian.log'), '');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); rmSync(home, { recursive: true, force: true }); });
  const base = (launchctl: (a: string[]) => Promise<{ ok: boolean }>, service = loaded(0)) =>
    ({ runsDir, home, now, uid: 501, platform: 'darwin' as const, service, launchctl });

  it('does nothing when healthy', async () => {
    write('2026-11-03 11:59:00');
    const run = vi.fn(async () => ({ ok: true }));
    expect(await cmdFleetHealthAge(['--recover', '--json'], base(run))).toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(out().recovery).toMatchObject({ attempted: false, action: 'none', ok: true });
  });
  it('kickstarts a stale loaded service', async () => {
    write('2026-11-03 10:00:00');
    const run = vi.fn(async () => ({ ok: true }));
    expect(await cmdFleetHealthAge(['--recover', '--json'], base(run))).toBe(1);
    expect(run).toHaveBeenCalledWith(['kickstart', '-k', 'gui/501/ai.ashlr.main-guardian']);
    expect(out().recovery).toMatchObject({ attempted: true, action: 'kickstart', ok: true });
  });
  it('reports a failed recovery', async () => {
    write('2026-11-03 10:00:00');
    expect(await cmdFleetHealthAge(['--recover', '--json'], base(async () => ({ ok: false })))).toBe(1);
    expect(out().recovery).toMatchObject({ attempted: true, action: 'kickstart', ok: false });
  });
  it('bootstraps an unloaded service only when the plist is installed', async () => {
    write('2026-11-03 11:59:00');
    const unloaded = async () => ({ state: 'not-loaded' as const, lastExitCode: null, diagnostic: '' });
    const run = vi.fn(async () => ({ ok: true }));
    await cmdFleetHealthAge(['--recover', '--json'], base(run, unloaded));
    expect(run).not.toHaveBeenCalled();
    expect(out().recovery).toMatchObject({ attempted: false, ok: false });
    vi.mocked(console.log).mockClear();
    const plist = join(home, 'Library/LaunchAgents/ai.ashlr.main-guardian.plist');
    mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
    writeFileSync(plist, '');
    await cmdFleetHealthAge(['--recover', '--json'], base(run, unloaded));
    expect(run).toHaveBeenCalledWith(['bootstrap', 'gui/501', plist]);
    expect(out().recovery).toMatchObject({ attempted: true, action: 'bootstrap', ok: true });
  });
  it('respects the kill switch and unknown evidence', async () => {
    write('2026-11-03 10:00:00');
    writeFileSync(join(runsDir, 'queue/MAIN_GUARDIAN_OFF'), '');
    const run = vi.fn(async () => ({ ok: true }));
    await cmdFleetHealthAge(['--recover', '--json'], base(run));
    expect(run).not.toHaveBeenCalled();
    expect(out().recovery.reason).toContain('kill switch');
    rmSync(join(runsDir, 'queue/MAIN_GUARDIAN_OFF'));
    write('2026-11-03 11:59:00');
    vi.mocked(console.log).mockClear();
    await cmdFleetHealthAge(['--recover', '--json'], base(run, async () => ({ state: 'unknown' as const, lastExitCode: null, diagnostic: '' })));
    expect(run).not.toHaveBeenCalled();
    expect(out().recovery).toMatchObject({ attempted: false, action: 'none' });
  });
});
