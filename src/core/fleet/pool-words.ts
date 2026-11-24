/**
 * Plain-word renderings of the spend-down and pace reports, shared by the CLI
 * and the web UI. Browser-safe: only type imports and the import-free runway
 * labels, so the console can load it without pulling in the file readers.
 */
import { poolLabel } from '../usage/runway.js';
import type { PaceState, PaceVerdict } from './pace-verdict.js';
import type { SpendDownRow } from './pools-spenddown.js';

/** "Fri 6 PM", in the reader's own time zone. */
export function dayAndHour(iso: string): string {
  const at = new Date(iso);
  return `${at.toLocaleString('en-US', { weekday: 'short' })} ${at.toLocaleString('en-US', { hour: 'numeric' })}`.replace(/\s/g, ' ');
}

/** "6 days left", "5 hours left", "under an hour left"; "reset time unknown" when there is no future reset. */
export function timeLeftText(hours: number | null): string {
  if (hours === null) return 'reset time unknown';
  if (hours < 1) return 'under an hour left';
  if (hours < 48) return `${Math.round(hours)} hour${Math.round(hours) === 1 ? '' : 's'} left`;
  return `${Math.round(hours / 24)} days left`;
}

/** The row in one sentence. Pace words: "on pace", "behind: will leave N% unused", "spent until <time>", "unknown". */
export function poolSentence(row: Pick<SpendDownRow, 'label' | 'state' | 'used_frac' | 'resets_in_h' | 'reset_at' | 'projected_at_reset' | 'blocked'>): string {
  if (row.used_frac === null) return `${row.label}: unknown`;
  const pace = row.blocked === 'sign-in' ? 'blocked: sign-in'
    : row.state === 'on-pace' || row.state === 'idle' ? 'on pace'
    : row.state === 'under' ? `behind: will leave ${row.projected_at_reset === null ? 'some' : `${Math.round((1 - row.projected_at_reset) * 100)}%`} unused`
    : row.state === 'over' ? 'ahead: will run out early'
    : row.state === 'drained' ? (row.reset_at === null ? 'spent' : `spent until ${dayAndHour(row.reset_at)}`)
    : 'unknown';
  return `${row.label}: ${Math.round(row.used_frac * 100)}% used, ${timeLeftText(row.resets_in_h)}, ${pace}`;
}

/** "2 running of 3 slots, 5 queued"; an unreported figure reads "unknown", never 0. */
export function slotsText(running: number | null, target: number | null, queued: number | null): string {
  return `${running === null ? 'running unknown' : `${running} running${target === null ? '' : ` of ${target} slots`}`}, ${queued === null ? 'queue unknown' : `${queued} queued`}`;
}

/** "3.5 h queued", "nothing queued", "queued: unknown". */
export const queuedText = (hours: number | null): string => hours === null ? 'queued: unknown' : hours === 0 ? 'nothing queued' : `${hours} h queued`;

/** "Sat 4 PM" in the reader's zone. */
export const paceWhen = (iso: string): string => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric' }).replace(',', '');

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
  if (v.state === 'ahead') parts.push(`empty about ${v.emptyAt ? paceWhen(v.emptyAt) : 'early'}`);
  if (v.resetAt) parts.push(`resets ${paceWhen(v.resetAt)}`);
  const verdict = v.state === 'ahead' ? 'Ahead of pace' : v.state === 'behind' ? 'Behind pace, room left over' : 'On pace';
  return `${label}: ${parts.join(', ')}. ${verdict}.`;
}
