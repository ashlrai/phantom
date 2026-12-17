/**
 * A plain-text digest of the Observe cockpit, small enough to paste into Slack
 * or iMessage. Counts and summary phrases only: no job ids, repo names, URLs,
 * session ids or bus text, so it cannot leak anything private into a chat.
 */
import { formatDuration } from '../autonomy/format.js';
import { quotaSummary, type QuotaSummaryGauge } from './quota-summary.js';
import { sessionSummary } from './session-summary.js';
import { snapshotFreshness } from './snapshot-freshness.js';

export interface ObserveDigestInput {
  generatedAt: string | null;
  sessions: Parameters<typeof sessionSummary>[0];
  /** All lanes in the snapshot, held ones included. */
  laneCount: number;
  heldLaneCount: number;
  mergeCount: number;
  revertCount: number;
  gauges: readonly QuotaSummaryGauge[];
  stuckCount: number;
  heldIncidentCount: number;
  ciIncidentCount: number;
}

const count = (n: number): number => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** "3 a · 1 b", leaving out zero parts; null when nothing is left. */
const join = (parts: readonly (readonly [number, string])[]): string | null => {
  const text = parts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`).join(' · ');
  return text === '' ? null : text;
};

export function observeDigest(input: ObserveDigestInput, nowMs: number): string {
  const { state, ageMs } = snapshotFreshness(input.generatedAt, nowMs);
  const age = ageMs === null ? 'snapshot age unknown' : `snapshot ${formatDuration(ageMs)} old`;
  const lines = [`Phantom fleet · ${age}${state === 'stale' ? ' (stale)' : ''}`];

  const sessions = sessionSummary(input.sessions).text;
  if (sessions !== null) lines.push(`Sessions: ${sessions}`);

  const held = count(input.heldLaneCount);
  const lanes = join([[Math.max(0, count(input.laneCount) - held), 'active'], [held, 'held']]);
  if (lanes !== null) lines.push(`Lanes: ${lanes}`);

  const merged = count(input.mergeCount);
  const reverts = count(input.revertCount);
  if (merged > 0) lines.push(`Merged in the last hour: ${merged}${reverts > 0 ? ` (${reverts} ${reverts === 1 ? 'revert' : 'reverts'})` : ''}`);

  const quota = quotaSummary(input.gauges, nowMs).text;
  if (quota !== null) lines.push(`Quota: ${quota}`);

  const incidents = join([[count(input.stuckCount), 'stuck'], [count(input.heldIncidentCount), 'held lane'], [count(input.ciIncidentCount), 'CI']]);
  if (incidents !== null) lines.push(`Incidents: ${incidents}`);
  return lines.join('\n');
}
