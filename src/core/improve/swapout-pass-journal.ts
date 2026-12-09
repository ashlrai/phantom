/**
 * swapout-pass-journal.ts — per-pass journal of the daemon's
 * host-memory sample producer.
 *
 * The daemon's `swapout-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncSwapoutSamples (src/core/fleet/swapout-sync.ts) on EVERY
 * resident tick — outside the selfImprove cadence, since it is host
 * evidence rather than queue work — which reads the bridge's latest
 * memstat.json sample, dedups it by its own sampled_at against the
 * metrics/swapout-rate.jsonl ledger tail, and appends the
 * fleet.swapout-sample.v1 row — the tuning ledger lane-autopilot's
 * MEMORY_GUARD constants name ("tune from
 * metrics/swapout-rate.jsonl") but nothing else produced, read back by
 * `phm fleet vitals`' swapout_rate section, the console's memory-guard
 * card and memory-backlog's pressure/withheld-raise folds. Its result —
 * {state, memstatState, ledgerState, ledgerTruncated, sampledAt,
 * appended, duplicate} — was returned to the tick wrapper and reduced
 * to the ok/degraded/skipped verdict the tick ledger keeps: a pass
 * whose memstat read came back missing or degraded-looking,
 * whose dedup ledger could not be read ('ledger-blocked' — dedup
 * unverifiable, nothing appended), whose memstat document parsed but
 * carried no usable measurement, or whose recorded sample had gone
 * stale while passes kept recording ok looked identical to a healthy
 * pass folding the bridge's cadence — and a reported 'error' carried
 * no failure text at all (the sync's catch discarded it) while a pass
 * that threw before reporting left only the tick ledger's error bit.
 *
 * SwapoutSyncResult now carries the bounded error text and this
 * journal records every completed pass: appendSwapoutPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-swapout-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat (the job
 * launches every resident tick, so the row cadence is the tick
 * cadence, not the twentieth-tick self-improvement cadence the
 * sibling pass journals keep) — and appendSwapoutPassError journals a
 * pass that threw before reporting. swapout-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog. Signal keys:
 * 'pass-error', 'src-memstat-<state>', 'memstat-no-measurement',
 * 'src-ledger-<state>', 'ledger-blocked', 'sample-stale'.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (an
 *                            unexpected failure or a failed ledger
 *                            append — the bounded result.error text
 *                            rides detail) or threw before reporting
 *                            (appendSwapoutPassError): tallies stay
 *                            inside detail only — unknown, never
 *                            zeroed.
 *  - 'src-memstat-<state>' — the memstat.json read behind the pass
 *                            reported a non-'healthy' state the pass
 *                            cannot fold honestly from: 'missing' |
 *                            'degraded'. 'missing' means no file
 *                            exists at the resolved path — the
 *                            bridge's producer is not writing (or the
 *                            runs dir resolves differently for the
 *                            daemon); 'degraded' means the file is
 *                            unreadable, oversized or unparseable —
 *                            the same pass also reports 'no-sample',
 *                            and the daemon caller separately throws
 *                            on a degraded memstat so the tick phase
 *                            records degraded too. On a host where
 *                            the bridge legitimately never runs this
 *                            is a designed absence — the backlog
 *                            item's own brief names that check.
 *  - 'memstat-no-measurement' — state:'no-sample' with memstatState
 *                            'healthy': the document parsed but
 *                            carried no usable measurement — no
 *                            timestamp, every stat field null, or a
 *                            timestamp beyond the future-skew bound.
 *                            The producer is alive and writing a
 *                            hollow sample, so the ledger starves
 *                            while every pass records a quiet skip.
 *  - 'src-ledger-<state>'  — state:'ledger-blocked' with ledgerState
 *                            'unreadable' | 'not-file': a valid
 *                            sample exists but the dedup ledger
 *                            cannot be read, so dedup is unverifiable
 *                            and nothing was appended — the
 *                            swapout-rate ledger's only writer is
 *                            refusing to record while every consumer
 *                            (fleet vitals, memory-backlog, the
 *                            MEMORY_GUARD tuning note) reads a
 *                            ledger that stopped growing.
 *  - 'ledger-blocked'      — state:'ledger-blocked' but no usable
 *                            ledger read state: the block itself is
 *                            the adverse fact (dedup unverifiable,
 *                            nothing appended), the specific state
 *                            unreported.
 *  - 'sample-stale'        — the pass carried a sampledAt older than
 *                            SWAPOUT_SAMPLE_STALE_MS at pass time:
 *                            the bridge's latest sample has not
 *                            advanced while the file still reads
 *                            healthy — the producer stalled (or the
 *                            host slept/hibernated past the bound)
 *                            and every pass records 'ok' on the same
 *                            deduped timestamp, so the ledger stops
 *                            growing under a green phase verdict.
 *                            The bound is a day — far past the
 *                            fleet's 5-minute display-stale line
 *                            (FLEET_MEMORY_STALE_MS) and past routine
 *                            host sleep, so only a genuinely stalled
 *                            producer reaches it.
 *
 * Designed absences emit NO signal: an aborted pass (the daemon
 * caller does not journal aborted passes at all), a 'missing' or
 * clean 'read' ledger state on a completed pass ('missing' is the
 * never-recorded first-run ledger — the pass appends into it), a
 * truncated ledger tail (the bounded read clipping older bytes is
 * normal — dedup still covers the retained window, and the detail
 * line marks the truncation), a 'duplicate' tally (the pass cadence
 * is every resident tick while the bridge samples at its own
 * cadence, so most passes legitimately re-read an already-recorded
 * sample), zero appended rows on a quiet window, and a pass over a
 * host where the bridge never runs — expected silence once the
 * backlog item's own check names it, not per-pass evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields plus the pass clock
 * for sample-stale, detail is the pass's own tallies plus the two
 * source read states formatted compactly (scrubbed, bounded), and
 * nothing is inferred. A state:'error' result journals 'pass-error'
 * with the bounded error text only — its zeroed tallies are
 * untrusted and never printed as measured. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the
 * pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SwapoutSyncResult } from '../fleet/swapout-sync.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-swapout-sync.jsonl. */
