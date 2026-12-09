/**
 * retro-sweep-pass-journal.ts — per-pass journal of the daemon's
 * retro-sweep scheduler.
 *
 * The daemon's `retro-sweep-sync` off-tick job (src/core/daemon/loop.ts)
 * runs runRetroSweepSync (src/core/learn/retro/sweep-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which attempts the self-gated nightly retro
 * (runNightlyRetro) and then, only when the last COMPLETED sweep from
 * any caller is older than the shared hourly interval, runs
 * sweepRetros: the pass that produces the retros and knowledge
 * candidates withApprovedKnowledge injects into every dispatched
 * prompt. Until this journal its whole {state, lastSweptAt, nightly,
 * sweep} result was returned to the tick wrapper and reduced to the
 * ok/skipped/degraded verdict the tick ledger keeps:
 *
 *  - 'busy' settled 'skipped' every time. isRetroSweepInFlight covers
 *    the sweepRetros promise ANY caller in this process holds — in the
 *    daemon that is only this job, single-flight — so a 'busy' pass
 *    means an earlier sweep never settled: a hung store read or model
 *    call that outlived the off-tick deadline and finished detached,
 *    leaving the shared in-flight promise pending forever. Every later
 *    cadence pass then deferred while the learning pipeline starved —
 *    and nothing anywhere recorded it.
 *  - 'error' discarded its cause entirely: the sync's catch returned
 *    {state:'error'} with no failure text, so a throwing deps load, a
 *    broken retro-sweep.json read or a dead sweep call looked identical
 *    to a bare degraded bit.
 *  - A pass that threw before reporting (a module load or deadline
 *    failure inside the tick wrapper) left only the tick ledger's
 *    error bit.
 *
 * RetroSweepSyncResult now carries the bounded error text and this
 * journal records every completed pass: appendRetroSweepPass writes
 * one bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-retro-sweep-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendRetroSweepPassError journals a pass that threw before
 * reporting. retro-sweep-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'  — the pass reported state:'error' (the nightly
 *                    attempt's catch, the sweptAt state read, the deps
 *                    load or the sweep call threw inside the sync —
 *                    the bounded result.error text rides detail) or
 *                    threw before reporting (appendRetroSweepPassError):
 *                    tallies stay inside detail only — unknown, never
 *                    zeroed.
 *  - 'sweep-busy'  — the pass reported state:'busy': a sweepRetros
 *                    promise is still pending in this process, so the
 *                    freshness gate deferred. Transient busy is a
 *                    designed deferral — another caller's sweep
 *                    finishing — but the shared in-flight promise
 *                    never clears on a wedged sweep, and recurring
 *                    busy across days is the starvation mode above.
 *
 * Designed absences emit NO signal: state:'fresh' (a completed sweep
 * younger than the shared hourly interval — the Verse console timer,
 * a manual POST or a stale-GET kick holds the cadence on a console
 * install; on a headless install this job IS the cadence), state:
 * 'disabled' (ASHLR_RETRO_SWEEP_TIMER=0 or a test runner — the env
 * gate refused the pass before any work), and state:'stopped' (the
 * abort signal fired mid-pass — the daemon caller does not journal
 * aborted passes at all). A 'swept' pass whose sweep.unavailable lists
 * degraded sources emits no pass-level signal either: the sweep
 * journals its own per-source outcome rows to
 * ~/.ashlr/learn/retro-sweeps.jsonl and retro-sweep-backlog.ts owns
 * that recurrence — the pass journal carries the labels inside detail
 * as heartbeat evidence, never a second verdict on the same evidence.
 * The nightly outcome likewise stays detail-only: runNightlyRetro
 * journals its own terminal rows to nightly-retro.jsonl and
 * nightly-retro-backlog.ts folds them.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, and detail prints only
 * measured values: the nightly counts print only on status
 * 'completed' (every other status zero-fills them — untrusted, never
 * printed as measured), the sweep tallies print only when the pass
 * actually swept, and lastSweptAt/nightly print only when the gate
 * reached them. Nothing is inferred. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { RetroSweepSyncResult } from '../learn/retro/sweep-sync.js';

/** Journal path relative to the runs dir: metrics/improve-retro-sweep-sync.jsonl. */
export const RETRO_SWEEP_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-retro-sweep-sync.jsonl');
/** Signal keys kept per row; the vocabulary is two pass-level keys. */
export const RETRO_SWEEP_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const RETRO_SWEEP_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row; the tally vocabulary is bounded by the result shape. */
const MAX_DETAIL_PARTS = 14;
/** Error text kept inside a pass row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/** Unavailable source labels kept inside one detail line (the sweep's vocabulary is closed and small). */
const MAX_UNAVAILABLE_LABELS = 8;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function retroSweepRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: retroSweepRunsDir()). */
export function retroSweepPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? retroSweepRunsDir(), RETRO_SWEEP_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads; 'busy' follows — both derive from the result's own
 * state field, the only evidence the pass reports.
 */
