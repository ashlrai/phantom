import { LOCAL_LANES } from './unfed-market.js';

/** Advisory memory shedding; no dispatcher settings or jobs are changed. */
export interface ShedLane {
  lane: string;
  kind: 'local' | 'cloud' | 'unknown';
  running: number | null;
  merged: number | null;
  ramGb: number | null;
  mergedPerGb: number | null;
  recommendation: 'shed' | 'keep' | 'unknown';
}

export interface ShedPlan {
  schema: 'fleet.shed-plan.v1';
  readOnly: true;
  pressure: 'high' | 'normal' | 'unknown';
  memFreePct: number | null;
  swapGb: number | null;
  lanes: ShedLane[];
  nextAction: string;
  gaps: string[];
}

const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const nonnegative = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
const count = (v: unknown): number | null => Number.isSafeInteger(v) ? nonnegative(v) : null;
const cloud = new Set(['codex-personal', 'claude', 'devin', 'claude-api', 'cursor', 'gemini', 'zai', 'agy', 'grok']);

export function planFleetShed(input: unknown, nowMs = Date.now()): ShedPlan {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid status');
  const status = object(input);
  if (!status.lanes || typeof status.lanes !== 'object' || Array.isArray(status.lanes)) throw new Error('Invalid lanes');
  const tickMs = typeof status.last_tick === 'string' ? Date.parse(status.last_tick) : NaN;
  const ageMs = nowMs - tickMs;
  const fresh = ageMs >= 0 && ageMs <= 60_000; // Two 30-second dispatcher ticks.
  const free = fresh ? nonnegative(status.mem_free_pct) : null;
  const memFreePct = free !== null && free <= 100 ? free : null;
  const swapGb = fresh ? nonnegative(status.swap_gb) : null;
  // Match dispatchd's free-memory fallback. Swap is reported, not used as a threshold.
  const pressure = memFreePct === null ? 'unknown' : memFreePct <= 30 ? 'high' : 'normal';
  const byLane = object(object(status.rollup_24h).by_lane);
  const laneStatus = object(status.lanes);
  const lanes: ShedLane[] = Object.entries(laneStatus).filter(([name]) => name !== 'codex-cmp' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(name)).map(([lane, raw]) => {
    const row = object(raw);
    const running = fresh ? count(row.running) : null;
    const merged = fresh ? count(object(byLane[lane]).merged) : null;
    // Optional total RAM for the lane, in GiB; absent in current dispatcher snapshots.
    const ram = fresh ? nonnegative(row.ram_gb) : null;
    const ramGb = ram !== null && ram > 0 ? ram : null;
    const kind = LOCAL_LANES.has(lane) || lane === 'local' || lane.endsWith('-local')
      ? 'local' : cloud.has(lane) ? 'cloud' : 'unknown';
    return { lane, kind, running, merged, ramGb, mergedPerGb: merged !== null && ramGb !== null ? merged / ramGb : null, recommendation: 'unknown' };
  });
  const priority = { local: 0, cloud: 1, unknown: 2 };
  // mergedPerGb stays primary where it is measured; while dispatchd publishes
  // no per-lane RAM it is always null, so remaining ties order by the measured
  // running count — the busiest lane sheds first, the closest memory proxy
  // status.json carries — and lane name stays the deterministic tie-break.
  lanes.sort((a, b) => priority[a.kind] - priority[b.kind] || (a.mergedPerGb ?? Infinity) - (b.mergedPerGb ?? Infinity)
    || (b.running ?? -1) - (a.running ?? -1) || a.lane.localeCompare(b.lane));
  const candidate = pressure === 'high' ? lanes.find(lane => {
    const row = object(laneStatus[lane.lane]);
    return lane.kind !== 'unknown' && lane.running !== null && lane.running > 0
      && row.held !== true && count(row.target) !== 0 && count(row.effective_target) !== 0;
  }) : undefined;
  for (const lane of lanes) {
    if (pressure !== 'unknown' && lane.kind !== 'unknown' && lane.running !== null) lane.recommendation = lane === candidate ? 'shed' : 'keep';
  }
  const gaps = ['This plan is advisory; the dispatcher does not apply it or guarantee admission.'];
  if (!fresh) gaps.push('Dispatcher status needs a readable last tick from the past 60 seconds.');
  if (fresh && lanes.some(l => l.ramGb === null)) gaps.push('Per-lane RAM is missing; merged-per-GB efficiency is unknown and same-kind ordering falls back to the measured running count.');
  if (fresh && lanes.some(l => l.kind === 'unknown' || l.running === null || l.merged === null)) gaps.push('Some lane kind, running count or merge count is unknown.');
  const nextAction = candidate ? `Reduce ${candidate.lane} admission first, then check memory again.` : pressure === 'unknown' ? 'Check the memory reading before changing admission.' : pressure === 'high' ? 'Check running lanes and memory before changing admission.' : 'Keep admission unchanged and monitor memory.';
  return { schema: 'fleet.shed-plan.v1', readOnly: true, pressure, memFreePct, swapGb, lanes, nextAction, gaps };
}
