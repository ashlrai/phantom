import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { foldJobsLedger, parseGhPullRequests, prKeyOf, type EvalReportJobsRead } from '../fleet/eval-report.js';
import { MERGE_BISECT_TAIL_BYTES, redMasterBreakageKeys, RED_MASTER_JOURNAL_RELATIVE } from '../improve/merge-bisect-backlog.js';
import { prKey } from '../improve/lesson-trial.js';
import { standingRevertedPrKeys } from '../improve/reverted.js';
import { readLedgerTail } from '../router/outcomes.js';
import { runsRoot } from '../fleet/ledger-lines.js';
import type { MergeClass } from './leverage-class-types.js';

export { MERGE_CLASSES, type MergeClass } from './leverage-class-types.js';
export interface MergeFacts { title?: string | null; jobId?: string | null; paths?: readonly string[] }

const HOUR = 3_600_000;
export const isTestPath = (p: string): boolean => /(^|\/)(__tests__|tests?|fixtures?)(\/|$)|\.(test|spec)\.[^/]+$/i.test(p);
const isDoc = (p: string): boolean => /(^|\/)docs?\//i.test(p) || /(^|\/)(readme|changelog|contributing|license|llms)(\.|$)/i.test(p) || /\.mdx?$/i.test(p);
const FLEET_WORDS = /dispatch|router|routing|merge|pool|guardian|self.?improv|\brsi\b|fleet|\bbus\b|steward|queue|autopilot|agentnet|recut/i;
const PRODUCT_WORDS = /desktop|phone|mobile|channel|\bcli\b|verse|slack|sms|\bphm\b|\bui\b/i;
const DOC_WORDS = /\bdocs?\b|readme|changelog/i;
const FILLER_WORDS = /link.?check|one.?test|\bfiller\b/i;
const FLEET_PATH = /^(src\/core\/(fleet|dispatch\w*|router\w*|routing\w*|queue\w*|guardian|autonomy|autopilot|inbox|merge\w*|steward|agentnet|daemon|bridge|swarm|publish)\b|src\/fleet\/|contrib\/|scripts\/fleet)/;
const PRODUCT_PATH = /^(src\/(web-ui|cli|tui|raycast)\/|src\/core\/(desktop|mobile|comms\w*|connectors|verse|bots|ask\w*|app-)|apps?\/|desktop\/)/;

/**
 * Pure. Order of evidence: docs-only paths, one lone test or a link check (filler),
 * then job id and title words (intent), then changed paths. No evidence means unknown.
 */
export function classifyMerge(facts: MergeFacts): MergeClass {
  const paths = facts.paths ?? [];
  const words = `${facts.jobId ?? ''} ${facts.title ?? ''}`;
  if (paths.length && paths.every(isDoc)) return 'docs';
  if (FILLER_WORDS.test(words) || (paths.length === 1 && isTestPath(paths[0]!))) return 'filler';
  if (FLEET_WORDS.test(words)) return 'fleet';
  if (PRODUCT_WORDS.test(words)) return 'product';
  if (paths.some(p => !isTestPath(p) && FLEET_PATH.test(p))) return 'fleet';
  if (paths.some(p => !isTestPath(p) && PRODUCT_PATH.test(p))) return 'product';
  if (DOC_WORDS.test(words) && !paths.length) return 'docs';
  return 'unknown';
}

type Counts = Record<MergeClass, number>;
const empty = (): Counts => ({ fleet: 0, product: 0, docs: 0, filler: 0, unknown: 0 });

/**
 * What a jobsText input may carry: raw ledger text, or the newest bounded
 * tail plus its cut flag (`truncated` true exactly when older bytes were not
 * read). A bare string is a complete, untruncated read — the same union the
 * fleet eval report accepts.
 */
export type LeverageJobsText = string | EvalReportJobsRead | null;

/** Bare string means a complete read; { text, truncated } carries the tail cut flag; null is no ledger. */
const normalizeLeverageJobs = (jobsText: LeverageJobsText): EvalReportJobsRead | null =>
  jobsText === null ? null
    : typeof jobsText === 'string' ? { text: jobsText, truncated: false }
    : jobsText;

export function parseLeverageSources(jobsText: LeverageJobsText, prsText: string | null, since: number, nowMs: number) {
  const jobsRead = normalizeLeverageJobs(jobsText);
  const ledger = jobsRead === null ? null : foldJobsLedger(jobsRead.text, since, nowMs);
  const prs = prsText === null ? null : parseGhPullRequests(prsText);
  return {
    ledger,
    prs,
    sources: {
      jobs: !ledger ? 'missing' : ledger.counts.ignored ? 'degraded' : 'available',
      /** True when the jobs ledger exceeded the retained tail: merge counts cover only the newest bytes. */
      jobsTruncated: jobsRead?.truncated ?? false,
      pullRequests: !prs ? 'missing' : prs.ignored ? 'degraded' : 'available',
    },
  };
}

