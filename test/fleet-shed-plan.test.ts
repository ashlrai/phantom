import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { planFleetShed } from '../src/core/fleet/shed-plan.js';
import { cmdFleetShedPlan } from '../src/cli/fleet-shed-plan.js';
import { FLEET_SUBCOMMAND_LOADERS } from '../src/cli/fleet-subcommand-registry.js';

const now = Date.parse('2026-11-26T12:00:00Z');
const lastTick = new Date(now).toISOString();
const fixture = { last_tick: lastTick, mem_free_pct: 21, swap_gb: 2, lanes: { 'codex-local': { running: 9 }, 'codex-personal': { running: 0 } }, rollup_24h: { by_lane: { 'codex-local': { merged: 4 }, 'codex-personal': { merged: 478 } } } };

describe('fleet shed plan', () => {
  it('sheds local first and keeps the idle cloud lane admitting', () => {
    const plan = planFleetShed(fixture, now);
    expect(plan.pressure).toBe('high');
    expect(plan.lanes).toMatchObject([{ lane: 'codex-local', recommendation: 'shed', merged: 4, ramGb: null, mergedPerGb: null }, { lane: 'codex-personal', recommendation: 'keep', merged: 478, running: 0 }]);
    expect(plan.nextAction).toContain('Reduce codex-local admission first');
  });
  it('prioritizes an active oMLX lane over an active cloud lane', () => {
    const plan = planFleetShed({ ...fixture, lanes: { omlx: { running: 1 }, claude: { running: 2 } } }, now);
    expect(plan.lanes).toMatchObject([
      { lane: 'omlx', kind: 'local', recommendation: 'shed' },
      { lane: 'claude', kind: 'cloud', recommendation: 'keep' },
    ]);
  });
  it('orders measured efficiency within a kind and keeps missing data unknown', () => {
    const plan = planFleetShed({ last_tick: lastTick, mem_free_pct: 30, lanes: { 'a-local': { running: 1, ram_gb: 2 }, 'b-local': { running: 1, ram_gb: 4 }, 'c-local': { running: 1 } }, rollup_24h: { by_lane: { 'a-local': { merged: 4 }, 'b-local': { merged: 4 } } } }, now);
    expect(plan.lanes.map(lane => lane.lane)).toEqual(['b-local', 'a-local', 'c-local']);
    expect(plan.lanes[2]?.mergedPerGb).toBeNull();
    expect(planFleetShed({ last_tick: lastTick, lanes: { 'codex-local': { running: 1 } } }, now).lanes[0]?.recommendation).toBe('unknown');
    expect(planFleetShed({ ...fixture, mem_free_pct: 31 }, now).lanes[0]?.recommendation).toBe('keep');
  });
  it('orders unmeasured lanes by running count before the lane-name tie-break', () => {
    const plan = planFleetShed({ last_tick: lastTick, mem_free_pct: 21,
      lanes: { 'a-local': { running: 2 }, 'b-local': { running: 9 }, 'c-local': { running: 5 } },
      rollup_24h: { by_lane: {} } }, now);
    // Alphabetical order would shed a-local first; the measured running count
    // puts the busiest lane ahead, and under high pressure it is the candidate.
    expect(plan.lanes.map(lane => lane.lane)).toEqual(['b-local', 'c-local', 'a-local']);
    expect(plan.lanes[0]).toMatchObject({ lane: 'b-local', recommendation: 'shed', mergedPerGb: null });
    expect(plan.nextAction).toContain('Reduce b-local admission first');
    expect(plan.gaps.join(' ')).toContain('running count');
  });
  it('keeps measured merged-per-GB primary and breaks its ties by running count', () => {
    const plan = planFleetShed({ last_tick: lastTick, mem_free_pct: 21,
      lanes: { 'a-local': { running: 1, ram_gb: 4 }, 'b-local': { running: 7, ram_gb: 2 } },
      rollup_24h: { by_lane: { 'a-local': { merged: 8 }, 'b-local': { merged: 4 } } } }, now);
    // Both lanes measure 2 merges/GiB; the busier one sheds first.
    expect(plan.lanes.map(lane => lane.mergedPerGb)).toEqual([2, 2]);
    expect(plan.lanes.map(lane => lane.lane)).toEqual(['b-local', 'a-local']);
    // Measured efficiency still wins over running count: a-local's 1
    // merge/GiB sheds before b-local's 2 even though b-local runs more jobs.
    expect(planFleetShed({ last_tick: lastTick, mem_free_pct: 21,
      lanes: { 'a-local': { running: 1, ram_gb: 4 }, 'b-local': { running: 9, ram_gb: 2 } },
      rollup_24h: { by_lane: { 'a-local': { merged: 4 }, 'b-local': { merged: 4 } } } }, now).lanes.map(lane => lane.lane))
      .toEqual(['a-local', 'b-local']);
  });
  it('sorts an unmeasured running count after a measured zero', () => {
    const plan = planFleetShed({ last_tick: lastTick, mem_free_pct: 30,
      lanes: { 'a-local': { running: null }, 'b-local': { running: 0 }, 'c-local': { running: 3 } },
      rollup_24h: { by_lane: {} } }, now);
    expect(plan.lanes.map(lane => lane.lane)).toEqual(['c-local', 'b-local', 'a-local']);
  });
  it.each([
    { held: true, target: 9, effective_target: 9 },
    { held: false, target: 9, effective_target: 0 },
    { held: false, target: 0 },
  ])('skips an active lane with admission already stopped (%j)', restriction => {
    const local = { running: 9, ...restriction };
    const plan = planFleetShed({
      ...fixture, lanes: { 'codex-local': local, claude: { running: 3, target: 5, effective_target: 3, held: false } },
    }, now);
    expect(plan.lanes).toMatchObject([
      { lane: 'codex-local', running: 9, recommendation: 'keep' },
      { lane: 'claude', recommendation: 'shed' },
    ]);
    expect(plan.nextAction).toBe('Reduce claude admission first, then check memory again.');
    expect(planFleetShed({ ...fixture, lanes: { 'codex-local': local } }, now).nextAction)
      .toBe('Check running lanes and memory before changing admission.');
  });
  it.each([
    undefined,
    'invalid',
    new Date(now + 1).toISOString(),
    new Date(now - 60_001).toISOString(),
  ])('withholds memory advice when the dispatcher tick is %s', last_tick => {
    const plan = planFleetShed({ ...fixture, last_tick }, now);
    expect(plan).toMatchObject({ pressure: 'unknown', memFreePct: null, swapGb: null });
    expect(plan.lanes).toHaveLength(2);
    for (const lane of plan.lanes) {
      expect(lane).toMatchObject({ recommendation: 'unknown', running: null, merged: null, ramGb: null, mergedPerGb: null });
    }
    expect(plan.gaps).toContain('Dispatcher status needs a readable last tick from the past 60 seconds.');
    expect(plan.nextAction).toBe('Check the memory reading before changing admission.');
  });
  it('accepts the last tick at the freshness boundary', () => {
    expect(planFleetShed(fixture, now + 60_000).lanes[0]?.recommendation).toBe('shed');
  });
  it('exposes JSON and a plain next action through the registered CLI', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect((await FLEET_SUBCOMMAND_LOADERS['shed-plan']!()).cmdFleetShedPlan).toBe(cmdFleetShedPlan);
      const current = { ...fixture, last_tick: new Date().toISOString() };
      expect(await cmdFleetShedPlan(['--json'], async () => JSON.stringify(current))).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0])).lanes[0].recommendation).toBe('shed');
      expect(await cmdFleetShedPlan([], async () => JSON.stringify(current))).toBe(0);
      expect(String(log.mock.calls[1]?.[0])).toContain('Reduce codex-local admission first');
      expect(await cmdFleetShedPlan(['--json'], async () => 'bad secret')).toBe(2);
      const statusPath = join(homedir(), '.ashlr-runs', 'queue', 'status.json');
      expect(String(log.mock.calls[2]?.[0])).toBe(
        JSON.stringify({ schema: 'fleet.shed-plan.v1', readOnly: true, error: `Cannot read queue status: ${statusPath} is not a valid dispatchd status document.` }));
    } finally { log.mockRestore(); }
  });
  it('answers a --json usage failure with the typed envelope, not bare stderr', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const reader = async () => JSON.stringify(fixture);
      expect(await cmdFleetShedPlan(['--bogus', '--json'], reader)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual({
        schema: 'fleet.shed-plan.v1', readOnly: true, error: 'Usage: phm fleet shed-plan [--json]',
      });
      expect(err).toHaveBeenCalledOnce();
      log.mockClear();
      expect(await cmdFleetShedPlan(['--json', '--json'], reader)).toBe(2);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ schema: 'fleet.shed-plan.v1', readOnly: true });
    } finally { log.mockRestore(); err.mockRestore(); }
  });
});