function classifyPass(result: RetroSweepSyncResult): string[] {
  const signals: string[] = [];
  if (result.state === 'error') signals.push('pass-error');
  if (result.state === 'busy') signals.push('sweep-busy');
  return signals.slice(0, RETRO_SWEEP_PASS_MAX_SIGNALS).map((s) => s.slice(0, MAX_SIGNAL_CHARS));
}

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Every printed field is a value the pass actually measured: counts
 * print only where the producer measured them (a 'completed' nightly;
 * a real sweep result), never the zero-filled placeholders other
 * statuses carry.
 */
function tallyDetail(result: RetroSweepSyncResult): string {
  const parts: string[] = [`state=${result.state}`];
  if (typeof result.lastSweptAt === 'string' && result.lastSweptAt !== '') {
    parts.push(`lastSwept=${result.lastSweptAt}`);
  }
  const nightly = result.nightly;
  if (nightly !== null && nightly !== undefined && typeof nightly.status === 'string') {
    parts.push(`nightly=${nightly.status}`);
    if (nightly.status === 'completed') {
      parts.push(`nJobs=${nightly.jobs}`, `nReviews=${nightly.reviews}`, `nProposals=${nightly.proposals}`);
    }
  }
  const sweep = result.sweep;
  if (sweep !== null && sweep !== undefined) {
    parts.push(`created=${sweep.created}`, `candidates=${sweep.candidates}`, `refined=${sweep.modelRefined}`);
    const unavailable = Array.isArray(sweep.unavailable) ? sweep.unavailable : [];
    const labels = unavailable.slice(0, MAX_UNAVAILABLE_LABELS);
    parts.push(`unavailable=${labels.length === 0 ? 'none' : labels.join(',')}${unavailable.length > labels.length ? '+more' : ''}`);
  }
  if (typeof result.error === 'string' && result.error !== '') {
    parts.push(`error=${result.error.slice(0, MAX_ERROR_DETAIL_CHARS)}`);
  }
  return parts.slice(0, MAX_DETAIL_PARTS).join(' ');
}

/** One journaled pass row — the contract retro-sweep-pass-backlog.ts validates. */
export interface RetroSweepPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: RetroSweepSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendRetroSweepRow(
  row: RetroSweepPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? retroSweepPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed retro-sweep pass
 * (runRetroSweepSync). A pass over an armed fleet journals a clean
 * heartbeat row whether it swept, found the cadence fresh, deferred on
 * an in-flight sweep or refused on the env gate — the row records what
 * the pass saw and a designed absence is not adverse evidence.
 */
export function appendRetroSweepPass(
  result: RetroSweepSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  appendRetroSweepRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(tallyDetail(result)).slice(0, RETRO_SWEEP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendRetroSweepPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendRetroSweepRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, RETRO_SWEEP_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
