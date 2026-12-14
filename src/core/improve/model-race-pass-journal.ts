/**
 * model-race-pass-journal.ts — per-pass journal of the daemon's sampled
 * model-race sync.
 *
 * The daemon's `model-race` off-tick job (src/core/daemon/loop.ts) runs
 * syncModelRaceSample (src/core/fleet/model-race-sync.ts) every twentieth
 * maintenance tick while foundry.modelRacing.enabled is set — the flag's
 * own opt-in, independent of selfImprove — which picks ONE queued
 * autonomy item per interval (capped per day, deduped by taskId) and
 * runs the configured local + frontier engines on it through raceTask,
 * filing both attempts as inbox proposals, judging them and appending
 * the distillation record to ~/.ashlr/racing/<date>.jsonl: the
 * local-vs-frontier teacher-target evidence the racing-outcome backlog
 * feed and resource-strategy fold read.
 *
 * Its result — {raced, reason, taskId?, winner?, localScore?,
 * frontierScore?, scoreDelta?} — was returned to the tick wrapper and
 * reduced to three settle buckets: a raced pass ok, the pre-spend gate
 * reasons skipped, journal-incomplete/race-error degraded. The reason
 * vocabulary itself was then discarded: a pass that skipped 'no-judge'
 * every cadence — the frontier judge client unresolvable, so the flag
 * can never produce a scored race — looked identical to a healthy pass
 * over an empty queue ('no-candidates') or a rate limit doing its job
 * ('daily-cap', 'min-interval'), and a racing-journal read that could
 * not prove the daily cap or dedup window ('journal-incomplete') was
 * only a degraded tick bit with no durable per-pass trace.
 *
 * appendModelRacePass closes it the way the sibling pass journals do:
 * EVERY completed pass appends one bounded {v:1, at, state, signals[],
 * detail} row to <runsDir>/metrics/improve-model-race.jsonl — the
 * runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the discoveryRunsDir resolution).
 * Healthy and designed-absence passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat, and
 * model-race-pass-backlog.ts folds the recurring adverse signals into
 * discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * `reason` field — the only place that parses it):
 *  - 'pass-error'         — the pass threw before reporting
 *                           (appendModelRacePassError): the dynamic
 *                           import or a stage outside the sync's own
 *                           catch-all failed; tallies stay inside
 *                           detail only — unknown, never zeroed.
 *  - 'race-error'         — reason 'race-error': the sync's catch-all
 *                           for a throwing stage inside the pass.
 *                           state:'error' — the pass failed.
 *  - 'journal-incomplete' — reason 'journal-incomplete': the bounded
 *                           racing-journal read could not prove the
 *                           daily cap or the dedup window, so the
 *                           sampler refused to race rather than
 *                           double-spend — dark evidence, not a quiet
 *                           window.
 *  - 'no-judge'           — reason 'no-judge': the frontier judge
 *                           client (resolveFrontierJudgeClient in
 *                           src/core/fleet/manager.ts) resolved null,
 *                           so every raced task would score 0/0 — the
 *                           flag's purpose starved while passes keep
 *                           reporting designed absences.
 *  - 'engine-unavailable' — reason 'engine-unavailable:<id>': the
 *                           engineInstalled probe refused one of the
 *                           configured local/frontier engines; the
 *                           detail line names which.
 *  - 'no-candidates'      — reason 'no-candidates': the candidate
 *                           corpus (queued autonomy items whose repo
 *                           is a real git checkout, minus taskIds
 *                           inside the dedup window) filtered to
 *                           nothing — a genuinely empty queue and a
 *                           failing loadQueuedAutonomyItemsDetailed
 *                           (whose throw the sync catches into the
 *                           same reason) are indistinguishable here,
 *                           so recurring rows are starvation evidence
 *                           the prompt tells the reader to split.
 *
 * Designed absences emit NO signal: 'disabled' (the flag gate — the
 * job only launches while enabled, so this reason means the flag
 * flipped mid-tick), 'aborted' (the caller-owned deadline fired — the
 * daemon does not journal aborted passes), 'daily-cap' and
 * 'min-interval' (the sampler's own rate bounds working as designed),
 * and 'raced' itself — a completed race is the pass's success, and
 * its winner/scores are outcome evidence racing-outcome-backlog
 * already folds, not pass health.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own `reason`, detail is the pass's
 * own fields formatted compactly (scrubbed, bounded), and nothing is
 * inferred. A thrown pass journals 'pass-error' with the bounded error
 * text only — it never measured anything, so the row carries no
 * tallies. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ModelRaceSyncResult } from '../fleet/model-race-sync.js';

/** Journal path relative to the runs dir: metrics/improve-model-race.jsonl. */
export const MODEL_RACE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-model-race.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the reason set plus pass-error. */
export const MODEL_RACE_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const MODEL_RACE_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 10;
/** taskId is bounded inside detail like every other caller-supplied string. */
const MAX_TASK_ID_CHARS = 120;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function modelRaceRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: modelRaceRunsDir()). */
export function modelRacePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? modelRaceRunsDir(), MODEL_RACE_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. The sync's
 * own `reason` is the whole vocabulary — pass-level failure first, then
 * the starving gates in the sync's check order so the same pass always
 * yields the same row.
 */
function classifyPass(result: ModelRaceSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= MODEL_RACE_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.reason === 'race-error') signal('race-error');
  else if (result.reason === 'journal-incomplete') signal('journal-incomplete');
  else if (result.reason === 'no-judge') signal('no-judge');
  else if (result.reason.startsWith('engine-unavailable')) signal('engine-unavailable');
  else if (result.reason === 'no-candidates') signal('no-candidates');
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ModelRaceSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['reason', result.reason],
    ['raced', result.raced ? 1 : 0],
    ['winner', result.winner],
    ['local', result.localScore],
    ['frontier', result.frontierScore],
    ['delta', result.scoreDelta],
    ['task', result.taskId === undefined ? undefined : result.taskId.slice(0, MAX_TASK_ID_CHARS)],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract model-race-pass-backlog.ts validates. */
export interface ModelRacePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ModelRaceSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.reason === 'race-error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendModelRaceRow(
  row: ModelRacePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? modelRacePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed model-race pass
 * (syncModelRaceSample). A raced pass and every designed-absence skip
 * (disabled, aborted, daily-cap, min-interval) journal a clean row —
 * the row records what the gate decided and the journal doubles as the
 * pass's heartbeat; only the starving and failing reasons signal.
 */
export function appendModelRacePass(
  result: ModelRaceSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendModelRaceRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, MODEL_RACE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper; syncModelRaceSample itself never throws — its catch-all is
 * the 'race-error' reason). `detail` is the caller's scrubbed error
 * text; the pass never measured anything, so the row carries no
 * tallies — unknown is never zeroed.
 */
export function appendModelRacePassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendModelRaceRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, MODEL_RACE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
