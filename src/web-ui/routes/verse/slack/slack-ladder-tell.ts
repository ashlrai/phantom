import { formatRelative } from '../autonomy/format.js';
import type { LadderRow } from './slack-item-ladder.js';

/** True for rows the leaders can act on: BLOCKED, or RECEIVED with no owner. */
export function slackRowNeedsTell(row: LadderRow): boolean {
  return row.state === 'BLOCKED' || (row.state === 'RECEIVED' && row.owner === 'unknown');
}

/** Interject prefill from the row's thread label, state, owner, evidence and age only. */
export function slackRowTellPrefill(row: LadderRow, nowMs: number): string {
  const label = row.threadLabel.replace(/\s+/g, ' ').trim().slice(0, 80).trimEnd();
  const stale = row.stale ? ' (stale read)' : '';
  if (row.state === 'BLOCKED') {
    return `Re Slack thread ${label}: BLOCKED, owner ${row.owner}, evidence ${row.evidence}, as of ${formatRelative(row.asOf, nowMs)}.${stale} `;
  }
  return `Re Slack thread ${label}: RECEIVED ${formatRelative(row.firstSeenIso, nowMs)} with no owner or claim. Please assign an owner.${stale} `;
}