export const SWAPOUT_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-swapout-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the two source cells plus the pass-level keys. */
export const SWAPOUT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const SWAPOUT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * A recorded sample older than this at pass time signals 'sample-stale':
 * the bridge's memstat producer has not advanced its timestamp while the
 * file still reads healthy. A day sits far past FLEET_MEMORY_STALE_MS
 * (the live view's 5-minute display bound) and past routine host sleep —
 * only a genuinely stalled producer reaches it.
 */
export const SWAPOUT_SAMPLE_STALE_MS = 24 * 3_600_000;
/**
 * The memstat read states that signal: both non-'healthy' states —
 * 'missing' (no producer file at the resolved path) and 'degraded'
 * (unreadable, oversized or unparseable document) — leave the pass
 * with nothing honest to fold.
 */
const ADVERSE_MEMSTAT_STATES: ReadonlySet<string> = new Set(['missing', 'degraded']);
/** The dedup ledger's read states that signal on a blocked pass — 'missing' never reaches one (a clean empty ledger appends). */
const ADVERSE_LEDGER_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function swapoutRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: swapoutRunsDir()). */
export function swapoutPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? swapoutRunsDir(), SWAPOUT_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the two source cells in memstat-then-ledger
 * order so the same pass always yields the same row, then the
 * measurement and staleness verdicts — meaningful only once the pass
 * produced or attempted a sample.
 */
function classifyPass(result: SwapoutSyncResult, nowMs: number): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= SWAPOUT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
    return signals;
  }
  if (typeof result.memstatState === 'string' && ADVERSE_MEMSTAT_STATES.has(result.memstatState)) {
    signal(`src-memstat-${result.memstatState}`);
  } else if (result.state === 'no-sample' && result.memstatState === 'healthy'
    && (result.sampledAt === null || result.sampledAt === '')) {
    // The document parsed but carried no usable measurement — the
    // producer writes hollow samples while every pass records a quiet
    // designed skip. A parsed sample timestamp means the measurement
    // itself was fine (the sync's only other no-sample+healthy shape
    // is the aborted pass, which the caller never journals).
    signal('memstat-no-measurement');
  }
  if (result.state === 'ledger-blocked') {
    // The pass did no append: without a readable seen-set dedup is
    // unverifiable, so a valid sample was refused recording. Name the
    // ledger's read state when the pass reported one; a blocked pass
    // whose state went unreported still signals — 'ok' would lie.
    const ledgerState = result.ledgerState;
    signal(typeof ledgerState === 'string' && ADVERSE_LEDGER_STATES.has(ledgerState)
      ? `src-ledger-${ledgerState}`
      : 'ledger-blocked');
  }
  if (typeof result.sampledAt === 'string' && result.sampledAt !== '') {
    const sampledMs = Date.parse(result.sampledAt);
    if (Number.isFinite(sampledMs) && nowMs - sampledMs > SWAPOUT_SAMPLE_STALE_MS) {
      signal('sample-stale');
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: SwapoutSyncResult): string {
  const ledger = typeof result.ledgerState === 'string'
    ? `${result.ledgerState}${result.ledgerTruncated ? '+T' : ''}`
    : 'unreported';
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['memstat', result.memstatState],
    ['ledger', ledger],
    ['sampledAt', result.sampledAt],
    ['appended', result.appended],
    ['dup', result.duplicate],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract swapout-pass-backlog.ts validates. */
export interface SwapoutPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: SwapoutSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendSwapoutRow(
  row: SwapoutPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? swapoutPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed swapout-sync pass (syncSwapoutSamples).
 * A pass over a readable memstat and dedup ledger journals a clean
 * heartbeat row — the row records what the pass saw and a designed
 * absence (a missing first-run ledger, an already-recorded sample)
 * is not adverse evidence.
 */
export function appendSwapoutPass(
  result: SwapoutSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const nowMs = (opts.now ?? new Date()).getTime();
  const signals = classifyPass(result, nowMs);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'swapout sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result)];
  appendSwapoutRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, SWAPOUT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendSwapoutPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendSwapoutRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, SWAPOUT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
