/**
 * Schema ids and short display words the web UI needs at runtime, kept free of
 * imports so they evaluate in a browser. The modules that build these reports
 * read files and run processes; each re-exports its constant from here.
 */
import type { TrendDirection } from './goal-scorecard.js';

export const LANE_YIELD_SCHEMA = 'fleet.lane-yield.v1';
export const NODES_POOL_SCHEMA = 'phantom.nodes-pool.v1';
export const PULSE_ALERTS_SCHEMA = 'fleet.pulse.alerts.v1' as const;
export const PULSE_LANES_SCHEMA = 'fleet.pulse.lanes.v1' as const;
export const FLEET_BRIEF_SCHEMA = 'fleet.brief.v1' as const;
export const SPENDDOWN_SCHEMA = 'pools.spenddown.v1';
export const PACE_SCHEMA = 'fleet.pace.v1';

/** The trend mark people see; agents read `trend`. */
export const TREND_MARK: Record<TrendDirection, string> = { up: '↑', down: '↓', flat: '→', unknown: '?' };

/** Longest answer an ask accepts as a short value. */
export const SHORT_VALUE_MAX = 80;

/** "42s", "7m", "3h", "2d"; "unknown" for null. */
export function formatAge(seconds: number | null): string {
  if (seconds === null) return 'unknown';
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)}h`;
  return `${Math.round(seconds / 86400)}d`;
}

/** "seen 3 min ago" from two ISO times; "seen time unknown" when either is unreadable. */
export function seenWords(lastSeen: string, asOf: string): string {
  const age = Date.parse(asOf) - Date.parse(lastSeen);
  if (lastSeen === 'unknown' || !Number.isFinite(age)) return 'seen time unknown';
  const minutes = Math.round(Math.max(0, age) / 60_000);
  return minutes < 1 ? 'seen just now' : minutes < 60 ? `seen ${minutes} min ago` : minutes < 48 * 60 ? `seen ${Math.round(minutes / 60)} h ago` : `seen ${Math.round(minutes / 1440)} days ago`;
}