/**
 * `owner/repo#n` standing-set key for one merge-map key — the canonical PR
 * URL `foldJobsLedger` and `parseGhPullRequests` produce. `job:<id>` keys
 * and non-URL values name no pull request, so they join nothing: a merge
 * whose PR identity the ledger never recorded stays counted, never guessed
 * reverted.
 */
export function leverageMergeStandingKey(key: string): string | null {
  const pr = prKeyOf(key);
  return pr === null ? null : prKey(pr.repo, pr.number);
}

/**
 * `phm metrics leverage`: merges in the last `hours` hours, counted per class per hour.
 * Titles and paths come from an optional gh export; without one only the job id is read, so more merges show as unknown.
 * `leverageShare` is (fleet + product) / all merges, unknowns included; null when nothing merged.
 * A bounded jobs tail reports `sources.jobsTruncated` — merge counts then cover only the newest ledger bytes.
 *
 * `revertedPrKeys` is the optional standing revert set (`owner/repo#n`, the
 * improve/reverted.ts union every sibling outcome consumer joins): a merge
 * the set records as reverted landed but did not hold — the same verdict
 * outcome-learning resolves as `reverted`, never a held merge — so it leaves
 * every class, per-hour, total and share count and reports under `reverted`
 * instead. Absent or null means no join was supplied: every merge counts and
 * `reverted` reports null — unreported, never a guessed zero.
 *
 * `breakagePrKeys` is the optional standing red-master culprit set
 * (`owner/repo#n`, the improve/merge-bisect-backlog.ts union the outcome
 * fold's `breakagePrKeys` joins): a merge the set records as a culprit
 * landed and stayed merged — it is a held merge that observably broke the
 * default branch, the same post-merge breakage surface the router tune
 * report carries per cohort as advisory context that never feeds the
 * weight. It therefore stays inside every class, per-hour, total and share
 * count exactly like the tune fold keeps it inside merge rate, and reports
 * under `brokeMaster` as the count of counted merges carrying that
 * recorded breakage — advisory evidence beside the leverage share, never
 * a discount. Absent or null means no join was supplied: `brokeMaster`
 * reports null — unreported, never a guessed zero.
 */
export function buildLeverageReport(jobsText: LeverageJobsText, prsText: string | null, nowMs = Date.now(), hours = 24, revertedPrKeys?: ReadonlySet<string> | null, breakagePrKeys?: ReadonlySet<string> | null) {
  const since = nowMs - hours * HOUR;
  const { ledger, prs, sources } = parseLeverageSources(jobsText, prsText, since, nowMs);
  const merges = new Map<string, MergeFacts & { at: number }>();
  for (const [key, row] of ledger?.outcomes ?? []) {
    if (row.state === 'MERGED' && row.atMs !== null && row.atMs >= since && row.atMs < nowMs) merges.set(key, { at: row.atMs, jobId: row.jobId });
  }
  for (const pr of prs?.rows ?? []) {
    const known = merges.get(pr.key);
    if (known) merges.set(pr.key, { ...known, jobId: known.jobId ?? ledger?.jobByUrl.get(pr.key) ?? null, title: pr.title, paths: pr.files });
    else if (!ledger && pr.mergedAtMs !== null && pr.mergedAtMs >= since && pr.mergedAtMs < nowMs) merges.set(pr.key, { at: pr.mergedAtMs, title: pr.title, paths: pr.files });
  }
  const known = ledger !== null || prs !== null;
  const totals = empty();
  const buckets = Array.from({ length: hours }, (_, i) => ({ start: new Date(since + i * HOUR).toISOString(), counts: empty() }));
  let reverted = 0;
  let brokeMaster = 0;
  for (const [key, merge] of merges) {
    const standingKey = leverageMergeStandingKey(key);
    if (revertedPrKeys != null && standingKey !== null && revertedPrKeys.has(standingKey)) { reverted += 1; continue; }
    // A recorded red-master culprit stays a counted held merge — the same
    // merge the tune fold keeps inside merge rate — and reports under
    // brokeMaster as advisory context, never a discount.
    if (breakagePrKeys != null && standingKey !== null && breakagePrKeys.has(standingKey)) brokeMaster += 1;
    const cls = classifyMerge(merge);
    totals[cls]++;
    buckets[Math.min(hours - 1, Math.floor((merge.at - since) / HOUR))]!.counts[cls]++;
  }
  const total = merges.size - reverted;
  return {
    schema: 'metrics.leverage.v1' as const,
    known, hours, since: new Date(since).toISOString(), until: new Date(nowMs).toISOString(),
    sources,
    total: known ? total : null,
    totals: known ? totals : null,
    leverageShare: known && total ? (totals.fleet + totals.product) / total : null,
    perHour: known ? buckets : null,
    reverted: revertedPrKeys == null || !known ? null : reverted,
    brokeMaster: breakagePrKeys == null || !known ? null : brokeMaster,
  };
}
export type LeverageReport = ReturnType<typeof buildLeverageReport>;

