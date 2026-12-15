/**
 * ci-rerun-pass-journal.ts — per-pass journal of the daemon's
 * probable-flake rerun pass.
 *
 * The daemon's `ci-rerun` off-tick job (src/core/daemon/loop.ts) runs
 * runCiRerunMaintenance (src/core/fleet/ci-rerun.ts) on its own
 * wall-clock interval (ciRerun.intervalMinutes, default 10) for every
 * configured ciRerun.repos entry: it analyzes each repo's CI baseline,
 * fires `gh run rerun --failed` on probable-flake groups under the
 * durable dedup and hourly cap, queues shared-baseline and recurring-
 * flake fixes, and polls fired reruns for their pass/fail/inconclusive
 * verdicts — journaling every attempt, call result and verdict to
 * <ashlrHome>/ci-reruns/journal.jsonl and the whole per-repo status to
 * ci-reruns/status.json. Its returned status — {lastRunAt, status,
 * repos: {<repo>: {groups, attempted, ok, failed, skippedDuplicate,
 * skippedCap, queued, flakeFixesQueued, recurringFlakes,
 * verdictsPending, verdictsResolved, queueBlocked, errors, passError?,
 * prsFreshness?, prsUnknown?, masterKnown?, degradedReads?}}}
 * — was then reduced to one check in the tick wrapper: any repo whose
 * passError was set failed the tick phase, and everything else was
 * discarded. A pass whose analyzer kept reporting degraded evidence
 * reads (report.errors — gh API failures, invalid metadata, incomplete
 * pages, capped PR lists), whose per-repo maintenance kept throwing
 * into passError while sibling repos stayed healthy, or whose verdict
 * polling backlog kept growing looked identical to a healthy quiet
 * interval — status.json keeps only the LAST pass, so the tick ledger
 * kept only the newest error, and ci-rerun-backlog reads journal.jsonl
 * rows that a pass dying before its first append never writes.
 *
 * appendCiRerunPass closes it the way the sibling pass journals do:
 * EVERY completed pass appends one bounded {v:1, at, state, signals[],
 * detail} row to <runsDir>/metrics/improve-ci-rerun.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and appendCiRerunPassError journals a pass that threw before
 * reporting. ci-rerun-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * status fields — the only place that parses them):
 *  - 'pass-error'       — the pass threw before reporting
 *                         (appendCiRerunPassError): a module load or
 *                         deadline failure inside the tick wrapper.
 *                         The pass never measured anything — tallies
 *                         stay inside detail only, unknown never
 *                         zeroed.
 *  - 'repo-pass-error'  — one or more configured repos recorded
 *                         passError: that repo's WHOLE maintenance
 *                         pass threw (analyzer crash, an error
 *                         escaping the per-repo catch, a maintenance
 *                         failure) — distinct from report.errors,
 *                         the analyzer's own partial-input markers.
 *                         The daemon job then fails the tick phase
 *                         naming the repo; the scrubbed repo names
 *                         ride detail.
 *  - 'repo-errors'      — one or more repos whose pass COMPLETED
 *                         recorded errors[] entries: the analyzer's
 *                         own partial-input markers — gh API read
 *                         failures, invalid run/job metadata,
 *                         incomplete pages, 'open PRs unreadable',
 *                         'invalid PR list' or 'PR list capped at
 *                         100'. The pass still produced a report,
 *                         but its groups, freshness and master
 *                         verdicts are partial — recurring degraded
 *                         evidence reads mean the analyzer's inputs
 *                         are chronically incomplete while every
 *                         pass reports ok. A repo whose pass threw
 *                         is excluded: its errors[] also carries the
 *                         passError message itself (the catch pushes
 *                         it there), so the throw is repo-pass-
 *                         error's cell, not degraded-read evidence.
 *  - 'repo-degraded-reads' — one or more completed repos recorded
 *                         degradedReads tallies above zero: the
 *                         analyzer's own count of evidence reads it
 *                         could not complete — workflow-runs lists,
 *                         job logs, the master ref, or failure logs
 *                         no parser could read — the reads behind
 *                         the freshness and master verdicts that
 *                         errors[] never names.
 *  - 'repo-master-unproven' — one or more completed repos recorded
 *                         masterKnown 0: master evidence could not
 *                         prove the tip's checks, so every
 *                         shared-baseline verdict rests on an
 *                         unproven master.
 *  - 'repo-prs-unverified' — one or more completed repos recorded
 *                         every freshness verdict 'unknown' (and at
 *                         least one): no open PR's check evidence
 *                         reached the analyzer's grouping — the
 *                         structural dark-sensor signature a renamed
 *                         or disabled workflow leaves even when
 *                         every read succeeds.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon
 * caller does not journal aborted passes — status:'aborted' only
 * ever rides detail if a foreign caller hands one in), queueBlocked
 * (shared-baseline or flake fixes wanted to queue but the standing-
 * authority or KILL gate refused — a deliberate operator hold, the
 * same call the sibling feeds make for policy gates), per-repo
 * skippedDuplicate/skippedCap tallies (the dedup and hourly cap
 * working as designed), verdictsPending growth (the unresolved-
 * verdict evidence ci-rerun-backlog already folds from journal.jsonl),
 * and a pass over a fleet with ciRerun.repos unconfigured — the job
 * simply does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the status's own fields, detail is the summed
 * per-repo tallies plus the adverse repo names formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A field a repo never
 * recorded contributes nothing to its sum and is omitted from detail
 * rather than printed as a fabricated zero. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the
 * pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { runCiRerunMaintenance } from '../fleet/ci-rerun.js';
import { scrubSecrets } from '../util/scrub.js';

/** The status object runCiRerunMaintenance resolves — its per-repo records are the pass's own tallies. */
export type CiRerunPassStatus = Awaited<ReturnType<typeof runCiRerunMaintenance>>;

