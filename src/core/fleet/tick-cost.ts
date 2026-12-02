/** Local timestamps and nearest-rank percentiles, matching dispatcher log format. */
import { join } from 'node:path';
import { readTail, runsRoot } from '../metrics/loop-collect.js';
import { localTimestamp } from './runs-parked-queue.js';

/** Read only completed-tick measurements; no raw log fields leave this projection. */
export function observedAdmission(log: string | null, now: number) {
  const ticks: { at: number; launches: number; wall: number }[] = [];
  for (const line of log?.split('\n') ?? []) {
    const row = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) tick run=\{.*\} q=\d+ launched=(\d+) reap=\d+ pause=(?:True|False) wall=(\d+(?:\.\d+)?)s(?: why=[\w-]+)?\s*$/.exec(line);
    if (!row) continue;
    const at = localTimestamp(row[1]!).ms, launches = Number(row[2]), wall = Number(row[3]);
    if (!Number.isFinite(at) || at > now || at < now - 3_600_000 ||
      !Number.isSafeInteger(launches) || !Number.isFinite(wall)) continue;
    ticks.push({ at, launches, wall });
  }
  if (ticks.length === 0) return null;
  ticks.sort((a, b) => a.at - b.at);
  const first = ticks[0]!.at, windowSeconds = (ticks.at(-1)!.at - first) / 1000;
  // The first observed timestamp is a boundary, not a known complete tick interval.
  const launchesInWindow = ticks.reduce((sum, tick) => sum + (tick.at > first ? tick.launches : 0), 0);
  const wall = ticks.map(tick => tick.wall).sort((a, b) => a - b);
  const mid = Math.floor(wall.length / 2);
  return {
    ticks: ticks.length, ticksWithLaunch: ticks.filter(tick => tick.launches > 0).length, windowSeconds,
    startsPerHour: windowSeconds > 0 && Number.isSafeInteger(launchesInWindow) ? launchesInWindow * (3600 / windowSeconds) : null,
    medianTickWallSeconds: wall.length % 2 ? wall[mid]! : wall[mid - 1]! / 2 + wall[mid]! / 2,
  };
}

export interface TickCostReport {
  schema: 'fleet.tick-cost.v1';
  known: boolean;
  truncated: boolean;
  windowHours: number;
  windowStart: string;
  windowEnd: string;
  coverageComplete: boolean;
  tickCount: number;
  tickWallP50: number | null;
  tickWallP95: number | null;
  slowCount: number;
  slowByHour: Record<string, number>;
  slowPerHour: number | null;
}
export function parseTickCost(text: string | null, now = Date.now(), hours = 2, truncated = false): TickCostReport {
  const walls: number[] = [];
  let slowCount = 0;
  let observedStart = false;
  const start = now - hours * 3_600_000;
  const slowByHour: Record<string, number> = {};
  for (const line of (text ?? '').split('\n')) {
    const match = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)$/.exec(line);
    if (!match) continue;
    const at = Date.parse(match[1]!.replace(' ', 'T')), body = match[2]!;
    const date = new Date(at);
    const local = Number.isFinite(at) ? [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()] : [];
    const parts = match[1]!.split(/[- :]/).map(Number);
    if (local.some((value, i) => value !== parts[i]) || !Number.isFinite(at) || at > now) continue;
    if (at <= start) observedStart = true;
    if (at < start) continue;
    if (/^SLOW\b/.test(body)) { slowCount++; const hour = match[1]!.slice(0, 13); slowByHour[hour] = (slowByHour[hour] ?? 0) + 1; }
    const tick = /^tick\b.*\bwall=(\d+(?:\.\d+)?)s\s*$/.exec(body);
    if (tick && Number.isFinite(Number(tick[1]))) walls.push(Number(tick[1]));
  }
  walls.sort((a, b) => a - b);
  const coverageComplete = text !== null && !truncated && observedStart;
  return { schema: 'fleet.tick-cost.v1', known: text !== null, truncated, windowHours: hours,
    windowStart: new Date(start).toISOString(), windowEnd: new Date(now).toISOString(), coverageComplete,
    tickCount: walls.length, tickWallP50: walls[Math.ceil(walls.length * 0.5) - 1] ?? null,
    tickWallP95: walls[Math.ceil(walls.length * 0.95) - 1] ?? null, slowCount, slowByHour,
    slowPerHour: coverageComplete ? slowCount / hours : null };
}
export async function readTickCost(root = runsRoot()): Promise<TickCostReport> {
  const tail = await readTail(join(root, 'dispatchd.log'), 256 * 1024);
  return parseTickCost(tail?.text ?? null, Date.now(), 2, tail?.truncated ?? false);
}
