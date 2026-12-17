import type { FeedItem } from '../fleet-events/fleet-events-model.js';

export interface CommsRow { id: string; text: string; at: string; when: string | null; url: string | null }

const FUTURE_SLACK_MS = 60_000;

/** Short relative age, or null when the time is unknown or implausibly ahead of now. */
export function ageText(at: string, now: number): string | null {
  if (!Number.isFinite(now)) return null;
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return null;
  const diff = now - ms;
  if (diff < -FUTURE_SLACK_MS) return null;
  const s = Math.max(0, diff) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

/** The first `cap` bus items, in the given order, each with a relative send time and the count left out. */
export function commsRows(items: readonly FeedItem[], now: number, cap = 12): { rows: CommsRow[]; hidden: number } {
  return {
    rows: items.slice(0, cap).map((i) => ({ id: i.id, text: i.text, at: i.at, when: ageText(i.at, now), url: i.url })),
    hidden: Math.max(0, items.length - cap),
  };
}