/** Journal path relative to the runs dir: metrics/improve-ci-rerun.jsonl. */
export const CI_RERUN_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-ci-rerun.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the pass-level keys. */
export const CI_RERUN_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const CI_RERUN_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 20;
/** Adverse repo names quoted inside detail before the remainder is elided. */
const MAX_DETAIL_REPO_NAMES = 4;
/** First passError message quoted inside detail, before scrubbing and the detail cap. */
const MAX_PASS_ERROR_CHARS = 140;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function ciRerunRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: ciRerunRunsDir()). */
export function ciRerunPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? ciRerunRunsDir(), CI_RERUN_PASS_JOURNAL_RELATIVE);
}

type RepoStatus = CiRerunPassStatus['repos'][string];

const DEGRADED_READ_KEYS = ['runsLists', 'jobLogs', 'masterRef', 'failureLogs'] as const;

/**
 * Total degraded evidence reads a repo recorded; undefined when it
 * reported none — status.json is unvalidated JSON, so only finite
 * non-negative counters count and an absent block stays unreported,
 * never a fabricated zero.
 */
function degradedReadsTotal(degraded: RepoStatus['degradedReads']): number | undefined {
  if (typeof degraded !== 'object' || degraded === null) return undefined;
  let total = 0;
  let seen = false;
  for (const key of DEGRADED_READ_KEYS) {
    const value = degraded[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) { total += value; seen = true; }
  }
  return seen ? total : undefined;
}

