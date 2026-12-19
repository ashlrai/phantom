import type { TailnetPeersView } from './tailnet-peers-model.js';

/** The slice of a query entry the Fleet computers card reads. */
export interface TailnetPeersRead {
  status: string;
  data?: TailnetPeersView | null;
  updatedAt?: number | null;
}

function ageWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
}

/**
 * View and note for the Fleet computers card. A failed refresh keeps the last
 * good peers with a note; a failed first read stays "Peer list unavailable".
 */
export function tailnetPeersReadState(read: TailnetPeersRead, nowMs: number): { view: TailnetPeersView | null; note: string | null } {
  if (read.status !== 'error') return { view: read.data ?? null, note: null };
  if (!read.data) return { view: null, note: null };
  const note = typeof read.updatedAt === 'number' && Number.isFinite(read.updatedAt)
    ? `Last refresh failed, showing data from ${ageWords(nowMs - read.updatedAt)} ago.`
    : 'Last refresh failed, showing the last reading.';
  return { view: read.data, note };
}
