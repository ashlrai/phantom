/**
 * cloud-refresh-pass-journal.ts — per-pass journal of the cloud
 * scheduler's delivery-tracker refresh.
 *
 * The cloud scheduler's refresh job (CLOUD_REFRESH_EVERY_MS in
 * src/core/cloud/cloud-api.ts) calls refreshCloudTasks
 * (src/core/cloud/tracker.ts) every ten minutes — the sweep that asks
 * GitHub whether each watched cloud task's branch produced its PR and
 * commits the state transitions. Its result is a {checked, updated}
 * pair the tick wrapper computed then dropped: the only trace of a
 * degraded pass was the tick's once-per-distinct-error stderr line on
 * a THROW, and refreshCloudTasks is a total function that never
 * throws. So a pass whose gh lookups kept failing (dead auth, an
 * unreachable host, an unparseable reply), whose deliveries kept
 * coming back ambiguous or vanished, whose recorded pins kept being
 * replaced by different PRs, or whose task commits kept failing looked
 * identical to a healthy pass with nothing new to record — and the
 * needs-you inbox, the overview and every consumer of task state read
 * a frozen store while the tracker looked alive.
 *
 * appendCloudRefreshPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail, checked, updated, tasks, lookupsUnavailable,
 * unverified, replaced, writeFailed} row to
 * <runsDir>/metrics/improve-cloud-refresh.jsonl — the runs-dir journal
 * layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy passes
 * write rows too (signals: []): the job ticks every ten minutes, so
 * the newest row is never more than a few tens of minutes old while
 * the server lives, and the journal doubles as the pass's heartbeat —
 * cloud-refresh-backlog.ts folds both the recurring adverse signals
 * and a stalled refresh into discoverBacklog.
 *
 * The tallies come from CloudTrackerDeps.onPass
 * (src/core/cloud/tracker.ts): refreshCloudTasks counts each failure
 * class at the site it happens — a `gh pr list` that threw, exited
 * non-zero or returned unparseable output, an ambiguous or vanished
 * delivery, a replaced delivery pin, and a commit that threw — and
 * reports them once per pass. A pass that cannot even list the store
 * reports nothing: its tally fields stay null — unknown, never
 * zeroed.
 *
 * Signal vocabulary (classified here, once, against the pass's own
 * tallies — the only place that reads them):
 *  - 'lookup-unavailable' — one or more watched tasks' `gh pr list`
 *                      produced no verifiable answer this pass.
 *                      Recurring means the GitHub channel the tracker
 *                      depends on is degraded (auth, host, API) or the
 *                      affected task repos are unreadable — every
 *                      previously verified delivery on those tasks is
 *                      being hidden as 'verification unavailable'
 *                      while the pass still reports success.
 *  - 'unverified'    — one or more deliveries stayed unverifiable:
 *                      an ambiguous PR list (multiple matches, or
 *                      results with no exact match) or a watched
 *                      pr-open task whose PR vanished from GitHub.
 *                      Recurring means the branch-to-task evidence is
 *                      rotting — deliveries being hidden or tasks
 *                      stuck unable to confirm their PR.
 *  - 'replaced'      — one or more delivery pins were replaced because
 *                      a DIFFERENT PR now matches the task's branch.
 *                      Rare and serious: something else opened a PR on
 *                      a cloud task's head, or the match rules are
 *                      picking up foreign PRs.
 *  - 'write-failed'  — one or more task-state commits threw: the
 *                      store refused a write mid-pass, so transitions
 *                      the pass computed never persisted.
 *  - 'pass-error'    — the refresh threw before reporting (a contract
 *                      violation or module failure); every tally stays
 *                      null — unknown, never zeroed.
 *
 * Designed absences emit NO signal: an empty store (tasks: 0) and a
 * pass that checked nothing because nothing was watched are healthy
 * idle states — the tallies still journal so the row records what the
 * pass saw.
 *
 * Honesty rules: the row records only what the pass measured —
 * signals derive from the pass's own tallies, never from parsing
 * stateReason text; detail is the pass's own counts formatted
 * compactly (scrubbed, bounded); and nothing is inferred. The append
 * is synchronous, bounded and throws on fs failure; the scheduler
 * caller treats it as best-effort so a journal problem never stalls
 * the refresh.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-cloud-refresh.jsonl. */
export const CLOUD_REFRESH_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-cloud-refresh.jsonl');
/** Signal keys kept per row; the classifier's vocabulary is far smaller. */
export const CLOUD_REFRESH_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const CLOUD_REFRESH_PASS_MAX_DETAIL_CHARS = 400;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function cloudRefreshRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: cloudRefreshRunsDir()). */
export function cloudRefreshPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? cloudRefreshRunsDir(), CLOUD_REFRESH_PASS_JOURNAL_RELATIVE);
}

