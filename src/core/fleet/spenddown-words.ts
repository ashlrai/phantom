/**
 * Browser-safe spend-down wording shared by the desktop and phone charts and the spend-down reader.
 * Pure: types only, no file, process or loader imports.
 */
import type { SpendDownRow } from './pools-spenddown.js';

export const SPENDDOWN_SCHEMA = 'pools.spenddown.v1';

/** "Fri 6 PM", in the reader's own time zone. */
export function dayAndHour(iso: string): string {
  const at = new Date(iso);
  return `${at.toLocaleString('en-US', { weekday: 'short' })} ${at.toLocaleString('en-US', { hour: 'numeric' })}`.replace(/\s/g, ' ');
}

/** "6 days left", "5 hours left", "under an hour left"; "reset time unknown" when there is no future reset. */
function timeLeftText(hours: number | null): string {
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
