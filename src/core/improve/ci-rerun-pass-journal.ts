/**
 * ci-rerun-pass-journal.ts — per-pass journal of the daemon's
 * CI-rerun maintenance pass.
 *
 * The daemon's `ci-rerun` off-tick job (src/core/daemon/loop.ts)
 * runs runCiRerunMaintenance (src/core/fleet/ci-rerun.ts) on its own
 * wall-clock interval while ciRerun.repos is configured — every
 * intervalMinutes (default 10) — which re-analyzes each configured
 * repository's CI baseline, fires `gh run rerun --failed` for
 * probable-flake groups under the hourly cap, drains pending verdict
 * reads, and enqueues baseline/flake fixes when authority allows. Its
 * per-event evidence already lands in ci-reruns/journal.jsonl (the
 * attempt/ok/failed/verdict rows ciRerunBacklogItems folds) and the
 * latest pass's per-repo tallies land in ci-reruns/status.json — but
 * status.json is overwritten every pass, so pass-level outcomes that
 * never become journal rows were invisible to discover: a repo whose
 * whole maintenance pass threw (recorded only as passError inside
 * status.json, then surfaced once as the tick ledger's joined error
 * string), analyzer partial-input errors, a queueBlocked gate holding
 * flake fixes while kill state reads unknown, an hourly rerun budget
 * saturating every pass, or a pass that threw before reporting at all
 * (a status.json write failure escapes the per-repo catch) left only
 * the tick ledger's degraded bit — recurring per-repo analyzer
 * failures, a persistently blocked enqueue path and a saturated rerun
 * budget all looked identical to a healthy quiet pass.
 *
 * This journal records every completed pass: appendCiRerunPass writes
 * one bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-ci-rerun.jsonl — healthy passes included,
 * so the journal doubles as the pass's heartbeat — and
 * appendCiRerunPassError journals a pass that threw before
 * reporting. ci-rerun-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog. Signal keys: 'pass-error',
 * 'pass-aborted', 'repo-pass-error', 'repo-errors', 'queue-blocked',
 * 'cap-saturated', 'no-repos'.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * status object — the only place that reads it):
 *  - 'pass-error'        — the pass threw before reporting
 *                          (appendCiRerunPassError's caller path —
 *                          a module load, deadline or status-file
 *                          write failure inside the off-tick job):
 *                          tallies stay inside detail only —
 *                          unknown, never zeroed.
 *  - 'pass-aborted'      — the status reports 'aborted': the off-tick
 *                          signal fired mid-maintenance. The daemon
 *                          caller skips aborted passes before
 *                          journaling, so this row can only come from
 *                          a direct call — defensive, never expected
 *                          on the resident path.
 *  - 'repo-pass-error'   — at least one configured repo recorded
 *                          passError: that repo's whole maintenance
 *                          pass threw (analyzer failure, a journal
 *                          append failure, a gh fault escaping the
 *                          per-call catch) and the off-tick job
 *                          settles the run degraded naming each —
 *                          today that verdict survives only as the
 *                          tick ledger's joined error string, never
 *                          counted across passes. The failing repo
 *                          names ride detail (bounded, scrubbed).
 *  - 'repo-errors'       — at least one repo's status.errors is
 *                          non-empty: the analyzer's own
 *                          partial-input markers (truncated or
 *                          unreadable gh evidence, conflicting heads)
 *                          inside an otherwise completed pass —
 *                          degraded reads that used to be overwritten
 *                          by the next status.json write.
 *  - 'queue-blocked'     — at least one repo's queueBlocked names the
 *                          'kill-on-or-unknown' token while
 *                          probable-flake or shared-baseline evidence
 *                          existed to enqueue: the rerun/flake-fix
 *                          queue path is gated by a KILL state that
 *                          is on or unreadable. The 'autonomy-off'
 *                          token alone emits NO signal — a deliberate
 *                          owner disarm is a designed absence, and
 *                          its raw value still rides detail.
 *  - 'cap-saturated'     — at least one repo recorded skippedCap > 0:
 *                          eligible probable-flake runs were skipped
 *                          because the pass's hourly attempt budget
 *                          (maxPerHour) was already spent — flake
 *                          demand exceeding the rerun budget, a
 *                          pass-level tally no event row ever
 *                          carries.
 *  - 'no-repos'          — the status carried no repo records: the
 *                          pass measured nothing. Unreachable through
 *                          the daemon job (it launches only when
 *                          ciRerun.repos is non-empty) — defensive
 *                          against a contract drift or a foreign
 *                          caller.
 *
 * Designed absences emit NO signal: a healthy pass over quiet repos
 * (zero groups, zero attempts, empty errors — the steady state),
 * skippedDuplicate tallies (the dedup mechanism working), verdict
 * pending/resolved counts (drain progress is detail, and the
 * event-journal feed already owns expired-unresolved verdicts),
 * failed rerun-call tallies (transient gh faults the event journal's
 * call-failure fold already counts at its own recurring bar), an
 * 'autonomy-off' queueBlocked alone, and a pass over a fleet with
 * ciRerun unconfigured — the job simply does not launch, which is
 * expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the status object's own fields, detail is the
 * pass's own aggregate tallies plus the bounded failing-repo list
 * (scrubbed, capped), and nothing is inferred. A repo whose passError
 * fired has partial tallies — its counters are real measurements of
 * work done before the throw, aggregated with the healthy repos'
 * and named so the failed repo's numbers are never mistaken for a
 * clean pass. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-ci-rerun.jsonl. */
