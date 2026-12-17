import { formatDuration } from '../autonomy/format.js';

export const STALE_AFTER_MS = 120_000;

export function snapshotFreshness(generatedAt: string | null, nowMs: number): {
  state: 'fresh' | 'stale' | 'unknown';
  ageMs: number | null;
  text: string | null;
} {
  const timestamp = generatedAt === null ? NaN : Date.parse(generatedAt);
  if (!Number.isFinite(timestamp)) return { state: 'unknown', ageMs: null, text: null };

  const ageMs = Math.max(0, nowMs - timestamp);
  if (ageMs < STALE_AFTER_MS) return { state: 'fresh', ageMs, text: null };

  return {
    state: 'stale',
    ageMs,
    text: `Fleet snapshot is ${formatDuration(ageMs)} old. Lanes and sessions may have changed.`,
  };
}
