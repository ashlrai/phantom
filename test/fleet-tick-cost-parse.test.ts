/** Contract of parseTickCost: the dispatcher-log window read behind `tick cost` reports. */
import { describe, expect, it } from 'vitest';
import { parseTickCost } from '../src/core/fleet/tick-cost.js';

const pad = (n: number): string => String(n).padStart(2, '0');
/** Local-time stamp in the dispatcher's own format (the parser reads local time). */
function stamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
const NOW = new Date(2026, 11, 19, 12, 0, 0).getTime();
const at = (minutesAgo: number): string => stamp(new Date(NOW - minutesAgo * 60_000));
const tick = (minutesAgo: number, wall: string): string => `${at(minutesAgo)} tick run={} q=3 launched=1 reap=0 pause=False wall=${wall}s`;

describe('parseTickCost', () => {
  it('reports an unknown, uncovered window when there is no log', () => {
    const r = parseTickCost(null, NOW);
    expect(r).toMatchObject({ schema: 'fleet.tick-cost.v1', known: false, coverageComplete: false, tickCount: 0, tickWallP50: null, tickWallP95: null, slowPerHour: null });
  });

  it('computes nearest-rank percentiles over ticks inside the window only', () => {
    const lines = [tick(300, '999'), ...[1, 2, 3, 4].map((n, i) => tick(10 + i, `${n}.5`))].join('\n');
    const r = parseTickCost(lines, NOW);
    expect(r.tickCount).toBe(4);
    expect(r.tickWallP50).toBe(2.5);
    expect(r.tickWallP95).toBe(4.5);
    expect(r.windowHours).toBe(2);
    expect(r.windowEnd).toBe(new Date(NOW).toISOString());
    expect(r.windowStart).toBe(new Date(NOW - 2 * 3_600_000).toISOString());
  });

  it('counts SLOW lines per local hour and only rates them when coverage is complete', () => {
    const slow = (m: number): string => `${at(m)} SLOW dispatcher tick 61s`;
    // A line at or before the window start proves the log reaches back far enough.
    const full = [`${at(200)} tick run={} q=0 launched=0 reap=0 pause=False wall=1s`, slow(30), slow(31), tick(5, '2')].join('\n');
    const r = parseTickCost(full, NOW);
    expect(r.slowCount).toBe(2);
    expect(Object.values(r.slowByHour).reduce((a, b) => a + b, 0)).toBe(2);
    expect(r.coverageComplete).toBe(true);
    expect(r.slowPerHour).toBe(1);

    const short = parseTickCost([slow(30), tick(5, '2')].join('\n'), NOW);
    expect(short.coverageComplete).toBe(false);
    expect(short.slowPerHour).toBeNull();
  });

  it('never claims complete coverage for a truncated read, even with an early line', () => {
    const text = [`${at(200)} tick run={} q=0 launched=0 reap=0 pause=False wall=1s`, tick(5, '2')].join('\n');
    const r = parseTickCost(text, NOW, 2, true);
    expect(r.truncated).toBe(true);
    expect(r.coverageComplete).toBe(false);
    expect(r.slowPerHour).toBeNull();
  });

  it('ignores future stamps, impossible calendar dates, prose lines and malformed wall fields', () => {
    const text = [
      `${stamp(new Date(NOW + 60_000))} tick run={} q=0 launched=0 reap=0 pause=False wall=77s`,
      '2026-02-31 10:00:00 tick run={} q=0 launched=0 reap=0 pause=False wall=88s',
      'not a log line wall=99s',
      `${at(5)} tick run={} q=0 launched=0 reap=0 pause=False wall=abc s`,
      `${at(5)} noticking wall=5s`,
      tick(4, '6'),
    ].join('\n');
    const r = parseTickCost(text, NOW);
    expect(r.tickCount).toBe(1);
    expect(r.tickWallP50).toBe(6);
  });

  it('honours a custom window length', () => {
    const r = parseTickCost([tick(100, '3'), tick(10, '4')].join('\n'), NOW, 1);
    expect(r.windowHours).toBe(1);
    expect(r.tickCount).toBe(1);
    expect(r.tickWallP50).toBe(4);
  });
});
