/**
 * revert-sync-pass-journal.ts — per-pass journal of the cloud
 * scheduler's git-history revert scan.
 *
 * The improve job's first step calls syncRevertOutcomes
 * (src/core/improve/revert-sync.ts) once per hourly tick
 * (CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts): it scans
 * each present fleet mirror's fresh base-branch history against gh's
 * windowed merged-PR export plus the revert ledger's recorded PRs and
 * appends detections to improve/revert-outcomes.jsonl — the standing
 * revert set the outside-PR outcome sync and the outcome-observation
 * sync consult. Its result is a total function carrying the whole
 * pass verdict — {state, reasons, gh, repos, scanned, skipped,
 * failed, overflow, candidates, records, appended, duplicates,
 * repoResults[]} — and until this journal the scheduler kept only a
 * happy-path log line (`recorded N git-history revert(s)` or one
 * `revert scan degraded (...)` line per distinct state): a pass whose
 * ledger read broke, whose mirror enumeration threw, whose gh probe
 * kept failing, whose per-repo scans kept failing or skipping, whose
 * mirror list overflowed the scan cap, or whose detection append
 * kept throwing looked identical to a healthy pass that simply found
 * no reverts — and a pass that threw before reporting was swallowed
 * by the job's bare catch with no trace at all.
 *
 * appendRevertSyncPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-revert-syncs.jsonl
 * — the runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the discoveryRunsDir
 * resolution). Healthy passes write rows too (signals: []): the
 * journal doubles as the scan's heartbeat — the sync runs once per
 * hourly scheduler tick, so the newest row is never more than a few
 * hours old while the job lives, and revert-sync-backlog.ts folds
 * both the recurring adverse signals and a stalled scan into
 * discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'ledger-unreadable'   — state:'ledger-unreadable': the
 *                            revert-outcomes digest-chain read
 *                            broke; recordRevertOutcomes refuses
 *                            appends while it stands, so standing
 *                            reverts stop being journaled and every
 *                            consumer reads the same broken ledger.
 *                            The integrity reasons ride detail.
 *  - 'source-unavailable'  — state:'source-unavailable': the ledger
 *                            read or the mirror enumeration threw
 *                            before the pass could scan anything.
 *  - 'append-failed'       — reason:'append-failed': detections
 *                            were computed and the ledger append
 *                            threw — evidence produced and lost
 *                            (dedup makes the next pass retry, so a
 *                            persistent failure is the signal).
 *  - 'gh-missing'          — gh:'missing': the pass-level `gh
 *                            --version` probe failed, so every
 *                            repo's gh merged-PR export is
 *                            'unavailable' — new-merge discovery
 *                            is dead on every mirror while the git
 *                            side still resolves recorded reverts.
 *                            Persistent absence means outside and
 *                            fleet merges' reverts go undetected.
 *  - 'repo-overflow'       — overflow > 0: present mirrors beyond
 *                            REVERT_SYNC_MAX_REPOS are counted but
 *                            never scanned — a fleet that grew past
 *                            the cap loses the tail's coverage.
 *  - 'repo-failed:<repo>'  — a repoResult kept state:'failed'
 *                            ('no-ref' | 'log-failed'): that
 *                            mirror's scan broke — its reverts are
 *                            invisible while the pass reports ok.
 *  - 'repo-skipped:<repo>' — a repoResult kept state:'skipped'
 *                            ('no-git-dir' | 'stale-head'): the
 *                            mirror is present but unscannable or
 *                            stale — coverage loss, not a clean
 *                            pass for that repo.
 *  - 'repo-gh-failed:<repo>' — a repoResult's gh export read or
 *                            parse kept failing: that mirror's
 *                            new-merge discovery is narrowed while
 *                            its ledger candidates still scan.
 *  - 'repo-hit-limit:<repo>' — a repoResult's gh export hit
 *                            REVERT_SYNC_GH_LIMIT: the listed
 *                            window is a floor, so merges past the
 *                            cap are never candidates.
 *  - 'pass-error'          — the pass threw before reporting (a
 *                            contract violation or module failure);
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *
 * Designed absences emit NO signal: a pass over zero present
 * mirrors (repos:0 — the fleet simply has none on this install),
 * per-repo gh:'unavailable' rows (already counted once by the
 * pass-level 'gh-missing'), and every 'scanned' repo. Their tallies
 * still journal in the detail line: the row records what the pass
 * saw, and a designed absence is not adverse evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies formatted compactly (scrubbed, bounded) plus bounded
 * per-repo adverse entries, and nothing is inferred. Repo names are
 * the mirror enumeration's `owner/name` spellings — bounded and
 * scrubbed like every journal string. The append is synchronous,
 * bounded and throws on fs failure; the scheduler caller treats it
 * as best-effort so a journal problem never stalls the scan.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { RevertOutcomeSyncResult } from './revert-sync.js';

/** Journal path relative to the runs dir: metrics/improve-revert-syncs.jsonl. */
export const REVERT_SYNC_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-revert-syncs.jsonl');
/** Signal keys kept per row; the classifier's vocabulary is bounded by the mirror cap plus the pass-level keys. */
export const REVERT_SYNC_PASS_MAX_SIGNALS = 24;
/** Per-signal character bound; signal keys are module constants or bounded repo spellings. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const REVERT_SYNC_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line; the widest pass records a dozen. */
const MAX_DETAIL_PARTS = 14;
/** Per-repo adverse entries quoted inside one detail line. */
const MAX_DETAIL_REPOS = 6;
/** Repo spelling bound inside a signal key — 'owner/name' is far shorter; the slice is defensive. */
const MAX_REPO_SIGNAL_CHARS = 72;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function revertSyncRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: revertSyncRunsDir()). */
export function revertSyncPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? revertSyncRunsDir(), REVERT_SYNC_PASS_JOURNAL_RELATIVE);
}

