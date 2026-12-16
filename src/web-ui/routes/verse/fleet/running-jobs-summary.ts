import type { LiveJob } from '../../../../core/fleet/live-jobs.js';

type SummaryJob = Pick<LiveJob, 'id' | 'lane' | 'status' | 'elapsed'>;
const MAX_LANES = 4;

/** One count line for the Running now list; empty input returns "" so the caller keeps its empty state. */
export function runningJobsSummary(jobs: readonly SummaryJob[]): string {
  if (!jobs.length) return '';
  const lanes = new Map<string, number>();
  for (const job of jobs) lanes.set(job.lane, (lanes.get(job.lane) ?? 0) + 1);
  const ranked = [...lanes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const stuck = jobs.filter(job => job.status === 'stuck').length;
  const parts = [`${jobs.length} running`];
  if (stuck) parts.push(`${stuck} stuck`);
  for (const [lane, count] of ranked.slice(0, MAX_LANES)) parts.push(`${lane} ${count}`);
  if (ranked.length > MAX_LANES) parts.push(`+${ranked.length - MAX_LANES} more lanes`);
  return parts.join(' · ');
}

/** Stuck first, then longest running; unknown elapsed last within its group; ties by id. Never mutates. */
export function orderRunningJobs<T extends SummaryJob>(jobs: readonly T[]): T[] {
  const rank = (job: T) => job.status === 'stuck' ? 0 : 1;
  return [...jobs].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const au = a.elapsed === 'unknown', bu = b.elapsed === 'unknown';
    if (au !== bu) return au ? 1 : -1;
    if (!au && !bu && a.elapsed !== b.elapsed) return (b.elapsed as number) - (a.elapsed as number);
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
