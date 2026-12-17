/**
 * One-line Quota summary for the Observe cockpit: how many provider windows are
 * gone, close to gone, fine or unreadable, and when the first one returns.
 */
import { formatDuration } from '../autonomy/format.js';

export interface QuotaSummaryGauge {
  usedPercent: number | null;
  limitReached: boolean;
  resetsAt: string | null;
  tone: 'ok' | 'warn' | 'danger';
}

export interface QuotaSummary {
  text: string | null;
  atLimit: number;
  near: number;
  ok: number;
  unknown: number;
}

export function quotaSummary(gauges: readonly QuotaSummaryGauge[], nowMs: number): QuotaSummary {
  let atLimit = 0;
  let near = 0;
  let ok = 0;
  let unknown = 0;
  let firstReset = Infinity;
  for (const g of gauges) {
    if (g.limitReached) {
      atLimit += 1;
      const at = g.resetsAt === null ? NaN : Date.parse(g.resetsAt);
      if (Number.isFinite(at) && at > nowMs && at < firstReset) firstReset = at;
    } else if (g.usedPercent === null || !Number.isFinite(g.usedPercent)) unknown += 1;
    else if (g.tone !== 'ok' || g.usedPercent >= 75) near += 1;
    else ok += 1;
  }
  if (gauges.length === 0) return { text: null, atLimit, near, ok, unknown };
  const parts = [
    atLimit > 0 ? `${atLimit} at limit` : '',
    near > 0 ? `${near} near limit` : '',
    ok > 0 ? `${ok} ok` : '',
    unknown > 0 ? `${unknown} unknown` : '',
  ].filter(Boolean);
  if (atLimit > 0) parts.push(Number.isFinite(firstReset) ? `first back in ${formatDuration(firstReset - nowMs)}` : 'reset time unknown');
  return { text: parts.join(' · '), atLimit, near, ok, unknown };
}
