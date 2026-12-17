import type { ObserveSnapshot } from '../../../../core/observe/types.js';

type Decision = ObserveSnapshot['humans']['decisions'][number];

export interface HumanStepRow {
  id: Decision['id'];
  label: string;
  status: Decision['status'];
  pending: boolean;
  when: string;
}

function relativeWhen(at: string, atMs: number, nowMs: number): string {
  const age = nowMs - atMs;
  if (!Number.isFinite(age) || age < 0) return at || 'time unknown';
  const minutes = Math.floor(age / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function humanStepRows(decisions: readonly Decision[], nowMs: number): { rows: HumanStepRow[]; pending: number } {
  let pending = 0;
  const entries = decisions.map(({ id, at, kind, title, status }) => {
    const atMs = Date.parse(at);
    const isPending = status !== 'approved' && status !== 'rejected' && status !== 'recorded';
    if (isPending) pending += 1;
    const row: HumanStepRow = { id, label: `${kind} ${title}`, status, pending: isPending, when: relativeWhen(at, atMs, nowMs) };
    return { row, atMs: Number.isNaN(atMs) ? -Infinity : atMs };
  });
  entries.sort((a, b) => Number(b.row.pending) - Number(a.row.pending) || b.atMs - a.atMs || 0);
  return { rows: entries.map(({ row }) => row), pending };
}