export const CI_RERUN_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-ci-rerun.jsonl');
/** Signal keys kept per row; the vocabulary is the bounded pass-level set below. */
export const CI_RERUN_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const CI_RERUN_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Failing repo names kept inside the detail line. */
const MAX_FAILED_REPO_NAMES = 3;
/** Per-repo-name character bound inside the detail line. */
const MAX_REPO_NAME_CHARS = 80;
/** First failing repo's passError excerpt kept inside the detail line. */
const MAX_ERROR_EXCERPT_CHARS = 120;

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

/**
 * One configured repo's status record, structurally satisfied by
 * runCiRerunMaintenance's RepoStatus — every field optional because a
 * repo whose pass threw early carries only the zeroed skeleton plus
 * passError, and a foreign caller's payload is not trusted.
 */
export interface CiRerunPassRepoStatus {
  groups?: number;
  attempted?: number;
  ok?: number;
  failed?: number;
  skippedDuplicate?: number;
  skippedCap?: number;
  queued?: number;
  flakeFixesQueued?: number;
  recurringFlakes?: number;
  verdictsPending?: number;
  verdictsResolved?: number;
  queueBlocked?: string | null;
  errors?: readonly string[];
  passError?: string;
}

/**
 * The pass's reported status, structurally satisfied by
 * runCiRerunMaintenance's return — {lastRunAt, status, repos}.
 */
export interface CiRerunPassStatus {
  lastRunAt?: string;
  /** 'ok' on a completed pass; 'aborted' when the off-tick signal fired mid-maintenance. */
  status?: string;
  repos?: Record<string, CiRerunPassRepoStatus | undefined> | null;
}

/** Runtime object guard — status slices are typed but a foreign caller's payload is not trusted. */
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object';

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

const repoEntries = (status: CiRerunPassStatus): Array<readonly [string, CiRerunPassRepoStatus]> => {
  const repos = isRecord(status.repos) ? status.repos : {};
  const out: Array<readonly [string, CiRerunPassRepoStatus]> = [];
  for (const [name, value] of Object.entries(repos)) {
    if (isRecord(value)) out.push([name, value as CiRerunPassRepoStatus]);
  }
  return out;
};

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * outcomes lead, then the per-repo cells in a fixed order so the same
 * status always yields the same row.
 */