export interface LeverageSourceOptions {
  prsPath?: string;
  runsDir?: string;
  now?: number;
  /**
   * Injected jobs-ledger read — raw text or a bounded tail plus its cut flag;
   * skips the jobs.jsonl read when set. Null reports an absent ledger.
   */
  jobs?: LeverageJobsText;
  /**
   * Standing revert keys (`owner/repo#n`, the improve/reverted.ts union)
   * the merge counts discount — a recorded revert did not hold, so the
   * merge leaves the class/share counts and reports under `reverted`.
   * Absent resolves `standingRevertedPrKeys()`; explicit null disables the
   * join and reports `reverted` null — unreported, never a guessed zero.
   */
  revertedPrKeys?: ReadonlySet<string> | null;
  /**
   * Standing red-master culprit keys (`owner/repo#n`, the
   * improve/merge-bisect-backlog.ts union) the merge counts annotate — a
   * recorded culprit is a held merge that broke the default branch, so it
   * stays inside every class/total/share count and reports under
   * `brokeMaster` as advisory context. Absent resolves the
   * `<runs>/metrics/red-master.jsonl` tail; explicit null disables the
   * join and reports `brokeMaster` null — unreported, never a guessed
   * zero. An unreadable or missing journal resolves null too: absent
   * evidence is unreported, not an empty set read as zero.
   */
  breakagePrKeys?: ReadonlySet<string> | null;
}

export interface ReadLeverageReportOptions extends LeverageSourceOptions {
  hours?: number;
}

/**
 * Reads the jobs ledger's newest bounded tail (readLedgerTail, the same
 * 16 MiB window every other fleet reader uses) plus an optional gh export.
 * Unreadable files read as missing, never as zero; an oversized ledger reads
 * its tail and reports `sources.jobsTruncated` instead of implying full
 * coverage or refusing the read outright.
 */
export async function readLeverageInputs(opts: LeverageSourceOptions = {}): Promise<{ jobs: LeverageJobsText; prsText: string | null }> {
  let jobs = opts.jobs;
  if (jobs === undefined) {
    const tail = await readLedgerTail(join(opts.runsDir ?? runsRoot(), 'metrics', 'jobs.jsonl'));
    jobs = tail.state === 'read' ? { text: tail.text, truncated: tail.truncated } : null;
  }
  let prsText: string | null = null;
  if (opts.prsPath) {
    try { prsText = readFileSync(opts.prsPath, 'utf8'); } catch { prsText = null; }
  }
  return { jobs, prsText };
}

/**
 * The standing red-master culprit set behind the `brokeMaster` advisory —
 * the same bounded no-follow tail read every sibling outcome consumer
 * applies to `<runs>/metrics/red-master.jsonl`. Only a clean 'read' tail
 * contributes keys; a missing, unreadable or non-file journal resolves
 * null so the report marks breakage unreported rather than reading an
 * absent journal as a measured zero.
 */
export async function readBreakageKeys(opts: LeverageSourceOptions = {}): Promise<ReadonlySet<string> | null> {
  const tail = await readLedgerTail(join(opts.runsDir ?? runsRoot(), RED_MASTER_JOURNAL_RELATIVE), MERGE_BISECT_TAIL_BYTES);
  return tail.state === 'read' ? redMasterBreakageKeys(tail.text) : null;
}

export async function readLeverageReport(opts: ReadLeverageReportOptions = {}): Promise<LeverageReport> {
  const { jobs, prsText } = await readLeverageInputs(opts);
  const revertedPrKeys = opts.revertedPrKeys === undefined ? standingRevertedPrKeys() : opts.revertedPrKeys;
  const breakagePrKeys = opts.breakagePrKeys === undefined ? await readBreakageKeys(opts) : opts.breakagePrKeys;
  return buildLeverageReport(jobs, prsText, opts.now, opts.hours, revertedPrKeys, breakagePrKeys);
}
