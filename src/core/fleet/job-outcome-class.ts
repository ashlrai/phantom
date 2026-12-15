import type { JobFold, LedgerFold } from './eval-report.js';

/**
 * Per-job outcome class from the folded jobs ledger. Missing evidence is its
 * own class: a finish row without an exit code or `empty` flag is `unknown`,
 * never a clean run, and a job with no terminal row yet is `pending`, never
 * failed or empty. Pure; row order never matters (timestamps decide).
 *
 * Precedence: a recorded merge wins over everything (a late or retried merge
 * outranks an earlier failed finish); then a closed-unmerged PR; then the
 * newest finish (failed, empty); then open/published work or an unfinished
 * job is pending; a finish that says nothing is unknown.
 */
export const JOB_OUTCOME_CLASSES = ['merged', 'closed', 'failed', 'empty', 'pending', 'unknown'] as const;
export type JobOutcomeClass = (typeof JOB_OUTCOME_CLASSES)[number];

function finishClass(job: JobFold): JobOutcomeClass | null {
  const dated = [...job.finishes].sort((a, b) => b.atMs - a.atMs)[0];
  // Undated rows only speak when no dated row exists: their order is unknown.
  const last = dated ?? job.undatedFinishes[job.undatedFinishes.length - 1];
  if (!last) return null;
  if (last.failed === true) return 'failed';
  if (last.empty === true) return 'empty';
  // Clean exit with a published PR is judged by its PR outcome (pending); a
  // finish that reported neither exit code nor empty flag proves nothing.
  if (last.failed === false) return job.urls.size > 0 || last.empty === false ? 'pending' : 'unknown';
  return job.urls.size > 0 ? 'pending' : 'unknown';
}

export function classifyJobOutcomes(fold: LedgerFold): Map<string, JobOutcomeClass> {
  const states = new Map<string, Set<string>>();
  for (const row of fold.outcomes.values()) {
    if (!row.jobId) continue;
    const set = states.get(row.jobId) ?? new Set<string>();
    set.add(row.state);
    states.set(row.jobId, set);
  }
  const result = new Map<string, JobOutcomeClass>();
  for (const [id, job] of fold.jobs) {
    const s = states.get(id);
    if (s?.has('MERGED')) result.set(id, 'merged');
    else if (s?.has('OPEN')) result.set(id, 'pending');
    else if (s?.has('CLOSED')) result.set(id, 'closed');
    else result.set(id, finishClass(job) ?? 'pending');
  }
  return result;
}

export interface JobOutcomeReport {
  schema: 'fleet.job-outcomes.v1';
  total: number;
  counts: Record<JobOutcomeClass, number>;
  /** Jobs with a terminal verdict (merged/closed/failed/empty). */
  settled: number;
  /** merged / settled; null when nothing has settled (no data, not 0%). */
  mergeRate: number | null;
  /** (failed+empty) / settled; null when nothing has settled. */
  wasteRate: number | null;
}

export function summarizeJobOutcomes(classes: ReadonlyMap<string, JobOutcomeClass>): JobOutcomeReport {
  const counts = Object.fromEntries(JOB_OUTCOME_CLASSES.map(c => [c, 0])) as Record<JobOutcomeClass, number>;
  for (const c of classes.values()) counts[c]++;
  const settled = counts.merged + counts.closed + counts.failed + counts.empty;
  return {
    schema: 'fleet.job-outcomes.v1', total: classes.size, counts, settled,
    mergeRate: settled ? counts.merged / settled : null,
    wasteRate: settled ? (counts.failed + counts.empty) / settled : null,
  };
}