/** The status's per-repo records as a bounded entry list; a foreign partial status yields none. */
function repoEntries(status: CiRerunPassStatus): Array<readonly [string, RepoStatus]> {
  const repos: Record<string, RepoStatus> = typeof status.repos === 'object' && status.repos !== null ? status.repos : {};
  return Object.entries(repos).filter((entry): entry is [string, RepoStatus] =>
    typeof entry[1] === 'object' && entry[1] !== null);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure first (only reachable through appendCiRerunPassError — a
 * completed status never reports 'error'), then the per-repo evidence
 * cells in passError-then-errors-then-verdict order so the same status
 * always yields the same row.
 */
function classifyPass(status: CiRerunPassStatus): { signals: string[]; passErrorRepos: string[]; errorRepos: string[]; degradedRepos: string[]; masterUnprovenRepos: string[]; prsUnverifiedRepos: string[]; degradedReadsSum: number | undefined; firstPassError?: string } {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= CI_RERUN_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  const entries = repoEntries(status);
  const passErrorRepos = entries
    .filter(([, repo]) => typeof repo.passError === 'string' && repo.passError !== '')
    .map(([name]) => name);
  // A repo whose pass threw also has its failure message inside
  // errors[] — repo-pass-error already names that cell, so degraded-
  // read evidence counts only repos whose pass completed.
  const passErrorSet = new Set(passErrorRepos.map((name) => name.toLowerCase()));
  const completed = entries.filter(([name]) => !passErrorSet.has(name.toLowerCase()));
  const errorRepos = completed
    .filter(([, repo]) => Array.isArray(repo.errors) && repo.errors.length > 0)
    .map(([name]) => name);
  const degradedRepos = completed
    .filter(([, repo]) => (degradedReadsTotal(repo.degradedReads) ?? 0) > 0)
    .map(([name]) => name);
  const masterUnprovenRepos = completed
    .filter(([, repo]) => repo.masterKnown === 0)
    .map(([name]) => name);
  const prsUnverifiedRepos = completed
    .filter(([, repo]) => typeof repo.prsFreshness === 'number' && Number.isFinite(repo.prsFreshness)
      && repo.prsFreshness > 0 && repo.prsUnknown === repo.prsFreshness)
    .map(([name]) => name);
  const degradedSums = completed
    .map(([, repo]) => degradedReadsTotal(repo.degradedReads))
    .filter((value): value is number => value !== undefined);
  const degradedReadsSum = degradedSums.length === 0 ? undefined : degradedSums.reduce((a, b) => a + b, 0);
  if (passErrorRepos.length > 0) signal('repo-pass-error');
  if (errorRepos.length > 0) signal('repo-errors');
  if (degradedRepos.length > 0) signal('repo-degraded-reads');
  if (masterUnprovenRepos.length > 0) signal('repo-master-unproven');
  if (prsUnverifiedRepos.length > 0) signal('repo-prs-unverified');
  const firstPassError = entries.find(([, repo]) => typeof repo.passError === 'string' && repo.passError !== '')?.[1].passError;
  return { signals, passErrorRepos, errorRepos, degradedRepos, masterUnprovenRepos, prsUnverifiedRepos, degradedReadsSum, ...(firstPassError !== undefined ? { firstPassError } : {}) };
}

/** Sum one numeric tally across repo records; undefined when no repo recorded a finite value — unknown stays unknown, never a fabricated zero. */
function sumField(entries: ReadonlyArray<readonly [string, RepoStatus]>, key: keyof RepoStatus): number | undefined {
  let total = 0;
  let seen = false;
  for (const [, repo] of entries) {
    const value = repo[key];
    if (typeof value === 'number' && Number.isFinite(value)) { total += value; seen = true; }
  }
  return seen ? total : undefined;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(
  status: CiRerunPassStatus,
  adverse: { passErrorRepos: string[]; errorRepos: string[]; degradedRepos: string[]; masterUnprovenRepos: string[]; prsUnverifiedRepos: string[]; degradedReadsSum: number | undefined; firstPassError?: string },
): string {
  // A status outside its contract (a partial mock or a foreign caller)
  // leaves the repo tallies unreported rather than printing a
  // fabricated repos=0.
  const reposReported = typeof status.repos === 'object' && status.repos !== null;
  const entries = repoEntries(status);
  const blocked = entries.filter(([, repo]) => typeof repo.queueBlocked === 'string' && repo.queueBlocked !== '').length;
  const parts: Array<readonly [string, number | string | null | undefined]> = [
    ['status', typeof status.status === 'string' ? status.status : undefined],
    ['repos', reposReported ? entries.length : undefined],
    ['groups', sumField(entries, 'groups')],
    ['attempted', sumField(entries, 'attempted')],
    ['ok', sumField(entries, 'ok')],
    ['failed', sumField(entries, 'failed')],
    ['dup', sumField(entries, 'skippedDuplicate')],
    ['cap', sumField(entries, 'skippedCap')],
    ['queued', sumField(entries, 'queued')],
    ['flakeFixes', sumField(entries, 'flakeFixesQueued')],
    ['recurringFlakes', sumField(entries, 'recurringFlakes')],
    ['pending', sumField(entries, 'verdictsPending')],
    ['resolved', sumField(entries, 'verdictsResolved')],
    ['degReads', adverse.degradedReadsSum],
    ['degRepos', adverse.degradedRepos.length === 0 ? undefined : adverse.degradedRepos.length],
    ['masterUnproven', adverse.masterUnprovenRepos.length === 0 ? undefined : adverse.masterUnprovenRepos.length],
    ['prsUnverified', adverse.prsUnverifiedRepos.length === 0 ? undefined : adverse.prsUnverifiedRepos.length],
    ['passErr', adverse.passErrorRepos.length === 0 ? undefined : adverse.passErrorRepos.length],
    ['errRepos', adverse.errorRepos.length === 0 ? undefined : adverse.errorRepos.length],
    ['blocked', blocked === 0 ? undefined : blocked],
  ];
  const line = parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  const names = (repos: readonly string[]): string => {
    const shown = repos.slice(0, MAX_DETAIL_REPO_NAMES).join(',');
    return repos.length > MAX_DETAIL_REPO_NAMES ? `${shown},+${repos.length - MAX_DETAIL_REPO_NAMES}` : shown;
  };
  const suffixes: string[] = [];
  if (adverse.passErrorRepos.length > 0) suffixes.push(`passErrRepos=${names(adverse.passErrorRepos)}`);
  if (adverse.errorRepos.length > 0) suffixes.push(`errRepos=${names(adverse.errorRepos)}`);
  // The first throwing repo's passError text, whitespace-collapsed —
  // status.json keeps only the LAST pass, so the journal preserves one
  // bounded message per row as the durable per-pass evidence.
  if (adverse.firstPassError !== undefined) {
    const message = adverse.firstPassError.replace(/\s+/g, ' ').trim().slice(0, MAX_PASS_ERROR_CHARS);
    if (message !== '') suffixes.push(`passErrMsg=${message}`);
  }
  return suffixes.length === 0 ? line : `${line} ${suffixes.join(' ')}`;
}

/** One journaled pass row — the contract ci-rerun-pass-backlog.ts validates. */
export interface CiRerunPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendCiRerunRow(
  row: CiRerunPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? ciRerunPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed ci-rerun pass
 * (runCiRerunMaintenance). A pass whose repos all reported clean
 * tallies journals a heartbeat row — the row records what the pass
 * saw and a designed absence (an aborted pass the caller skipped, a
 * quiet interval with nothing eligible to rerun, queue fixes held by
 * the authority/KILL gates) is not adverse evidence.
 */
export function appendCiRerunPass(
  status: CiRerunPassStatus,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const { signals, passErrorRepos, errorRepos, degradedRepos, masterUnprovenRepos, prsUnverifiedRepos, degradedReadsSum, firstPassError } = classifyPass(status);
  appendCiRerunRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(status, { passErrorRepos, errorRepos, degradedRepos, masterUnprovenRepos, prsUnverifiedRepos, degradedReadsSum, firstPassError })).slice(0, CI_RERUN_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendCiRerunPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCiRerunRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, CI_RERUN_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