/** Repo spelling safe for a signal key: flattened, bounded, never empty. */
function repoSignal(repo: string): string {
  const flat = repo.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  return flat === '' ? 'unknown' : flat.slice(0, MAX_REPO_SIGNAL_CHARS);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failures lead (they blind the whole scan), then per-repo cells in
 * repo-name order so the same pass always yields the same row. A
 * repoResult's gh:'unavailable' emits nothing — the pass-level probe
 * already signalled 'gh-missing' once for every repo at once.
 */
function classifyPass(result: RevertOutcomeSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= REVERT_SYNC_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'ledger-unreadable') signal('ledger-unreadable');
  if (result.state === 'source-unavailable') signal('source-unavailable');
  if (result.reason === 'append-failed') signal('append-failed');
  if (result.gh === 'missing') signal('gh-missing');
  if (result.overflow > 0) signal('repo-overflow');
  const repos = [...result.repoResults]
    .sort((a, b) => a.repo.localeCompare(b.repo));
  for (const repo of repos) {
    const name = repoSignal(repo.repo);
    if (repo.state === 'failed') signal(`repo-failed:${name}`);
    else if (repo.state === 'skipped') signal(`repo-skipped:${name}`);
    if (repo.gh === 'failed') signal(`repo-gh-failed:${name}`);
    if (repo.hitLimit === true) signal(`repo-hit-limit:${name}`);
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: RevertOutcomeSyncResult): string {
  const parts: Array<readonly [string, number | string | null | undefined]> = [
    ['pass', result.state],
    ['gh', result.gh],
    ['repos', result.repos],
    ['scanned', result.scanned],
    ['skipped', result.skipped],
    ['failed', result.failed],
    ['overflow', result.overflow],
    ['candidates', result.candidates],
    ['records', result.records],
    ['appended', result.appended],
    ['duplicates', result.duplicates],
  ];
  if (result.appendedAt !== undefined) parts.push(['appendedAt', result.appendedAt]);
  if (result.reasons.length > 0) parts.push(['reasons', result.reasons.join(',')]);
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** Bounded per-repo adverse entries for the detail line — the cells prompts quote. */
function repoDetail(result: RevertOutcomeSyncResult): string {
  const parts: string[] = [];
  const repos = [...result.repoResults]
    .filter((repo) => repo.state !== 'scanned' || repo.gh === 'failed' || repo.hitLimit === true)
    .sort((a, b) => a.repo.localeCompare(b.repo));
  for (const repo of repos.slice(0, MAX_DETAIL_REPOS)) {
    const bits: string[] = [repo.state];
    if (repo.reason !== undefined) bits.push(repo.reason);
    if (repo.gh === 'failed') bits.push('gh-failed');
    if (repo.hitLimit === true) bits.push('hit-limit');
    parts.push(`repo=${repo.repo}:${bits.join(':')}`);
  }
  if (repos.length > MAX_DETAIL_REPOS) parts.push(`repo=+${repos.length - MAX_DETAIL_REPOS} more`);
  return parts.join(' ');
}

/** One journaled pass row — the contract revert-sync-backlog.ts validates. */
export interface RevertSyncPassJournalRow {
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

function appendRevertSyncRow(
  row: RevertSyncPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? revertSyncPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed revert-scan pass (syncRevertOutcomes).
 * A pass over zero present mirrors or with every repo scanned and gh
 * available journals a clean heartbeat row — the row records what the
 * pass saw and a designed absence is not adverse evidence.
 */
export function appendRevertSyncPass(
  result: RevertOutcomeSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  const detail = [tallyDetail(result), repoDetail(result)]
    .filter((part) => part !== '')
    .join('; ');
  appendRevertSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(detail).slice(0, REVERT_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * scheduler's catch path. `detail` is the caller's scrubbed error
 * text; the pass never measured anything, so the row carries no
 * tallies — unknown is never zeroed.
 */
export function appendRevertSyncPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendRevertSyncRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, REVERT_SYNC_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
