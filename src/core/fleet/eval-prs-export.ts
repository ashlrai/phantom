/**
 * eval-prs-export.ts — the missing producer for `<runs>/metrics/eval-prs.json`.
 *
 * dispatchd's per-tick `_eval_report` probe (contrib/mac/dispatchd.py) runs
 * `phm fleet eval-report --jobs <runs>/metrics/jobs.jsonl --days 30 --json`
 * and appends `--prs <runs>/metrics/eval-prs.json` only while that file
 * exists and its mtime is inside 900 s. fleet_controller.outcome_quality
 * (contrib/mac/fleet_controller.py) turns the report into per-lane
 * post-merge quality weights — the `route.quality.v1` receipts the weight
 * proposals tally as advisory context. Without the export every ledger
 * merge resolves 'pending' or 'unobserved' — 'stable' requires a gh row —
 * so the quality score can only ever see adverse outcomes the signed
 * observation ledger recorded, never the healthy majority, and the
 * designed stable-vs-adverse measurement stays dark. docs/ROUTE-HYSTERESIS.md
 * names the gap: "The host observation job must refresh that export
 * atomically. No export producer or timer is installed by this change."
 *
 * This module is that producer. One bounded `gh pr list --state merged`
 * read per fleet repo yields the gh-shaped rows eval-report's
 * parseGhPullRequests already accepts; the rows are written verbatim —
 * never enriched, trimmed of evidence fields, or re-shaped — so the
 * report's own parser stays the single contract authority.
 *
 * FIELD CHOICE, measured not guessed: the documented heavy export
 * (`files,statusCheckRollup,commits` alongside the scalars) exceeds
 * GitHub's GraphQL node budget at fleet merge volume — `gh pr list`
 * refuses it past ~45 PRs per call on this repository, and the fleet
 * merges ~200 PRs/day, so a 30-day window cannot be fetched that way at
 * all. The light field set used here (`url,number,title,state,mergedAt,
 * mergeCommit,body,headRefOid`) completes in seconds for the whole
 * per-repo cap. Consequences are honest, not hidden: `files` and
 * `commits` stay absent so commitSubjects is empty and overlappingFix
 * never fires — revert evidence still flows through title/body
 * `Revert #N`/`Revert "title"` refs and the observation ledger — and
 * `statusCheckRollup` stays absent so checkState reads 'unknown' exactly
 * as docs/FLEET-VERBS.md already prescribes for standard gh exports
 * (requiredChecks/headSha evidence needs a trustworthy observer the
 * rollup shape does not carry). What the export DOES unlock is the
 * dominant term: 'stable' durability resolution, gh-revert and
 * gh-follow-up title detection, and mergeCommit joins for ledger merges.
 *
 * THE RULES, matching the sibling syncs:
 *   - DRY RUN BY DEFAULT. `apply` false returns the report and writes
 *     nothing; only `apply` true publishes the file, through
 *     writePrivateFileAtomicallyAsync (mode 0600, O_NOFOLLOW temp,
 *     fsync'd rename) so dispatchd never reads a torn export.
 *   - UNKNOWN STAYS UNKNOWN. A missing gh binary reports state 'missing';
 *     a repo whose list read fails or returns non-array JSON reports
 *     'failed'; one failed lookup blocks publication of the whole export.
 *     Repos come from explicit `repos`, or discoverFleetRepos (the same
 *     fleet-surface enumeration outside-pr-outcomes uses) when omitted.
 *   - BOUNDED. Per-repo --limit caps rows (default 1000, gh's practical
 *     page bound); MAX_REPOS bounds the fan-out; MAX_EXPORT_BYTES keeps
 *     the file under eval-report's 16 MiB --prs read cap by dropping the
 *     OLDEST rows first — coverage is newest-merges-first because that
 *     is the band still inside the observation window — and the report
 *     counts every dropped row. A failed validation pass over the
 *     assembled text degrades the whole write to 'error', never a
 *     partial file.
 *   - NEVER THROWS. gh timeouts, spawn failures, parse failures and
 *     write failures come back as report state; the daemon's off-tick
 *     caller treats any non-'written' result as a skip.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { credentialExecFile as execFile } from '../integrations/secrets.js';
import { writePrivateFileAtomicallyAsync } from '../util/private-file-write.js';
import { discoverFleetRepos } from './outside-prs.js';
import { parseGhPullRequests } from './eval-report.js';
import { CLOUD_REPO_PATTERN } from '../cloud/types.js';

export const EVAL_PRS_EXPORT_SCHEMA = 'fleet.eval-prs-export.v1' as const;
/** `<runs>/metrics/eval-prs.json` — the exact path dispatchd's probe stats. */
export const EVAL_PRS_EXPORT_RELATIVE = join('metrics', 'eval-prs.json');
/** gh --json field set: the scalars eval-report's durability/revert folds read. */
export const EVAL_PRS_FIELDS = 'url,number,title,state,mergedAt,mergeCommit,body,headRefOid';
/** eval-report's CLI refuses --prs files over 16 MiB; stay well under it. */
export const MAX_EXPORT_BYTES = 12 * 1024 * 1024;
export const MAX_EVAL_PRS_REPOS = 8;
export const DEFAULT_EVAL_PRS_LIMIT = 1000;
export const DEFAULT_EVAL_PRS_DAYS = 30;
const GH_TIMEOUT_MS = 90_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;
const REPO_LIST_CONCURRENCY = 3;

