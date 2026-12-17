import { laneAvgJobMinutes } from '../fleet/runs-lanes-model.js';
import type { ObserveSession } from './observe-model.js';
import { sessionEtaText } from './session-eta.js';

/** 0 = stuck, 1 = long, 2 = past its lane's typical length, 3 = the rest (claimed rows always). */
function rank(s: ObserveSession): number {
  if (s.ageState === 'stuck') return 0;
  if (s.ageState === 'long') return 1;
  if ((s.status === 'running' || s.status === 'held') && s.ageSeconds !== null
    && sessionEtaText(s.ageSeconds, laneAvgJobMinutes(s.lane)).overrun) return 2;
  return 3;
}

/** Trouble first: stuck, long, overrun, then the rest. Stable within a rank; returns a new array. */
export function orderSessions(sessions: readonly ObserveSession[]): ObserveSession[] {
  return sessions
    .map((s, i) => ({ s, i, r: rank(s) }))
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.s);
}
