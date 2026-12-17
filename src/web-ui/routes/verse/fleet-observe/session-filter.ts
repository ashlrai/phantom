/**
 * routes/verse/fleet-observe/session-filter.ts — pure helpers for narrowing the
 * Observe Sessions table to one lane (no React).
 */
import type { ObserveSession } from './observe-model.js';

/** Sessions on `lane`, in their original order; every session when `lane` is null. */
export function filterSessionsByLane(sessions: readonly ObserveSession[], lane: string | null): ObserveSession[] {
  return lane === null ? [...sessions] : sessions.filter((s) => s.lane === lane);
}

/** Status line for an active lane filter, or null when no filter is set. */
export function sessionFilterText(shown: number, total: number, lane: string | null): string | null {
  if (lane === null) return null;
  if (shown === 0) return `No sessions on lane ${lane} (${total} in total)`;
  return `Showing ${shown} of ${total} sessions · lane ${lane}`;
}
