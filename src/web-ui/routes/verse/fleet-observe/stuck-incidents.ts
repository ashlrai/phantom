import { laneAgeThresholds, workerAgeState } from '../fleet/worker-age-state.js';
import type { ObserveSession } from './observe-model.js';

export interface StuckIncident {
  job: string;
  lane: string;
  text: string;
}

const MAX_STUCK_ROWS = 8;

function formatAge(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function stuckIncidents(
  sessions: readonly ObserveSession[],
  ageOf: (s: ObserveSession) => number | null,
): StuckIncident[] {
  const stuck = sessions.flatMap((session) => {
    if (session.status !== 'running') return [];
    const { job, lane } = session;
    const age = ageOf(session);
    if (age === null || !Number.isFinite(age) || workerAgeState(lane, age) !== 'stuck') return [];
    return [{ job, lane, age }];
  }).sort((a, b) => b.age - a.age);

  const rows = stuck.slice(0, MAX_STUCK_ROWS).map(({ job, lane, age }) => {
    const stuckMin = laneAgeThresholds(lane).stuckSec / 60;
    return { job, lane, text: `${job} on ${lane} may be stuck: running ${formatAge(age)}, over ${stuckMin} min` };
  });
  const remaining = stuck.length - rows.length;
  if (remaining > 0) rows.push({ job: '', lane: '', text: `+${remaining} more stuck sessions` });
  return rows;
}
