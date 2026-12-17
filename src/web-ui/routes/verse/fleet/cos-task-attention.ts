import type { CosTaskListRow } from './cos-task-list-client.js';

export const CHANNELS: Record<string, string> = { telegram: 'Telegram', email: 'Email', desktop: 'Desktop', cli: 'CLI', phone: 'Phone', page: 'Page' };

export function channelLabel(channel: string): string { return CHANNELS[channel.toLowerCase()] ?? channel; }

export function stateLabel(task: CosTaskListRow): string {
  if (task.needsYou) return 'Needs your approval';
  if (task.delivery === 'sent') return 'Sent';
  if (task.delivery === 'declined') return 'Declined';
  if (task.delivery === 'uncertain') return 'Delivery uncertain';
  if (task.delivery === 'sending') return 'Sending';
  switch (task.jobStatus) {
    case 'BLOCKED': return 'Blocked';
    case 'CLAIMED': case 'RUNNING': return 'Working';
    case 'READY': case 'QUEUED': return 'Queued';
    case 'DONE': return 'Done';
    default: return task.jobStatus;
  }
}

/** 0 needs you, 1 went wrong, 2 working or queued, 3 everything else. */
export function cosTaskRank(row: CosTaskListRow): 0 | 1 | 2 | 3 {
  if (row.needsYou) return 0;
  if (row.jobStatus === 'BLOCKED' || row.delivery === 'uncertain' || row.delivery === 'declined') return 1;
  if (row.delivery === 'sending' || ['CLAIMED', 'RUNNING', 'READY', 'QUEUED'].includes(row.jobStatus)) return 2;
  return 3;
}

/** Stable sort by rank; the server's newest-first order holds inside each rank. */
export function orderCosTasks(rows: readonly CosTaskListRow[]): CosTaskListRow[] {
  return rows.map((row, index) => ({ row, index, rank: cosTaskRank(row) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index).map(entry => entry.row);
}

export function cosTaskHeading(rows: readonly CosTaskListRow[]): string {
  const needs = rows.filter(row => row.needsYou).length;
  const blocked = rows.filter(row => !row.needsYou && row.jobStatus === 'BLOCKED').length;
  const uncertain = rows.filter(row => !row.needsYou && row.jobStatus !== 'BLOCKED'
    && (row.delivery === 'uncertain' || row.delivery === 'declined')).length;
  const parts = [needs && `${needs} need you`, blocked && `${blocked} blocked`, uncertain && `${uncertain} delivery uncertain`]
    .filter(Boolean);
  return ['Tasks', ...parts].join(' · ');
}

export function cosTaskTellPrefill(row: CosTaskListRow): string {
  const collapsed = row.request.replace(/\s+/g, ' ').trim();
  const request = collapsed.length > 100 ? collapsed.slice(0, 100) : collapsed;
  const head = `Re task ${row.id} (${channelLabel(row.channel)}): ${stateLabel(row)}. `;
  return request ? `${head}Request: "${request}". ` : head;
}
