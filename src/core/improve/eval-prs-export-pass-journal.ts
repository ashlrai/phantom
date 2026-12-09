/**
 * eval-prs-export-pass-journal.ts — per-pass journal of the daemon's
 * merged-PR export producer.
 *
 * The daemon's `eval-prs-export` off-tick job (src/core/daemon/loop.ts)
 * runs exportEvalPrs (src/core/fleet/eval-prs-export.ts) on a wall-clock
 * interval (default 10 min, inside dispatchd's 900 s freshness bound)
 * which discovers the fleet repos, runs one bounded
 * `gh pr list --state merged` read per repo and atomically refreshes
 * <runs>/metrics/eval-prs.json — the gh-shaped export dispatchd's
 * eval-report probe feeds `phm fleet eval-report --prs` and, through
 * it, the fleet controller's post-merge quality weights (the channel
 * community merges reach route quality through). Its whole
 * EvalPrsExportReport — {state, detail, apply, per-repo read states,
 * rows/fetchedRows/droppedRows/bytes tallies} — was returned to the
 * tick wrapper and reduced to the ok/degraded/skipped verdict the tick
 * ledger keeps: a pass whose repo discovery went incomplete, whose gh
 * reads partially failed, whose repos hit the row limit or whose byte
 * cap dropped rows threw a bare detail string and lost every tally,
 * and a pass that wrote an EMPTY export — every scoped repo reading
 * cleanly yet returning zero merged PRs in the window — recorded ok
 * identically to one carrying hundreds of rows.
 *
 * appendEvalPrsExportPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-eval-prs-export.jsonl
 * — healthy passes included, so the journal doubles as the pass's
 * heartbeat — and appendEvalPrsExportPassError journals a pass that
 * threw before reporting. eval-prs-export-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the producer's
 * own report fields — the only place that parses them):
 *  - 'pass-error'      — the pass reported state:'error' (repo
 *                        discovery failed, no valid owner/name repos in
 *                        scope, an invalid repo in the export scope,
 *                        every repo read failed, the atomic write
 *                        failed or the pass was cancelled — the
 *                        producer's bounded detail text rides detail)
 *                        or threw before reporting
 *                        (appendEvalPrsExportPassError). A reported
 *                        error's tallies are partial and never printed
 *                        as measured.
 *  - 'export-degraded' — the pass reported state:'degraded': the
 *                        export that landed (or the dry-run preview)
 *                        is incomplete evidence — repo discovery
 *                        incomplete, one or more repo gh reads failed,
 *                        a repo reached the row limit gh cannot
 *                        distinguish from a truncated page, or the
 *                        byte cap dropped fetched rows. eval-prs.json
 *                        is missing merges the post-merge quality
 *                        weights should see; the producer's detail
 *                        names which bound tripped and the failed repo
 *                        names ride detail.
 *  - 'empty-export'    — state:'written' or 'dry-run' with rows:0:
 *                        every scoped repo read cleanly yet the export
 *                        carries zero merged PRs in the window — either
 *                        the fleet genuinely had no merges (a designed
 *                        quiet state) or the gh read returns
 *                        valid-but-empty evidence (renamed or
 *                        transferred repos, search drift, an auth scope
 *                        that lists but cannot see merges), and the
 *                        tallies alone cannot tell those apart (the
 *                        weight-replay 'empty-dataset' precedent).
 *
 * Designed absences emit NO signal: state:'missing' (gh not available
 * on the daemon's PATH — the pass completes its designed skip and the
 * previous export ages out under dispatchd's own freshness bound, the
 * same call the tick wrapper's skipTickPhase makes), apply:false
 * previews outside the daemon (unreachable on the cadence — apply is
 * always true there), and a pass over a fleet with self-improvement
 * off — the job launches on its own wall-clock interval regardless,
 * but a stopped daemon journals nothing anywhere, which is expected
 * silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the producer's detail string formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded detail text only —
 * its partial tallies are untrusted and never printed as measured.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { EvalPrsExportReport } from '../fleet/eval-prs-export.js';

/** Journal path relative to the runs dir: metrics/improve-eval-prs-export.jsonl. */
export const EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-eval-prs-export.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the pass-level keys. */
export const EVAL_PRS_EXPORT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EVAL_PRS_EXPORT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 14;
/** Producer detail text kept inside a row's detail before the shared scrub/bound. */
const MAX_PRODUCER_DETAIL_CHARS = 160;
/** Failed repo names quoted inside detail — bounded by MAX_EVAL_PRS_REPOS upstream, capped again here. */
const MAX_FAILED_REPO_NAMES = 4;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function evalPrsExportRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: evalPrsExportRunsDir()). */
export function evalPrsExportPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? evalPrsExportRunsDir(), EVAL_PRS_EXPORT_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads; the degraded verdict and the empty-export verdict are
 * mutually exclusive by construction (a degraded pass never reaches the
 * clean-read branch) so declaration order fixes the row.
 */