export const evalPrsExportPath = (runsDir: string): string => join(runsDir, EVAL_PRS_EXPORT_RELATIVE);

export type EvalPrsGhRunner = (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<string | null>;

/** Same spawn shape as outside-prs.ts's realGh: no shell, array args, tight timeout. */
const realGh: EvalPrsGhRunner = (cwd, args, signal) =>
  new Promise((resolveOut) => {
    try {
      execFile('gh', [...args], {
        signal, cwd, timeout: GH_TIMEOUT_MS, encoding: 'utf8', maxBuffer: GH_MAX_BUFFER, windowsHide: true,
        env: { ...process.env, GH_HOST: 'github.com', GH_NO_UPDATE_NOTIFIER: '1', GH_PROMPT_DISABLED: '1', NO_COLOR: '1' },
      }, (err, stdout) => resolveOut(err || typeof stdout !== 'string' ? null : stdout.trim()));
    } catch {
      resolveOut(null);
    }
  });

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function safeJsonArray(raw: string | null): Record<string, unknown>[] | null {
  if (raw === null || raw.length > GH_MAX_BUFFER) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every(isRecord) && parseGhPullRequests(raw).ignored === 0 ? value : null;
  } catch {
    return null;
  }
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length) as R[];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

/** mergedAt as epoch ms for newest-first retention; unparseable sorts last. */
function mergedAtMsOf(row: Record<string, unknown>): number {
  const at = typeof row['mergedAt'] === 'string' ? Date.parse(row['mergedAt']) : Number.NaN;
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

export interface EvalPrsRepoReport {
  repo: string;
  state: 'ok' | 'failed' | 'skipped';
  rows: number;
}

export interface EvalPrsExportReport {
  schema: typeof EVAL_PRS_EXPORT_SCHEMA;
  generatedAt: string;
  /** 'dry-run' | 'written' on success paths; failure states below. */
  state: 'dry-run' | 'written' | 'missing' | 'error' | 'degraded';
  apply: boolean;
  repos: EvalPrsRepoReport[];
  /** Rows after the byte cap; a degraded report counts them without publishing. */
  rows: number;
  /** Rows gh returned across repos before validation/cap. */
  fetchedRows: number;
  /** Rows rejected during final validation of the assembled text. */
  ignoredRows: number;
  /** Oldest rows dropped to honor MAX_EXPORT_BYTES. */
  droppedRows: number;
  bytes: number;
  path: string | null;
  detail: string | null;
}

export interface ExportEvalPrsOptions {
  /** Runs dir holding metrics/eval-prs.json; required, never guessed. */
  runsDir: string;
  /** Explicit owner/name repos; omitted discovers the fleet surface. */
  repos?: readonly string[];
  /** Look-back for the merged:>= search (default 30, the dispatchd probe's window). */
  days?: number;
  /** gh --limit per repo (default 1000, capped there). */
  limit?: number;
  /** false = report only, write nothing (default). true publishes the file. */
  apply?: boolean;
  gh?: EvalPrsGhRunner;
  now?: () => Date;
  /** Repo discovery override (tests); default discoverFleetRepos. */
  discoverRepos?: (signal?: AbortSignal) => Promise<readonly string[]>;
  signal?: AbortSignal;
  workspaceDir?: string;
}

/**
 * Produce `<runsDir>/metrics/eval-prs.json`. Never throws; every failure
 * mode lands in `state`/`detail` with rows honestly counted.
 */
export async function exportEvalPrs(opts: ExportEvalPrsOptions): Promise<EvalPrsExportReport> {
  const now = opts.now ?? (() => new Date());
  const generatedAt = now().toISOString();
  const runsDir = opts.runsDir;
  const target = evalPrsExportPath(runsDir);
  const base = (state: EvalPrsExportReport['state'], detail: string | null): EvalPrsExportReport => ({
    schema: EVAL_PRS_EXPORT_SCHEMA, generatedAt, state, apply: opts.apply === true,
    repos: [], rows: 0, fetchedRows: 0, ignoredRows: 0, droppedRows: 0, bytes: 0, path: null, detail,
  });

  const signal = opts.signal;
  const cancelled = (): EvalPrsExportReport => base('error', 'export cancelled');
  if (signal?.aborted) return cancelled();

  let repos = opts.repos;
  let discoveryDegraded = false;
  if (repos === undefined) {
    try {
      if (opts.discoverRepos !== undefined) {
        repos = await opts.discoverRepos(signal);
      } else {
        const discovery = await discoverFleetRepos({ runsDir, workspaceDir: opts.workspaceDir });
        repos = [...discovery.repoCwds.keys()];
        discoveryDegraded = discovery.degraded;
      }
    } catch {
      return signal?.aborted ? cancelled() : base('error', 'repo discovery failed');
    }
  }
  if (signal?.aborted) return cancelled();
  const uniqueRepos = [...new Set(repos.filter((r) => typeof r === 'string' && CLOUD_REPO_PATTERN.test(r)))];
  const validRepos = uniqueRepos.slice(0, MAX_EVAL_PRS_REPOS);
  discoveryDegraded ||= uniqueRepos.length > validRepos.length;
  if (opts.apply === true && repos.some((r) => typeof r !== 'string' || !CLOUD_REPO_PATTERN.test(r))) {
    return base('error', 'invalid owner/name repo in export scope');
  }
  if (validRepos.length === 0) return base('error', 'no valid owner/name repos');

  const gh = opts.gh ?? realGh;
  const workspaceDir = opts.workspaceDir ?? process.cwd();
  const readGh = async (args: readonly string[]): Promise<string | null> => {
    if (signal?.aborted) return null;
    try { return await gh(workspaceDir, args, signal); } catch { return null; }
  };
  const version = await readGh(['--version']);
  if (signal?.aborted) return cancelled();
  if (version === null) return base('missing', 'gh not available');

  const days = Math.min(90, Math.max(1, Math.floor(opts.days ?? DEFAULT_EVAL_PRS_DAYS) || DEFAULT_EVAL_PRS_DAYS));
  const sinceDate = new Date(now().getTime() - days * 86_400_000).toISOString().slice(0, 10);
  const limit = Math.min(1000, Math.max(1, Math.floor(opts.limit ?? DEFAULT_EVAL_PRS_LIMIT) || DEFAULT_EVAL_PRS_LIMIT));

  const repoReports: EvalPrsRepoReport[] = [];
  const rows: Record<string, unknown>[] = [];
  let fetchedRows = 0;
  const perRepo = await mapConcurrent(validRepos, REPO_LIST_CONCURRENCY, async (repo) => {
    const args = ['pr', 'list', '--repo', repo, '--state', 'merged', '--search', `merged:>=${sinceDate}`,
      '--limit', String(limit), '--json', EVAL_PRS_FIELDS];
    const parsed = safeJsonArray(await readGh(args));
    return { repo, parsed };
  });
  if (signal?.aborted) return cancelled();
  for (const { repo, parsed } of perRepo) {
    if (parsed === null) {
      repoReports.push({ repo, state: 'failed', rows: 0 });
      continue;
    }
    fetchedRows += parsed.length;
    rows.push(...parsed);
    repoReports.push({ repo, state: 'ok', rows: parsed.length });
  }

  // Newest merges first: the band still inside the 72 h observation window
  // is what the quality score resolves next, so the byte cap drops the
  // oldest rows — never silently, the report counts them.
  rows.sort((a, b) => mergedAtMsOf(b) - mergedAtMsOf(a));
  const encoder = new TextEncoder();
  const byteSize = (count: number): number => encoder.encode(JSON.stringify(rows.slice(0, count))).length + 1;
  // Binary-search the newest-first prefix that fits the cap; each probe
  // re-serializes at most MAX_EXPORT_BYTES, so this stays bounded.
  let keep = rows.length;
  if (byteSize(keep) > MAX_EXPORT_BYTES) {
    let lo = 0;
    let hi = keep;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (byteSize(mid) <= MAX_EXPORT_BYTES) lo = mid; else hi = mid - 1;
    }
    keep = lo;
  }
  const droppedRows = rows.length - keep;
  if (keep < rows.length) rows.length = keep;
  const text = `${JSON.stringify(rows)}\n`;
  const validation = parseGhPullRequests(text);
  const bytes = encoder.encode(text).length;
  const failedRepos = repoReports.filter((r) => r.state === 'failed').length;
  const state: EvalPrsExportReport['state'] =
    failedRepos === repoReports.length || validation.ignored > 0 ? 'error'
    : failedRepos > 0 || discoveryDegraded ? 'degraded'
    : opts.apply === true ? 'written' : 'dry-run';
  const report: EvalPrsExportReport = {
    schema: EVAL_PRS_EXPORT_SCHEMA, generatedAt, state, apply: opts.apply === true,
    repos: repoReports, rows: validation.rows.length, fetchedRows,
    ignoredRows: validation.ignored, droppedRows, bytes,
    path: null,
    detail: validation.ignored > 0 ? 'merged export validation failed'
      : failedRepos === repoReports.length ? 'every repo read failed'
      : failedRepos > 0 ? 'one or more repo reads failed; export not published'
      : discoveryDegraded ? 'repo discovery incomplete; export not published' : null,
  };
  if (state !== 'written') return report;

  try {
    signal?.throwIfAborted();
    await mkdir(join(runsDir, 'metrics'), { recursive: true, mode: 0o700 });
    signal?.throwIfAborted();
    await writePrivateFileAtomicallyAsync(`${target}.${randomUUID()}.tmp`, target, text, {
      anchorPath: runsDir, label: 'eval PRs export', beforePublish: () => signal?.throwIfAborted(),
    });
    report.path = target;
  } catch (err) {
    report.state = 'error';
    report.detail = signal?.aborted ? 'export cancelled' : `write failed: ${err instanceof Error ? err.message.slice(0, 160) : 'unknown'}`;
    report.path = null;
  }
  return report;
}
