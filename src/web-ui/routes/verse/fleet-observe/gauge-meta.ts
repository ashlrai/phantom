import { formatReset } from '../fleet-usage/usage-pane-model.js';

/** Meta line of a Quota gauge: an exhausted window still says when it comes back. */
export function gaugeMetaText(g: { limitReached: boolean; resetsAt: string | null }, nowMs: number): string {
  const reset = formatReset(g.resetsAt, nowMs);
  if (!g.limitReached) return reset;
  // formatReset answers '—' for a missing or unparsable instant.
  return `limit reached · ${reset === '' || reset === '—' ? 'reset time unknown' : reset}`;
}