function classifyPass(report: EvalPrsExportReport): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EVAL_PRS_EXPORT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (report.state === 'error') {
    signal('pass-error');
  } else {
    if (report.state === 'degraded') signal('export-degraded');
    // The empty-export verdict needs the producer's own completeness
    // evidence: 'written'/'dry-run' mean every scoped repo read 'ok',
    // discovery was complete and no truncation bound tripped — a zero
    // row count over clean reads is a genuine quiet window or
    // valid-but-empty gh evidence, which the tallies cannot tell apart.
    // A degraded or failed pass never reaches it — 'export-degraded' or
    // 'pass-error' already names the dark channel — and an unreported
    // rows count stays silent: unknown is not an empty export.
    if ((report.state === 'written' || report.state === 'dry-run') && report.rows === 0) {
      signal('empty-export');
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(report: EvalPrsExportReport): string {
  // A report outside its contract (a partial mock or a foreign caller)
  // leaves the repo tallies unreported rather than crashing the pass
  // journal or printing a fabricated zero.
  const repos = Array.isArray(report.repos) ? report.repos : undefined;
  const failed = repos?.filter((repo) => repo.state === 'failed').map((repo) => repo.repo) ?? [];
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', report.state],
    ['apply', report.apply],
    ['repos', repos?.length],
    ['repoFailed', repos === undefined ? undefined : failed.length],
    ['rows', report.rows],
    ['fetched', report.fetchedRows],
    ['dropped', report.droppedRows],
    ['bytes', report.bytes],
    ['detail', typeof report.detail === 'string' && report.detail !== '' ? report.detail.slice(0, MAX_PRODUCER_DETAIL_CHARS) : undefined],
  ];
  const line = parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  if (failed.length === 0) return line;
  const names = failed.slice(0, MAX_FAILED_REPO_NAMES).join(',');
  const suffix = failed.length > MAX_FAILED_REPO_NAMES ? `${names},+${failed.length - MAX_FAILED_REPO_NAMES}` : names;
  return `${line} failedRepos=${suffix}`;
}

/** One journaled pass row — the contract eval-prs-export-pass-backlog.ts validates. */
export interface EvalPrsExportPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(report: EvalPrsExportReport, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (report.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendEvalPrsExportRow(
  row: EvalPrsExportPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? evalPrsExportPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed eval-prs-export pass
 * (exportEvalPrs). A pass over an armed fleet whose gh reads all
 * succeeded journals a clean heartbeat row — the row records what the
 * pass saw and a designed absence (gh missing on the host, a quiet
 * fleet window) is not adverse evidence.
 */
export function appendEvalPrsExportPass(
  report: EvalPrsExportReport,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(report);
  // A reported 'error' measured nothing trustworthy — the producer's
  // own bounded detail text is the detail, never the partial tallies.
  const detail = report.state === 'error'
    ? [`error=${(report.detail ?? 'eval-prs-export failed').slice(0, MAX_PRODUCER_DETAIL_CHARS)}`]
    : [tallyDetail(report)];
  appendEvalPrsExportRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(report, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, EVAL_PRS_EXPORT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendEvalPrsExportPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendEvalPrsExportRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, EVAL_PRS_EXPORT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