function classifyPass(status: CiRerunPassStatus): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= CI_RERUN_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (status.status === 'aborted') signal('pass-aborted');
  const repos = repoEntries(status);
  if (repos.length === 0) {
    signal('no-repos');
    return signals;
  }
  if (repos.some(([, s]) => str(s.passError) !== undefined)) signal('repo-pass-error');
  if (repos.some(([, s]) => Array.isArray(s.errors) && s.errors.length > 0)) signal('repo-errors');
  if (repos.some(([, s]) => {
    const blocked = str(s.queueBlocked);
    return blocked !== undefined && blocked.split(',').includes('kill-on-or-unknown');
  })) signal('queue-blocked');
  if (repos.some(([, s]) => (num(s.skippedCap) ?? 0) > 0)) signal('cap-saturated');
  return signals;
}

/** Compact aggregate tally suffix shared by every pass row's detail. */
function tallyDetail(status: CiRerunPassStatus): string {
  const repos = repoEntries(status);
  const sum = (pick: (s: CiRerunPassRepoStatus) => number | undefined): number | undefined => {
    let total = 0;
    let seenAny = false;
    for (const [, s] of repos) {
      const v = pick(s);
      if (v !== undefined) { total += v; seenAny = true; }
    }
    return seenAny ? total : undefined;
  };
  const failed = repos.filter(([, s]) => str(s.passError) !== undefined);
  const failedRepos = failed
    .map(([name]) => name.slice(0, MAX_REPO_NAME_CHARS))
    .slice(0, MAX_FAILED_REPO_NAMES);
  const firstError = repos.map(([, s]) => str(s.passError)).find((v): v is string => v !== undefined);
  const errorExcerpt = firstError === undefined ? undefined
    : firstError.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_ERROR_EXCERPT_CHARS);
  const repoErrCount = repos.reduce((n, [, s]) => n + (Array.isArray(s.errors) ? s.errors.length : 0), 0);
  const blockedTokens = [...new Set(repos.map(([, s]) => str(s.queueBlocked)).filter((v): v is string => v !== undefined))];
  const parts: Array<readonly [string, number | string | undefined]> = [
    ['repos', repos.length],
    ['passErrRepos', failed.length === 0 ? undefined : failed.length],
    ['err', errorExcerpt === '' ? undefined : errorExcerpt],
    ['groups', sum((s) => num(s.groups))],
    ['attempted', sum((s) => num(s.attempted))],
    ['rerunOk', sum((s) => num(s.ok))],
    ['rerunFailed', sum((s) => num(s.failed))],
    ['skipDup', sum((s) => num(s.skippedDuplicate))],
    ['skipCap', sum((s) => num(s.skippedCap))],
    ['queued', sum((s) => num(s.queued))],
    ['flakeFixes', sum((s) => num(s.flakeFixesQueued))],
    ['recurringFlakes', sum((s) => num(s.recurringFlakes))],
    ['verdictPending', sum((s) => num(s.verdictsPending))],
    ['verdictResolved', sum((s) => num(s.verdictsResolved))],
    ['repoErrs', repoErrCount > 0 ? repoErrCount : undefined],
    ['blocked', blockedTokens.length > 0 ? blockedTokens.join(',') : undefined],
  ];
  const line = parts
    .filter(([, value]) => value !== undefined && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
  return failed.length > 0 ? `${line} failRepos=${failedRepos.join(',')}` : line;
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
 * Append one row for a completed ci-rerun maintenance pass
 * (runCiRerunMaintenance's status). A pass over configured repos with
 * no adverse findings journals an 'ok' row — the tallies still record
 * what the pass saw, so the journal is the pass's durable memory
 * rather than only an alarm log. The daemon caller journals only
 * non-aborted passes: an aborted pass measured nothing durable.
 */
export function appendCiRerunPass(
  status: CiRerunPassStatus,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(status);
  appendCiRerunRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(status)).slice(0, CI_RERUN_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load, deadline or status-file write
 * failure inside the off-tick wrapper). `detail` is the caller's
 * scrubbed error text; the pass never measured anything, so the row
 * carries no tallies — unknown is never zeroed.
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
