/**
 * Browser-safe pace wording shared by the desktop Pools card and the fleet pace reader.
 * Pure: imports only poolLabel and types, never the pace reader's file and process loaders.
 */
import { poolLabel } from '../usage/runway.js';
import type { PaceVerdict, PaceState } from './pace-verdict.js';

export const PACE_SCHEMA = 'fleet.pace.v1';

/** "Sat 4 PM" in the reader's zone. */
export const when = (iso: string): string => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric' }).replace(',', '');

/** The word a screen shows beside a pool: "ahead", "behind", "on pace" or "unknown". */
export const paceWord = (state: PaceState): string => state === 'on-pace' ? 'on pace' : state;

/**
 * One plain sentence for a desktop or phone row: "Claude: 64%, empty about Sat 4 PM, resets Thu 6 PM. Ahead of pace."
 * Only what the verdict holds is said; an unknown pool says so and guesses nothing.
 */
export function paceSentence(v: PaceVerdict): string {
  if (v.line && ['free', 'stale', 'spent'].includes(v.verdict ?? '')) return v.line;
  const label = poolLabel(v.pool);
  if (v.state === 'unknown') return `${label}: unknown, no usable reading.`;
  const parts = [`${Math.round(v.usedPct ?? 0)}%`];
  if (v.state === 'ahead') parts.push(`empty about ${v.emptyAt ? when(v.emptyAt) : 'early'}`);
  if (v.resetAt) parts.push(`resets ${when(v.resetAt)}`);
  const verdict = v.state === 'ahead' ? 'Ahead of pace' : v.state === 'behind' ? 'Behind pace, room left over' : 'On pace';
  return `${label}: ${parts.join(', ')}. ${verdict}.`;
}
