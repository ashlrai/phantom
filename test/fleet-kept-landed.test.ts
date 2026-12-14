import { afterEach, expect, it, vi } from 'vitest';
import { cmdFleetKeptLanded, type FleetKeptLandedDeps } from '../src/cli/fleet-kept-landed.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';
import type { KeptLandedReport } from '../src/core/fleet/kept-landed.js';

const out = () => vi.spyOn(console, 'log').mockImplementation(() => undefined);
const err = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

function report(overrides: Partial<KeptLandedReport> = {}): KeptLandedReport {
  return {
    schema: 'fleet.kept-landed.v1', readOnly: true,
    limitation: 'Tracked edits only',
    worktrees: [{
      job: 'RQ-A', ageHours: 240.4, filesChanged: 2, linesChanged: 15, base: 'a'.repeat(40),
      evidence: 'patch-id', landed: 'yes', bytes: 420_000_000, sizeComplete: true,
    }],
    skipped: 3,
    summary: '1 kept worktrees, 0.4 GB: 1 already landed, 0 partly, 0 not landed, 0 unknown; 3 skipped',
    ...overrides,
  };
}

function deps(reportValue = report()): { deps: FleetKeptLandedDeps; seen: { options?: Record<string, unknown> } } {
  const seen: { options?: Record<string, unknown> } = {};
  return {
    seen,
    deps: {
      wtRoot: '/tmp/wt', runsRoot: '/tmp/runs', now: 1_700_000_000_000,
      read: async options => { seen.options = options as Record<string, unknown>; return reportValue; },
    },
  };
}

it('is registered as a fleet subcommand', () => {
  expect('kept-landed' in FLEET_SUBCOMMAND_LOADERS).toBe(true);
});

it('prints --json output from the report and forwards scan options', async () => {
  const { deps: d, seen } = deps();
  const log = out();
  expect(await cmdFleetKeptLanded(['--json', '--older-than', '48'], d)).toBe(0);
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toMatchObject({ schema: 'fleet.kept-landed.v1' });
  expect(seen.options).toMatchObject({ wtRoot: '/tmp/wt', runsRoot: '/tmp/runs', olderThanHours: 48, now: 1_700_000_000_000 });
});

it('honors ASHLR_WT_DIR and ASHLR_RUNS_DIR when no explicit roots are given', async () => {
  vi.stubEnv('ASHLR_WT_DIR', '/env/wt');
  vi.stubEnv('ASHLR_RUNS_DIR', '/env/runs');
  const { deps: d, seen } = deps();
  delete d.wtRoot; delete d.runsRoot;
  out();
  expect(await cmdFleetKeptLanded([], d)).toBe(0);
  expect(seen.options).toMatchObject({ wtRoot: '/env/wt', runsRoot: '/env/runs' });
});

it('prefers explicit roots over the environment', async () => {
  vi.stubEnv('ASHLR_WT_DIR', '/env/wt');
  const { deps: d, seen } = deps();
  out();
  expect(await cmdFleetKeptLanded([], d)).toBe(0);
  expect(seen.options).toMatchObject({ wtRoot: '/tmp/wt' });
});

it('prints one plain-words line per worktree with unknowns preserved', async () => {
  const { deps: d } = deps(report({
    worktrees: [{
      job: 'RQ-B', ageHours: null, filesChanged: null, linesChanged: null, base: null,
      evidence: 'unknown', landed: 'unknown', bytes: 0, sizeComplete: false,
    }],
    summary: '1 kept worktrees, 0.0 GB (partial size): 0 already landed, 0 partly, 0 not landed, 1 unknown; 0 skipped',
  }));
  const log = out();
  expect(await cmdFleetKeptLanded([], d)).toBe(0);
  expect(log).toHaveBeenCalledWith([
    'RQ-B: landed unknown; evidence unknown; files unknown; lines unknown; unknown age; 0.00 GB (partial size)',
    '1 kept worktrees, 0.0 GB (partial size): 0 already landed, 0 partly, 0 not landed, 1 unknown; 0 skipped',
  ].join('\n'));
});

it('returns 1 when the worktree root cannot be read', async () => {
  const { deps: d } = deps();
  d.read = async () => { throw new Error('Worktree root unavailable'); };
  err();
  const log = out();
  expect(await cmdFleetKeptLanded(['--json'], d)).toBe(1);
  // --json failure answers with the typed envelope — a fixed reason, never
  // the thrown error's text; text mode still prints nothing to stdout.
  expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({
    schema: 'fleet.kept-landed.v1', readOnly: true, error: 'unable to scan kept worktrees',
  });
  log.mockClear();
  expect(await cmdFleetKeptLanded([], d)).toBe(1);
  expect(log).not.toHaveBeenCalled();
});

it('rejects bad arguments without reading', async () => {
  const { deps: d, seen } = deps();
  err();
  for (const args of [['--wat'], ['--older-than'], ['--older-than', 'abc'], ['--older-than', '-2'], ['--json', 'extra']]) {
    expect(await cmdFleetKeptLanded(args, d)).toBe(2);
  }
  expect(seen.options).toBeUndefined();
  out();
  expect(await cmdFleetKeptLanded(['--help'], d)).toBe(0);
  expect(await cmdFleetKeptLanded(['-h'], d)).toBe(0);
  expect(seen.options).toBeUndefined();
});
