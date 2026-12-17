import { lintRestockDocument, type RestockCandidate, type RestockLintOptions, type RestockDrop } from './restock-lint.js';
import { classifyRestockPrecheckReceipt, transientPrecheckFailure, type RestockPrecheckResult } from './restock-precheck.js';
import { rqDigest } from './rq-backlog.js';

export interface RestockPlan {
  schema: 'fleet.restock-plan.v1';
  /** Generation only: the plan writes no queue, claims or launches — the same readOnly marker the sibling fleet reports carry. */
  readOnly: true;
  jobs: { jobId: string; repo: string; items: RestockCandidate[]; prompt: string }[];
  excluded: Array<{ jobId: string } & RestockPrecheckResult>;
  held: string[];
  invalid: RestockDrop[];
}
export type RestockPrecheck = (item: RestockCandidate) => Promise<{ code: number; output: string }>;

/** Generation only: no claims, queue writes, provider calls or task execution. */
export async function planRestock(text: string, check: RestockPrecheck, options: RestockLintOptions = {}): Promise<RestockPlan> {
  const lint = lintRestockDocument(text, options);
  const report: RestockPlan = { schema: 'fleet.restock-plan.v1', readOnly: true, jobs: [], excluded: [], held: [], invalid: lint.drops };
  const repos = new Map<string, RestockCandidate[]>();
  for (const item of lint.accepted) {
    try {
      const result = await check(item);
      const classified = classifyRestockPrecheckReceipt(item, result.code, result.output);
      if (result.code !== 0 || classified.reason !== 'ready') {
        report.excluded.push({ jobId: item.jobId, ...classified });
        continue;
      }
    } catch {
      report.excluded.push({ jobId: item.jobId, ...transientPrecheckFailure('precheck_unavailable', 'The precheck did not run. Retry planning after restoring the local precheck tools.') });
      continue;
    }
    const items = repos.get(item.repo) ?? [];
    items.push(item); repos.set(item.repo, items);
  }
  for (const [repo, items] of repos) {
    // Balance groups to avoid a tiny tail whenever 6–10 item groups are possible.
    const count = Math.ceil(items.length / 10);
    const usable = items.length >= count * 6 ? items.length : Math.floor(items.length / 10) * 10;
    const groups = Math.ceil(usable / 10);
    let offset = 0;
    for (let i = 0; i < groups; i++) {
      const size = Math.ceil((usable - offset) / (groups - i));
      const batch = items.slice(offset, offset + size); offset += size;
      const digest = rqDigest(JSON.stringify(batch.map(item => item.raw))).slice(0, 12);
      const jobId = `RQ-RESTOCK-${repo.toUpperCase()}-${digest.toUpperCase()}`;
      report.jobs.push({ jobId, repo, items: batch,
        prompt: `${jobId} (repo=${repo}): Complete these ${batch.length} items as one change. Verify each item.\n${batch.map((item, index) => `${index + 1}. ${item.jobId}: ${item.task}`).join('\n')}` });
    }
    report.held.push(...items.slice(offset).map(item => item.jobId));
  }
  return report;
}
