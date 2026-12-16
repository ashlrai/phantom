import { formatRelative } from '../autonomy/format.js';

export function incidentWhenText(at: string, nowMs: number): { text: string; title: string } | null {
  if (!at || !Number.isFinite(Date.parse(at))) return null;
  // formatRelative already clamps future timestamps to zero age.
  return { text: formatRelative(at, nowMs), title: at };
}
