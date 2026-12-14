/**
 * outside-pr-sync-pass-journal.ts — per-pass journal of the cloud
 * scheduler's outside-PR outcome sync.
 *
 * The improve job calls syncOutsidePrOutcomes
 * (src/core/fleet/outside-outcome-sync.ts) once per hourly tick
 * (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts), right
 * after the git-history revert scan and before discovery: it reads
 * the merged outside-PR outcome journal's tail for dedup, runs the
 * gh-backed outcomes and closures reads, and appends changed
 * fleet.outside-pr-outcome.v1 / fleet.outside-pr-closed.v1 rows plus
 * one fleet.outside-pr-scan.v1 coverage receipt to
 * metrics/outside-pr-outcomes.jsonl — the community-contribution
 * evidence the ARC loop's outside-pr-* backlog feeds fold. Its
 * result is a total function carrying the whole pass verdict —
 * {state, sourceState, appended, closuresAppended, scanAppended,
 * seen, truncated} — and until this journal the scheduler kept only
 * a happy-path log line (`recorded N outside-PR outcome(s)`): a pass
 * whose outcome-journal tail read broke, whose journal path was not
 * a regular file or outgrew the tail bound, whose gh binary was
 * absent, whose dedup tail truncated, or whose append threw looked
 * identical to a healthy pass that simply found no new outcomes —
 * and a pass that threw before reporting was swallowed by the
 * job's bare catch with no trace at all.
 *
 * appendOutsidePrSyncPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-outside-pr-syncs.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as the
 * sync's heartbeat — the sync runs once per hourly scheduler tick,
 * so the newest row is never more than a few hours old while the
 * job lives, and outside-pr-sync-pass-backlog.ts folds both the
 * recurring adverse signals and a stalled sync into
 * discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'journal-unreadable'  — state:'unreadable': the outcome
 *                            journal's bounded tail read failed —
 *                            the dedup map cannot be trusted, so
 *                            the pass skipped before any gh read
 *                            and community outcomes go unrecorded.
 *  - 'journal-not-file'    — state:'not-file': the journal path
 *                            exists but is not a regular file —
 *                            same skip, a different cause (a
 *                            directory or special file in its
 *                            place).
 *  - 'journal-too-large'   — state:'too-large': the journal
 *                            outgrew the bounded tail read — the
 *                            dedup map would be incomplete, so
 *                            the pass skips rather than risk
 *                            duplicate verdict rows.
 *  - 'append-failed'       — state:'error': the pass computed its
 *                            rows and the journal append threw —
 *                            evidence produced and lost (the next
 *                            pass retries the same diff, so a
 *                            persistent failure is the signal).
 *                            Also covers any contract-violating
 *                            throw inside the pass's own catch.
 *  - 'gh-missing'          — sourceState:'missing': the pass-level
 *                            `gh --version` probe failed, so the
 *                            whole outcomes read is absent — no
 *                            community evidence is gathered at
 *                            all while the fleet's own ledgers
 *                            keep working. Persistent absence
 *                            means the ARC evidence channel is
 *                            dark.
 *  - 'journal-truncated'   — truncated:true: the dedup tail read
 *                            dropped older bytes, so the verdict
 *                            map is incomplete — PRs last seen
 *                            before the retained window can
 *                            re-append rows they already carry.
 *                            Steady-state cost is bounded but
 *                            the coverage claim is a lower
 *                            bound, and the scan receipt's own
 *                            fold cannot see this axis.
 *  - 'pass-error'          — the pass threw before reporting (a
 *                            contract violation or module
 *                            failure); tallies stay inside
 *                            detail only — unknown, never
 *                            zeroed.
 *
 * Designed absences emit NO signal: state:'missing' — a clean
 * empty outcome ledger on a first pass (the writer creates it
 * lazily) or an absent gh on a fresh install — records designed
 * silence, and sourceState:'degraded' is deliberately not
 * signalled here: per-repo read health and degraded coverage are
 * recorded evidence the pass writes into its scan receipt, which
 * outside-pr-scan-backlog.ts already folds at its own bars —
 * duplicating that cell here would double-report the same fact.
 * Their tallies still journal in the detail line: the row records
 * what the pass saw, and a designed absence is not adverse
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the
 * pass's own tallies formatted compactly (scrubbed, bounded), and
 * nothing is inferred. The append is synchronous, bounded and
 * throws on fs failure; the scheduler caller treats it as
 * best-effort so a journal problem never stalls the sync.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { OutsideOutcomeSyncResult } from '../fleet/outside-outcome-sync.js';

/** Journal path relative to the runs dir: metrics/improve-outside-pr-syncs.jsonl. */
export const OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-outside-pr-syncs.jsonl');
/** Signal keys kept per row; the classifier's vocabulary is six pass-level keys. */
export const OUTSIDE_PR_SYNC_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const OUTSIDE_PR_SYNC_PASS_MAX_DETAIL_CHARS = 400;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function outsidePrSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: outsidePrSyncRunsDir()). */
export function outsidePrSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? outsidePrSyncRunsDir(), OUTSIDE_PR_SYNC_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. The
 * journal gate states lead — each skipped the pass before any gh
 * read, so no other axis could have run — then the gh probe and the
 * dedup-tail truncation, which degrade a pass that did run. The
 * order is fixed so the same result always yields the same row.
 */
function classifyPass(result: OutsideOutcomeSyncResult): string[] {
  const signals: string[] = [];
  const signal = (key: string): void => {
    if (signals.length < OUTSIDE_PR_SYNC_PASS_MAX_SIGNALS) signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'unreadable') signal('journal-unreadable');
  else if (result.state === 'not-file') signal('journal-not-file');
  else if (result.state === 'too-large') signal('journal-too-large');
  else if (result.state === 'error') signal('append-failed');
  if (result.sourceState === 'missing') signal('gh-missing');
  if (result.truncated === true) signal('journal-truncated');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: OutsideOutcomeSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['journal', result.state],
    ['source', result.sourceState ?? 'none'],
    ['appended', result.appended],
    ['closures', result.closuresAppended],
    ['scan', result.scanAppended ? 'yes' : 'no'],
    ['seen', result.seen],
    ['truncated', result.truncated ? 'yes' : 'no'],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract outside-pr-sync-pass-backlog.ts validates. */
export interface OutsidePrSyncPassJournalRow {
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

function appendOutsidePrSyncRow(
  row: OutsidePrSyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? outsidePrSyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed outside-PR outcome sync pass
 * (syncOutsidePrOutcomes). A pass over a clean empty ledger or with
 * gh absent journals a clean heartbeat row when nothing adverse was
 * recorded — the row records what the pass saw and a designed
 * absence is not adverse evidence.
 */
export function appendOutsidePrSyncPass(
  result: OutsideOutcomeSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendOutsidePrSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, OUTSIDE_PR_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * scheduler's catch path. `detail` is the caller's scrubbed error
 * text; the pass never measured anything, so the row carries no
 * tallies — unknown is never zeroed.
 */
export function appendOutsidePrSyncPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendOutsidePrSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, OUTSIDE_PR_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
