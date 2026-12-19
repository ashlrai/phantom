/**
 * src/web-ui/routes/verse/fleet/tick-staleness.ts — classify how stale
 * the orchestrator tick is, so fleet views share one precise helper
 * instead of ad-hoc "tick N s ago" logic.
 *
 * Pure function: no Date.now() or external state.  nowMs
 * is injected so the function can be tested deterministically.
 */

import { ageInSeconds } from '../../../lib/relative-time.js';

export type TickStaleness = {
  level: 'fresh' | 'late' | 'stale' | 'unknown';
  ageSeconds: number | null;
  text: string;
};

const LATE_SECONDS = 5 * 60;
const STALE_SECONDS = 20 * 60;
/** A tick this far ahead of the clock is skew, not news: it counts as age 0. */
const SKEW_MS = 60_000;

/**
 * Classify how long ago `lastTick` occurred relative to `nowMs`: fresh under
 * 5 minutes, late up to 20, stale from there. A missing or unreadable tick, a
 * tick more than a minute in the future and an unreadable clock are all
 * `unknown`, never a guessed age.
 *
 * @param lastTick — ISO-8601 instant from the orchestrator, or null.
 * @param nowMs    — arbitrary reference timestamp (Date.now() when
 *                   consumed; a fixed ms value when tested).
 */
export function tickStaleness(lastTick: string | null, nowMs: number): TickStaleness {
  const diffMs = lastTick ? nowMs - Date.parse(lastTick) : NaN;
  // Number.isFinite also rejects a NaN clock, which used to read as `stale` with a NaN age.
  if (!Number.isFinite(diffMs) || diffMs < -SKEW_MS) return { level: 'unknown', ageSeconds: null, text: 'tick unknown' };
  const ageSeconds = Math.max(0, Math.round(diffMs / 1000));
  const level = ageSeconds < LATE_SECONDS ? 'fresh' : ageSeconds < STALE_SECONDS ? 'late' : 'stale';
  return { level, ageSeconds, text: `tick ${ageInSeconds(ageSeconds, 'spaced')}` };
}
