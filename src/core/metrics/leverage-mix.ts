import { evalPrsExportPath } from '../fleet/eval-prs-export.js';
import { standingRevertedPrKeys } from '../improve/reverted.js';
import {
  isTestPath, leverageMergeStandingKey, parseLeverageSources, readBreakageKeys, readLeverageInputs,
  type LeverageJobsText, type LeverageSourceOptions,
} from './leverage-class.js';
import { runsRoot } from '../fleet/ledger-lines.js';

const LEVERAGE_CLASSES = ['test-only', 'docs', 'feature', 'fleet/self-improvement', 'fix', 'unknown'] as const;
export type LeverageClass = (typeof LEVERAGE_CLASSES)[number];

/**
 * Precedence: exclusively tests, exclusively documentation, a conventional
 * `docs:` subject (pathless intent beats fleet words in its body), fleet,
 * fix, feature, then unknown. Job id and PR title are intent evidence of the
 * same weight; changed paths stay the stronger signal for test-only/docs.
 */
export function classifyLeverage(paths: readonly string[], jobId: string | null, title?: string | null): LeverageClass {
  const docs = (p: string): boolean => /(^|\/)docs?\//i.test(p) || /(^|\/)(readme|changelog|contributing|license)(\.|$)/i.test(p) || /\.mdx?$/i.test(p);
  if (paths.length && paths.every(isTestPath)) return 'test-only';
  if (paths.length && paths.every(p => isTestPath(p) || docs(p)) && paths.some(docs)) return 'docs';
  const words = `${jobId ?? ''} ${title ?? ''}`.toLowerCase();
  if (!paths.length && /^docs(?:\([^)]*\))?!?:/i.test(title ?? '')) return 'docs';
  if (/fleet|router|queue|dispatch|steward|self.improv|agentnet|\brsi\b|\bbus\b/.test(words) || paths.some(p => /^(src\/core\/fleet\/|contrib\/mac\/|fleet\/)/.test(p))) return 'fleet/self-improvement';
  if (/fix|bug|repair|regression|recover|harden/.test(words)) return 'fix';
  if (/feature|add|build|implement|\bfeat\b/.test(words)) return 'feature';
  if (!paths.length && /\bdocs?\b|readme|changelog/i.test(words)) return 'docs';
  return 'unknown';
}

/**
 * The 24-hour fleet merge mix. `jobsText` accepts the same bounded-tail union
 * as `phm metrics leverage`: a { text, truncated } read reports
 * `sources.jobsTruncated` so counts never imply coverage they do not have.
 *
 * `revertedPrKeys` is the optional standing revert set (`owner/repo#n`, the
 * improve/reverted.ts union): a merge the set records as reverted landed but
 * did not hold, so it leaves every class, total and share count and reports
 * under `reverted` — the same verdict outcome-learning resolves as
 * `reverted`, never a held merge. Absent or null means no join was supplied:
 * every merge counts and `reverted` reports null — unreported, never a
 * guessed zero.
 *
 * `breakagePrKeys` is the optional standing red-master culprit set
 * (`owner/repo#n`, the improve/merge-bisect-backlog.ts union): a merge the
 * set records as a culprit landed and stayed merged — a held merge that
 * observably broke the default branch, the same advisory breakage surface
 * the router tune report carries per cohort. It stays inside every class,
 * total and share count exactly like the tune fold keeps it inside merge
 * rate, and reports under `brokeMaster` — advisory evidence beside the mix,
 * never a discount. Absent or null means no join was supplied: `brokeMaster`
 * reports null — unreported, never a guessed zero.
 */
export function buildLeverageMix(jobsText: LeverageJobsText, prsText: string | null, nowMs = Date.now(), revertedPrKeys?: ReadonlySet<string> | null, breakagePrKeys?: ReadonlySet<string> | null) {
  const since = nowMs - 24 * 60 * 60 * 1000;
  const { ledger, prs, sources } = parseLeverageSources(jobsText, prsText, since, nowMs);
  const merges = new Map<string, { jobId: string | null; title: string | null; paths: string[] }>();
  for (const [key, row] of ledger?.outcomes ?? []) {
    if (row.state === 'MERGED' && row.atMs !== null && row.atMs >= since && row.atMs < nowMs) merges.set(key, { jobId: row.jobId, title: null, paths: [] });
  }
  for (const pr of prs?.rows ?? []) {
    if (pr.mergedAtMs === null || pr.mergedAtMs < since || pr.mergedAtMs >= nowMs) continue;
    const previous = merges.get(pr.key);
    // PR exports enrich fleet ledger rows; unrelated PRs are not fleet evidence.
    if (previous) merges.set(pr.key, { jobId: previous.jobId ?? ledger?.jobByUrl.get(pr.key) ?? null, title: pr.title, paths: pr.files });
  }
  const counts = Object.fromEntries(LEVERAGE_CLASSES.map(k => [k, 0])) as Record<LeverageClass, number>;
  let reverted = 0;
  let brokeMaster = 0;
  for (const [key, merge] of merges) {
    const standingKey = leverageMergeStandingKey(key);
    if (revertedPrKeys != null && standingKey !== null && revertedPrKeys.has(standingKey)) { reverted += 1; continue; }
    // A recorded red-master culprit stays a counted held merge — the same
    // merge the tune fold keeps inside merge rate — and reports under
    // brokeMaster as advisory context, never a discount.
    if (breakagePrKeys != null && standingKey !== null && breakagePrKeys.has(standingKey)) brokeMaster += 1;
    counts[classifyLeverage(merge.paths, merge.jobId, merge.title)]++;
  }
  const total = merges.size - reverted;
  const available = ledger !== null;
  return {
    schema: 'metrics.leverage-mix.v1' as const, window: { since: new Date(since).toISOString(), until: new Date(nowMs).toISOString() },
    sources,
    total: available ? total : null,
    classes: LEVERAGE_CLASSES.map(name => ({ name, count: available ? counts[name] : null, share: available && total ? counts[name] / total : null })),
    improvedShare: available && total && counts.unknown < total ? (counts.feature + counts['fleet/self-improvement'] + counts.fix) / total : null,
    reverted: revertedPrKeys == null || !available ? null : reverted,
    brokeMaster: breakagePrKeys == null || !available ? null : brokeMaster,
  };
}
export type LeverageMix = ReturnType<typeof buildLeverageMix>;

/**
 * Reads the jobs ledger's newest bounded tail (readLedgerTail, the same
 * 16 MiB window every other fleet reader uses) plus an optional gh export.
 * Unreadable files read as missing, never as zero; an oversized ledger reads
 * its tail and reports `sources.jobsTruncated` instead of implying full
 * coverage or refusing the read outright.
 */
export async function readLeverageMix(opts: LeverageSourceOptions = {}): Promise<LeverageMix> {
  // Without --prs the fleet's own merged-PR export is the evidence source:
  // dispatchd refreshes <runs>/metrics/eval-prs.json on a short interval, and
  // its rows carry the PR titles this classifier reads when no file list exists.
  const { jobs, prsText } = await readLeverageInputs({
    ...opts,
    prsPath: opts.prsPath ?? evalPrsExportPath(opts.runsDir ?? runsRoot()),
  });
  const revertedPrKeys = opts.revertedPrKeys === undefined ? standingRevertedPrKeys() : opts.revertedPrKeys;
  const breakagePrKeys = opts.breakagePrKeys === undefined ? await readBreakageKeys(opts) : opts.breakagePrKeys;
  return buildLeverageMix(jobs, prsText, opts.now, revertedPrKeys, breakagePrKeys);
}
