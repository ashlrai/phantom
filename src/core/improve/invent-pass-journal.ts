/**
 * invent-pass-journal.ts — per-pass journal of the daemon's generative
 * invention cycle.
 *
 * The daemon's `invent` tick phase (src/core/daemon/loop.ts
 * runInventMaintenance) runs runInventCycle
 * (src/core/generative/invent-cycle.ts) once per resident tick while
 * foundry.generative is armed and a frontier planning client resolves —
 * the M186 self-sustaining creation loop that invents bold compositional
 * work for the enrolled repos and enqueues it into the backlog so the
 * fleet never runs out of things worth building. Its result —
 * {invented, enqueued, deferredByGoalFocus?, goalFocus?, observation,
 * repoErrors?, authoritySkips?, persistRefusals?, error?} — was read for
 * exactly one bit (enqueued > 0 → rescan the backlog) and then dropped:
 * a cycle whose every repo's invent call threw (the per-repo catch
 * swallows by design), whose backlog enqueues the shared queue refused,
 * whose authority lapsed mid-loop, or whose whole pass threw after the
 * frontier probe looked identical to a healthy quiet cycle — the tick
 * ledger kept only the phase's ok bit.
 *
 * InventCycleResult now carries the bounded `observation` verdict state
 * every return path sets (disabled, unauthorized, no-repos,
 * goal-deferred, ran, error) plus the 'ran'-only degraded counters, and
 * this journal records every completed pass: appendInventPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-invent.jsonl — healthy passes included, so
 * the journal doubles as the pass's heartbeat — and
 * appendInventPassError journals a pass that threw before reporting
 * (the frontier-probe deadline and the cycle's own catch). The daemon
 * caller skips aborted/stop-requested passes entirely — a designed
 * absence, not evidence. invent-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog. Signal keys: 'pass-error',
 * 'authority-refused', 'no-repos', 'repo-errors', 'authority-skips',
 * 'persist-refusals'.
 *
 * Signal vocabulary (classified here, once, against the cycle's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported observation:'error' (the
 *                            bounded result.error text rides detail) or
 *                            threw before reporting
 *                            (appendInventPassError): tallies stay
 *                            inside detail only — unknown, never zeroed.
 *  - 'authority-refused'   — observation:'unauthorized': the outward
 *                            mutation fence was not owned, the KILL
 *                            switch was armed, or the phase signal was
 *                            already aborted when the cycle entered —
 *                            on an armed fleet a recurring refusal means
 *                            the fence is persistently held or the kill
 *                            state is stuck.
 *  - 'no-repos'            — observation:'no-repos': generative is armed
 *                            but the enrollment list is empty after
 *                            fleet-mirror filtering — the producer can
 *                            never invent until a repo is enrolled.
 *  - 'repo-errors'         — observation:'ran' with repoErrors > 0: that
 *                            many repos' per-repo block threw (the
 *                            invent call, repo-state build or enqueue
 *                            path) and the loop swallowed each by
 *                            design; a pass where every repo failed
 *                            reads identical to a quiet one without
 *                            the count.
 *  - 'authority-skips'     — observation:'ran' with authoritySkips > 0:
 *                            that many repos were skipped because
 *                            outward authority or enrollment lapsed
 *                            mid-cycle (fence lost, KILL armed, phase
 *                            aborted, unenrolled between checks).
 *  - 'persist-refusals'    — observation:'ran' with persistRefusals > 0:
 *                            that many repos invented fresh items the
 *                            shared backlog enqueue refused or failed
 *                            to write (ok:false with work to persist) —
 *                            invented work silently dropped.
 *
 * Designed absences emit NO signal: observation:'disabled' (the
 * generative flag is off — the daemon never reaches the cycle and
 * other callers get an honest row anyway), 'goal-deferred' (active-goal
 * focus holding new invention is the machinery working), a 'ran' pass
 * with all counters zero (a healthy quiet cycle — repos produced
 * nothing new or everything deduped), and the daemon-side pre-pass
 * skips (gates closed, 'no-frontier') which never reach the cycle at
 * all — the job simply does not run, expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * derive from the result's own fields, detail is the pass's own tallies
 * plus the observation formatted compactly (scrubbed, bounded), and
 * nothing is inferred. An observation:'error' result journals
 * 'pass-error' with the bounded error text only — its zeroed tallies
 * are untrusted and never printed as measured. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the pass
 * it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { InventCycleResult } from '../generative/invent-cycle.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-invent.jsonl. */
export const INVENT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-invent.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the six pass-level keys. */
export const INVENT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const INVENT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function inventRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: inventRunsDir()). */
export function inventPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? inventRunsDir(), INVENT_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads and returns early — an 'error' observation measured
 * nothing trustworthy — then the observation's own refused/absent states,
 * then the 'ran' degraded counters. Designed absences emit nothing.
 */
function classifyPass(result: InventCycleResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= INVENT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  const obs = result.observation;
  if (obs === 'error') {
    signal('pass-error');
    return signals;
  }
  if (obs === 'unauthorized') signal('authority-refused');
  if (obs === 'no-repos') signal('no-repos');
  if (obs === 'ran') {
    if ((result.repoErrors ?? 0) > 0) signal('repo-errors');
    if ((result.authoritySkips ?? 0) > 0) signal('authority-skips');
    if ((result.persistRefusals ?? 0) > 0) signal('persist-refusals');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every non-error pass row's detail. */
function tallyDetail(result: InventCycleResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['obs', result.observation],
    ['invented', result.invented],
    ['enqueued', result.enqueued],
  ];
  if (result.deferredByGoalFocus === true) parts.push(['deferred', true]);
  if (result.goalFocus !== undefined) {
    parts.push(['activeGoals', result.goalFocus.actionableActiveGoalCount]);
    parts.push(['goalThreshold', result.goalFocus.activeThreshold]);
  }
  if (result.repoErrors !== undefined) parts.push(['repoErrors', result.repoErrors]);
  if (result.authoritySkips !== undefined) parts.push(['authoritySkips', result.authoritySkips]);
  if (result.persistRefusals !== undefined) parts.push(['persistRefusals', result.persistRefusals]);
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract invent-pass-backlog.ts validates. */
export interface InventPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: InventCycleResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.observation === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendInventRow(
  row: InventPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? inventPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed invent cycle (runInventCycle). A pass
 * on an armed fleet with readable inputs journals a clean heartbeat row
 * — the row records what the cycle saw and a designed absence (the flag
 * off, a goal-focus hold, a quiet dedup window's zero enqueues) is not
 * adverse evidence.
 */
export function appendInventPass(
  result: InventCycleResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // An 'error' observation measured nothing trustworthy — the bounded
  // error text the cycle carried is the detail, never the zeroed
  // tallies.
  const detail = result.observation === 'error'
    ? [`error=${(result.error ?? 'invent cycle failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendInventRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, INVENT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * phase's catch path (a frontier-probe deadline or an unexpected cycle
 * failure inside the tick wrapper). `detail` is the caller's scrubbed
 * error text; the pass never measured anything, so the row carries no
 * tallies — unknown is never zeroed.
 */
export function appendInventPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendInventRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, INVENT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