/**
 * What one completed pass reports to the journal: the tracker's
 * {checked, updated} result plus the per-pass tallies CloudTrackerDeps
 * .onPass delivered (absent when the pass never measured — a mocked or
 * foreign caller — so the tallies stay null: unknown, never zeroed).
 */
export interface CloudRefreshPassInput {
  checked: number;
  updated: number;
  tasks?: number | null;
  lookupsUnavailable?: number | null;
  unverified?: number | null;
  replaced?: number | null;
  writeFailed?: number | null;
}

/** One journaled pass row — the contract cloud-refresh-backlog.ts validates. */
export interface CloudRefreshPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
  /** Watched-cohort tasks the pass attempted; null on error rows. */
  checked: number | null;
  /** Tasks whose state the pass committed; null on error rows. */
  updated: number | null;
  /** Task records the store listed; null when the pass did not measure. */
  tasks: number | null;
  /** `gh pr list` lookups with no verifiable answer; null when unmeasured. */
  lookupsUnavailable: number | null;
  /** Deliveries that stayed unverifiable; null when unmeasured. */
  unverified: number | null;
  /** Delivery pins replaced by a different PR; null when unmeasured. */
  replaced: number | null;
  /** Task-state commits that threw; null when unmeasured. */
  writeFailed: number | null;
}

/** The tally fields a pass may leave unmeasured — null in the row, never zeroed. */
type TallyKey = 'tasks' | 'lookupsUnavailable' | 'unverified' | 'replaced' | 'writeFailed';

function tallyOf(input: CloudRefreshPassInput, key: TallyKey): number | null {
  const raw = input[key];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}

/** Adverse signal keys for one pass, classified once from its own tallies. */
export function cloudRefreshPassSignals(input: CloudRefreshPassInput): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string, tally: number | null): void => {
    if (tally === null || tally <= 0 || signals.length >= CLOUD_REFRESH_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  signal('lookup-unavailable', tallyOf(input, 'lookupsUnavailable'));
  signal('unverified', tallyOf(input, 'unverified'));
  signal('replaced', tallyOf(input, 'replaced'));
  signal('write-failed', tallyOf(input, 'writeFailed'));
  return signals;
}

/** Compact recorded-tally suffix for the detail line. */
function tallyDetail(input: CloudRefreshPassInput): string {
  const parts: string[] = [];
  const push = (key: string, raw: number | null | undefined): void => {
    parts.push(typeof raw === 'number' && Number.isFinite(raw) ? `${key}=${raw}` : `${key}=?`);
  };
  push('checked', input.checked);
  push('updated', input.updated);
  push('tasks', tallyOf(input, 'tasks'));
  push('lookups-unavailable', tallyOf(input, 'lookupsUnavailable'));
  push('unverified', tallyOf(input, 'unverified'));
  push('replaced', tallyOf(input, 'replaced'));
  push('write-failed', tallyOf(input, 'writeFailed'));
  return parts.join(' ');
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendCloudRefreshRow(
  row: CloudRefreshPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? cloudRefreshPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed refresh pass (refreshCloudTasks'
 * {checked, updated} result plus the onPass tallies when the pass
 * measured them). An empty store or an unwatched cohort is a designed
 * absence — tallies journal but emit no signal, so an idle-but-alive
 * refresh still writes a clean heartbeat row.
 */
export function appendCloudRefreshPass(
  input: CloudRefreshPassInput,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = cloudRefreshPassSignals(input);
  const checked = typeof input.checked === 'number' && Number.isFinite(input.checked) ? input.checked : null;
  const updated = typeof input.updated === 'number' && Number.isFinite(input.updated) ? input.updated : null;
  appendCloudRefreshRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(input)).slice(0, CLOUD_REFRESH_PASS_MAX_DETAIL_CHARS),
    checked,
    updated,
    tasks: tallyOf(input, 'tasks'),
    lookupsUnavailable: tallyOf(input, 'lookupsUnavailable'),
    unverified: tallyOf(input, 'unverified'),
    replaced: tallyOf(input, 'replaced'),
    writeFailed: tallyOf(input, 'writeFailed'),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * scheduler's catch path. `detail` is the caller's scrubbed error
 * text; every tally stays null: the pass never measured anything,
 * and unknown is never zeroed.
 */
export function appendCloudRefreshPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCloudRefreshRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, CLOUD_REFRESH_PASS_MAX_DETAIL_CHARS),
    checked: null,
    updated: null,
    tasks: null,
    lookupsUnavailable: null,
    unverified: null,
    replaced: null,
    writeFailed: null,
  }, opts);
}
