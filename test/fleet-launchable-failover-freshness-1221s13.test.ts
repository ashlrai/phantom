import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cmdFleetLaunchable } from '../src/cli/fleet-launchable.js';

// Preserve the real planner's timestamp evaluation while supplying historical
// failover rows, including rows a future planner may retain on stale status.
const fixture = vi.hoisted(() => ({ jobs: [] as Array<{
  job: string; lane: string; tier: string; reasons: string[];
  alternatives: Array<{ lane: string; free: number }>;
}> | null }));
vi.mock('../src/core/fleet/launchable.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/fleet/launchable.js')>();
  return {
    ...actual,
    planLaunchable: async (...args: Parameters<typeof actual.planLaunchable>) => ({
      ...await actual.planLaunchable(...args), failover: fixture.jobs,
    }),
  };
});

const now = Date.parse('2026-12-21T18:00:00.000Z');
const blocked = [{ job: 'RQ-ONE', lane: 'alpha', tier: 'work', reasons: ['held'],
  alternatives: [{ lane: 'beta', free: 1 }] }];
let root: string;
let log: ReturnType<typeof vi.spyOn>;
const original = process.env.ASHLR_RUNS_DIR;

beforeEach(() => {
  vi.useFakeTimers().setSystemTime(now);
  root = mkdtempSync(join(tmpdir(), 'failover-freshness-'));
  mkdirSync(join(root, 'queue'));
  process.env.ASHLR_RUNS_DIR = root;
  writeFileSync(join(root, 'queue', 'ready.tsv'), '');
  writeFileSync(join(root, 'queue', 'slots.json'), '{}');
  log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  fixture.jobs = [];
});
afterEach(() => {
  if (original === undefined) delete process.env.ASHLR_RUNS_DIR;
  else process.env.ASHLR_RUNS_DIR = original;
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});
function status(tick: string | undefined) {
  writeFileSync(join(root, 'queue', 'status.json'), JSON.stringify({
    schema: 'dispatchd.status.v1', last_tick: tick,
    lanes: { alpha: { running: 0, target: 1 }, beta: { running: 0, target: 1 } },
  }));
}
const output = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));

describe('fleet launchable failover freshness', () => {
  it.each([
    ['stale with alternatives', new Date(now - 180_000).toISOString(), blocked],
    ['stale without alternatives', new Date(now - 180_000).toISOString(), [{ ...blocked[0]!, alternatives: [] }]],
    ['stale with no blocked jobs', new Date(now - 180_000).toISOString(), []],
    ['missing tick', undefined, blocked],
    ['future tick', new Date(now + 180_000).toISOString(), blocked],
  ])('refuses a current verdict for %s and retains diagnostics', async (_name, tick, jobs) => {
    status(tick);
    fixture.jobs = jobs;
    expect(await cmdFleetLaunchable(['--failover', '--json'])).toBe(2);
    expect(output()).toMatchObject({ statusAsOf: tick ?? null, statusFresh: false, failover: jobs });
    log.mockClear();
    expect(await cmdFleetLaunchable(['--failover'])).toBe(2);
    expect(log.mock.calls.flat().join('\n')).toMatch(/historical.*current verdict is unknown/i);
  });

  it('keeps the freshness refusal when a lane is selected', async () => {
    const tick = new Date(now - 180_000).toISOString();
    status(tick);
    fixture.jobs = blocked;
    expect(await cmdFleetLaunchable(['--failover', '--lane', 'alpha', '--json'])).toBe(2);
    expect(output()).toMatchObject({ statusAsOf: tick, statusFresh: false,
      selection: { lane: 'alpha' }, lanes: [{ lane: 'alpha' }], failover: blocked });
  });

  it.each([
    ['no blocked jobs', [], 0], ['blocked jobs', blocked, 1], ['unmeasured failover', null, 2],
  ])('returns the existing fresh verdict for %s', async (_name, jobs, code) => {
    const tick = new Date(now).toISOString();
    status(tick);
    fixture.jobs = jobs;
    expect(await cmdFleetLaunchable(['--failover', '--json'])).toBe(code);
    expect(output()).toMatchObject({ statusAsOf: tick, statusFresh: true, failover: jobs });
  });
});
