import { readCapacitySnapshot, type CapacitySnapshot } from '../../routing/budget-store.js';
import { readingIsFresh } from '../sensor-reading.js';
import type { ResourceLiveSource } from './source-types.js';
import type { LiveSourcesConfig } from './config.js';

const CAPACITY_SEAT_MAX_AGE_MS = 15 * 60_000;

export function capacitySource(lane: 'claude-weekly' | 'codex-personal',
  seatMap: LiveSourcesConfig['codexSeatMap'] = {}, read: () => CapacitySnapshot | null = readCapacitySnapshot): ResourceLiveSource {
  return { tier: 'official', read: nowMs => {
    const seats = read()?.seats.filter(s => lane === 'claude-weekly'
      ? s.engine === 'claude' : s.engine === 'codex' && seatMap[s.seatId] === lane) ?? [];
    if (seats.length !== 1) return null;
    const seat = seats[0]!;
    if (seat.signedOut || !readingIsFresh({ observedAt: seat.observedAt, staleAfter: seat.staleAfter, nowMs })) return null;
    // A provider deadline may shorten freshness, but may not extend the seat observation's age limit.
    const observationDeadline = Date.parse(seat.observedAt!) + CAPACITY_SEAT_MAX_AGE_MS;
    if (nowMs >= observationDeadline) return null;
    const deadline = seat.staleAfter == null
      ? observationDeadline : Math.min(observationDeadline, Date.parse(seat.staleAfter));
    const windows = seat.windows.filter(w => w.usedPercent !== null &&
      (lane === 'claude-weekly' ? w.id === 'seven_day' : /^codex_.*_(primary|secondary)$/.test(w.id)));
    if (!windows.length) return null;
    const window = windows.reduce((a, b) => a.usedPercent! >= b.usedPercent! ? a : b);
    if (window.resetsAt !== null && Date.parse(window.resetsAt) <= nowMs) return null;
    return { used: window.usedPercent, limit: 100, unit: 'percent', reset_at: window.resetsAt,
      source: lane === 'claude-weekly' ? 'claude-usage' : 'codex-app-server', observed_at: seat.observedAt!,
      stale_after: new Date(deadline).toISOString() };
  } };
}
