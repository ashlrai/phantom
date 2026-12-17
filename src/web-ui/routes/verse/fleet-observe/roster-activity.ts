import { formatRelative } from '../autonomy/format.js';

export function lastActiveText(lastActivity: string | null, nowMs: number): string {
  if (!lastActivity) return 'never seen';
  const timestamp = Date.parse(lastActivity);
  if (Number.isNaN(timestamp)) return 'never seen';
  return timestamp > nowMs ? 'just now' : formatRelative(lastActivity, nowMs);
}

export function sortByLastActive<T extends { lastActivity: string | null }>(rows: readonly T[]): T[] {
  return rows.map((row) => {
    const timestamp = Date.parse(row.lastActivity ?? '');
    return { row, timestamp: Number.isNaN(timestamp) ? -Infinity : timestamp };
  })
    .sort((a, b) => a.timestamp === b.timestamp ? 0 : b.timestamp - a.timestamp)
    .map(({ row }) => row);
}
