import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetOrchestrationRead } from '../src/cli/fleet-orchestration-read.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import { resolveFleetSubcommand } from '../src/cli/fleet-subcommand-resolve.js';
import { specialistRosterDirectory } from '../src/core/fleet/roster.js';

/**
 * `ashlr fleet orchestration-read`: the fleet-CLI spelling of the leader
 * orchestration journal read — the same `readOrchestrationJournal`
 * projection `fleet_orchestration_read` and the improve lane's
 * orchestration backlog serve, so the surfaces can never disagree. The
 * roster directory stays server-owned (`~/.ashlr-runs/queue/specialists`
 * under the process home) — there is no `--root`/`--dir`/`--home` or clock
 * retarget. Hermetic: HOME/ASHLR_HOME are stubbed per test into a mkdtemp
 * root; the journal is written as `orchestration.json` inside the resolved
 * specialist roster directory — the same verified-store layout
 * `fleet_orchestration_read` reads.
 */

let home: string;
let journalPath: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'fleet-orchestration-read-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('ASHLR_HOME', join(home, '.ashlr'));
  const directory = specialistRosterDirectory();
  expect(directory).toBe(join(home, '.ashlr-runs', 'queue', 'specialists'));
  mkdirSync(directory, { recursive: true });
  journalPath = join(directory, 'orchestration.json');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const output = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const errors = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
const lastJson = (log: ReturnType<typeof output>): any =>
  JSON.parse(String(log.mock.calls.at(-1)?.[0]));

function receipt(day: number, status: 'reserved' | 'admitted' | 'complete', job = 'RQ-FAKE-1') {
  return {
    key: String(day).repeat(64), job, lane: 'fixture-lane', specialist: `fixture-specialist-${day}`,
    assignedAt: `2026-11-0${day}T00:00:00.000Z`, status,
    ...(status === 'admitted' ? { delivery: 'posted', slack: 'sent' } : {}),
  };
}
function seed() {
  writeFileSync(journalPath, JSON.stringify({ version: 1, receipts: [
    receipt(1, 'reserved'), receipt(3, 'complete', 'RQ-FAKE-2'), receipt(2, 'admitted'), receipt(4, 'reserved'),
  ] }));
}

describe('fleet orchestration-read', () => {
  it('is registered under the fleet naming convention', () => {
    expect(resolveFleetSubcommand('orchestration-read')).toEqual({
      module: './fleet-orchestration-read.js', exportName: 'cmdFleetOrchestrationRead' });
    expect(FLEET_SUBCOMMAND_LOADERS['orchestration-read']).toBeTypeOf('function');
  });

  it('prints usage and exits 0 on --help without touching the store', async () => {
    const log = output();
    expect(await cmdFleetOrchestrationRead(['--help'])).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet orchestration-read');
  });

  it('answers an honest verified-empty read when the journal is missing', async () => {
    const log = output();
    expect(await cmdFleetOrchestrationRead(['--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({
      schemaVersion: 1, authority: 'none', source: 'missing', total: 0, truncated: false,
      counts: { reserved: 0, admitted: 0, complete: 0 }, unresolved: [], receipts: [] });
  });

  it('serves receipts newest assignedAt first with global counts and unresolved reservations', async () => {
    seed();
    const before = readFileSync(journalPath);
    const log = output();
    expect(await cmdFleetOrchestrationRead(['--json'])).toBe(0);
    const result = lastJson(log);
    expect(result).toMatchObject({ schemaVersion: 1, authority: 'none', source: 'ok',
      total: 4, truncated: false, counts: { reserved: 2, admitted: 1, complete: 1 } });
    expect(result.receipts.map((r: { assignedAt: string }) => r.assignedAt))
      .toEqual(['2026-11-04T00:00:00.000Z', '2026-11-03T00:00:00.000Z', '2026-11-02T00:00:00.000Z', '2026-11-01T00:00:00.000Z']);
    expect(result.unresolved).toEqual([4, 1].map(day => ({
      job: 'RQ-FAKE-1', specialist: `fixture-specialist-${day}`, assignedAt: `2026-11-0${day}T00:00:00.000Z` })));
    expect(readFileSync(journalPath)).toEqual(before);
  });

  it('applies the shared status, job and limit filters without narrowing counts or unresolved', async () => {
    seed();
    const log = output();
    const read = async (argv: string[]) => {
      expect(await cmdFleetOrchestrationRead([...argv, '--json'])).toBe(0);
      return lastJson(log);
    };
    const all = await read([]);
    for (const status of ['reserved', 'admitted', 'complete'] as const) {
      const filtered = await read(['--status', status]);
      expect(filtered.receipts).toEqual(all.receipts.filter((r: { status: string }) => r.status === status));
      expect(filtered.counts).toEqual(all.counts);
      expect(filtered.unresolved).toEqual(all.unresolved);
    }
    expect((await read(['--job', 'RQ-FAKE-2'])).receipts).toHaveLength(1);
    expect((await read(['--job', 'RQ-FAKE-2'])).receipts[0]).toMatchObject({ job: 'RQ-FAKE-2', status: 'complete' });
    expect((await read(['--job', 'RQ-ABSENT']))).toMatchObject({ total: 0, truncated: false, receipts: [] });
    const capped = await read(['--limit', '1']);
    expect(capped).toMatchObject({ total: 4, truncated: true });
    expect(capped.receipts).toHaveLength(1);
    expect(capped.unresolved).toEqual(all.unresolved);
  });

  it('prints pretty JSON without --json', async () => {
    seed();
    const log = output();
    expect(await cmdFleetOrchestrationRead([])).toBe(0);
    const printed = String(log.mock.calls.at(-1)?.[0]);
    expect(printed).toContain('\n  "schemaVersion": 1');
    expect(JSON.parse(printed)).toMatchObject({ source: 'ok', total: 4 });
  });

  it.each(['{bad-json', '{"version":2,"receipts":[]}', '{"version":1,"receipts":[{}]}'])(
    'reports unavailable for a corrupt journal, never an invented empty page: %s', async body => {
      writeFileSync(journalPath, body);
      const log = output();
      const err = errors();
      expect(await cmdFleetOrchestrationRead(['--json'])).toBe(1);
      expect(lastJson(log)).toMatchObject({ schemaVersion: 1, command: 'orchestration-read',
        readOnly: true, error: { code: 'unavailable' } });
      expect(String(err.mock.calls.at(-1)?.[0])).toContain('unavailable');
      expect(readFileSync(journalPath, 'utf8')).toBe(body);
    });

  it.each([
    [['--status', 'bogus']], [['--status']], [['--job']], [['--job', 'x'.repeat(65)]],
    [['--limit', '0']], [['--limit', '101']], [['--limit', '1.5']], [['--limit', 'abc']],
    [['--limit']], [['--root', '/tmp']], [['--dir', '/tmp']], [['stray']],
    [['--status', 'reserved', '--status', 'admitted']], [['--json', '--json']],
  ])('rejects invalid arguments as usage before any store read: %j', async (argv) => {
    const log = output();
    const err = errors();
    expect(await cmdFleetOrchestrationRead(argv)).toBe(2);
    if (argv.includes('--json')) {
      expect(lastJson(log)).toMatchObject({ command: 'orchestration-read', error: { code: 'usage' } });
    } else {
      expect(log).not.toHaveBeenCalled();
    }
    expect(String(err.mock.calls.at(-1)?.[0])).toContain('Usage: ashlr fleet orchestration-read');
  });
});
