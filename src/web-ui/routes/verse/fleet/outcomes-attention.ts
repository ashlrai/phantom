import type { OutcomeStatus, OutcomeView } from './outcomes-types.js';

export function outcomeRank(status: OutcomeStatus): number {
  switch (status) {
    case 'failed': return 0;
    case 'waiting-verification': return 1;
    case 'paused': return 2;
    case 'running': return 3;
    case 'queued': return 4;
    case 'waiting-plan': return 5;
    case 'plan-verified': return 6;
    default: return 7;
  }
}

/** Stable sort by rank; the server's order holds inside each rank. */
export function orderOutcomes(rows: readonly OutcomeView[]): OutcomeView[] {
  return [...rows].sort((a, b) => outcomeRank(a.status) - outcomeRank(b.status));
}

export function outcomesCountLine(rows: readonly OutcomeView[]): string {
  const statuses: [OutcomeStatus, string][] = [
    ['failed', 'failed'],
    ['waiting-verification', 'waiting for verification'],
    ['paused', 'paused'],
    ['running', 'running'],
    ['queued', 'queued'],
  ];
  return statuses.flatMap(([status, label]) => {
    const count = rows.filter(row => row.status === status).length;
    return count ? [`${count} ${label}`] : [];
  }).join(' · ');
}
