import { describe, expect, it } from 'vitest';
import type { FleetRuns } from '../mobile/home-runs-model.js';
import { dispatchdStall, dispatchdStallLine, dispatchdStallPrefill } from './dispatchd-stall.js';

const now = Date.parse('2026-12-18T20:00:00Z');
const lane = (queued: number | null, overrides: Partial<FleetRuns['lanes'][number]> = {}): FleetRuns['lanes'][number] => ({
  lane: 'example', running: 0, target: 2, queued, held: false, ...overrides,
});
const runs = { lastTick: new Date(now - 60_000).toISOString(), lanes: [lane(5), lane(3)] };
const stall = { queued: 8, openLanes: 2, tickAgeMin: 1 };

describe('dispatchd stall', () => {
  it('counts queued work on open lanes from a fresh tick', () => {
    expect(dispatchdStall(runs, now)).toEqual(stall);
  });

  it('excludes held lanes, zero or unknown targets, and empty or unknown queues', () => {
    expect(dispatchdStall({ ...runs, lanes: [...runs.lanes,
      lane(9, { held: true }), lane(10, { target: 0 }), lane(11, { target: null }), lane(0), lane(null),
    ] }, now)).toEqual(stall);
  });

  it.each([1, null])('withholds a stall when any running count is %s', running => {
    expect(dispatchdStall({ ...runs, lanes: [...runs.lanes, lane(1, { held: true, running })] }, now)).toBeNull();
  });

  it.each([null, 'invalid', new Date(now - 900_001).toISOString(), new Date(now + 1).toISOString()])('withholds a stall when the tick is %s', lastTick => {
    expect(dispatchdStall({ ...runs, lastTick }, now)).toBeNull();
  });

  it('accepts the 15-minute freshness boundary and a tick at the current instant', () => {
    expect(dispatchdStall({ ...runs, lastTick: new Date(now - 900_000).toISOString() }, now)).toEqual({ ...stall, tickAgeMin: 15 });
    expect(dispatchdStall({ ...runs, lastTick: new Date(now).toISOString() }, now)).toEqual({ ...stall, tickAgeMin: 0 });
  });

  it('withholds a stall when no open lane has queued work', () => {
    expect(dispatchdStall({ ...runs, lanes: [lane(8, { held: true }), lane(0)] }, now)).toBeNull();
    expect(dispatchdStall({ ...runs, lanes: [] }, now)).toBeNull();
  });

  it.each([null, {}, { ...runs, lanes: null }, { ...runs, lanes: [null] }, { ...runs, lanes: [lane(5, { running: NaN })] }])('handles invalid runs input %#', input => {
    expect(dispatchdStall(input as Parameters<typeof dispatchdStall>[0], now)).toBeNull();
  });

  it.each([
    [stall, 'Nothing running: 8 queued on 2 open lanes · read 1 m ago', 'Re dispatch: 0 running, 8 queued on 2 open lanes, tick read 1 m ago. '],
    [{ queued: 1, openLanes: 1, tickAgeMin: 0 }, 'Nothing running: 1 queued on 1 open lane · read just now', 'Re dispatch: 0 running, 1 queued on 1 open lane, tick read 0 m ago. '],
  ] as const)('formats the stall and its counts-only prefill exactly', (value, line, prefill) => {
    expect(dispatchdStallLine(value)).toBe(line);
    expect(dispatchdStallPrefill(value)).toBe(prefill);
    expect(dispatchdStallPrefill(value)).not.toContain('/');
  });
});
