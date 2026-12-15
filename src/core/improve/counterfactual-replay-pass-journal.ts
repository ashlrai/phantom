/**
 * counterfactual-replay-pass-journal.ts — per-pass journal of the
 * daemon's counterfactual judge-calibration replay.
 *
 * Inside the producer-maintenance block of ancillary maintenance
 * (src/core/daemon/loop.ts, gated by foundry.counterfactual === true)
 * each pass calls runCounterfactualReplay
 * (src/core/fleet/counterfactual.ts): it takes the judged proposals
 * that already have a realized outcome, re-judges each recoverable
 * diff with the CURRENT frontier judge — a judge that never saw the
 * outcome — and persists a secret-scrubbed CounterfactualReport to
 * ~/.ashlr/fleet/calibration.json: per-original-judge-engine Cohen's
 * kappa and per-work-source accuracy against realized outcomes. The
 * pass self-schedules to roughly every twentieth maintenance tick and
 * retries when the shared ancillary budget skips it.
 *
 * Until this journal the pass's whole CounterfactualReport — replayed,
 * agreements, disagreements, the per-engine kappa and per-source
 * accuracy cell counts, and the plain-language notes for runs that
 * could not replay anything — was awaited and dropped. The persisted
 * report reaches counterfactualCalibrationBacklogItems only when a
 * replay SUCCEEDS and writes it; a pass that ran but replayed nothing,
 * or threw before reporting, left no pass-level trace — the same
 * "degraded looks identical to healthy quiet" blindness the sibling
 * pass journals were built to close.
 *
 * appendCounterfactualReplayPass writes one bounded
 * {v:1, at, state, signals[], detail} row per completed replay —
 * healthy passes included, so the journal doubles as the pass's
 * heartbeat — and counterfactual-replay-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the report's own
 * fields — the only place that parses them):
 *  - 'no-replay' — report.replayed === 0 while report.notes is
 *                 non-empty: the pass ran to completion but measured
 *                 nothing. The notes name why (no judged proposals
 *                 with realized outcomes, no recoverable diffs, a
 *                 non-positive sample cap); a fleet early enough to
 *                 have no judged outcomes is a designed absence the
 *                 recurrence+recency fold suppresses, while a replay
 *                 that keeps measuring nothing on an established
 *                 fleet means the judge-calibration loop is dark.
 *
 * Designed absences emit NO row at all: the stage runs only inside
 * producer maintenance — a dry run, a stop request, an exhausted
 * metered budget, proposal-only activation or
 * foundry.counterfactual === false never reaches the replay, the same
 * silence convention every sibling pass journal keeps for passes that
 * never ran. A pass the shared ancillary budget skips before its
 * callback runs (createAncillaryObservationBudget's onSkip) likewise
 * writes nothing — that skip is already the tick ledger's evidence and
 * only re-arms counterfactualReplayPending.
 *
 * appendCounterfactualReplayPassError writes the 'pass-error' row for
 * the one failure the replay cannot report itself: the stage's dynamic
 * import or call throwing before runCounterfactualReplay returned a
 * report.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the report's own fields, and detail prints the
 * measured tallies verbatim (the report always carries real counts;
 * its empty-run early returns leave them at their measured zero,
 * which IS the measurement — the pass replayed nothing). No proposal
 * ids, judge engines, work sources or note text reach the journal —
 * the tallies are counts, and the calibration cells' own degradation
 * stays with counterfactualCalibrationBacklogItems, which owns the
 * measurement content. The append is synchronous, bounded and throws
 * on fs failure; the daemon caller treats it as best-effort so a
 * journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { CounterfactualReport } from '../fleet/counterfactual.js';

/** Journal path relative to the runs dir: metrics/improve-counterfactual-replay.jsonl. */
export const COUNTERFACTUAL_REPLAY_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-counterfactual-replay.jsonl');
/** Signal keys kept per row; the vocabulary is two pass-level keys. */
export const COUNTERFACTUAL_REPLAY_PASS_MAX_SIGNALS = 2;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const COUNTERFACTUAL_REPLAY_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row; the tally vocabulary is bounded by the report shape. */
const MAX_DETAIL_PARTS = 12;
/** Cell-count bounds inside the detail line. */
const MAX_CELLS = 1_000_000;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function counterfactualReplayRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: counterfactualReplayRunsDir()). */
export function counterfactualReplayPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? counterfactualReplayRunsDir(), COUNTERFACTUAL_REPLAY_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed replay into bounded adverse signals. Only an
 * explicitly-measured empty replay signals — a partial report (a test
 * double, a future slimmer return) claims nothing it did not measure,
 * and unknown is never a degraded verdict.
 */
function classifyPass(report: CounterfactualReport): string[] {
  const signals: string[] = [];
  const replayed = report.replayed;
  const notes = Array.isArray(report.notes) ? report.notes.length : 0;
  if (typeof replayed === 'number' && replayed === 0 && notes > 0) signals.push('no-replay');
  return signals.slice(0, COUNTERFACTUAL_REPLAY_PASS_MAX_SIGNALS).map((s) => s.slice(0, MAX_SIGNAL_CHARS));
}

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Every printed field is a value the pass actually measured: the
 * report's counters are always real numbers on a completed replay (its
 * empty-run early returns leave them at the measured zero — the pass
 * replayed nothing), and a tally a partial report does not carry
 * stays unprinted — unknown is never a zero. Cell counts are counts of
 * the report's own maps, never their contents.
 */
function tallyDetail(report: CounterfactualReport): string {
  const parts: Array<readonly [string, number | undefined]> = [];
  const count = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= MAX_CELLS ? v : undefined;
  parts.push(
    ['replayed', count(report.replayed)],
    ['agreements', count(report.agreements)],
    ['disagreements', count(report.disagreements)],
    ['details', count(Array.isArray(report.details) ? report.details.length : undefined)],
    ['notes', count(Array.isArray(report.notes) ? report.notes.length : undefined)],
    ['judges', count(report.kappaByJudge !== null && typeof report.kappaByJudge === 'object' ? Object.keys(report.kappaByJudge).length : undefined)],
    ['sources', count(report.calibrationBySource !== null && typeof report.calibrationBySource === 'object' ? Object.keys(report.calibrationBySource).length : undefined)],
  );
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract counterfactual-replay-pass-backlog.ts validates. */
export interface CounterfactualReplayPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'degraded' marks a pass that recorded adverse signals, 'error' a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy replay pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function appendCounterfactualReplayRow(
  row: CounterfactualReplayPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? counterfactualReplayPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed counterfactual replay
 * (runCounterfactualReplay). Every completed pass journals a row —
 * healthy passes included, so the journal doubles as the pass's
 * heartbeat — whether it replayed clean, measured nothing or hit an
 * empty-run early return.
 */
export function appendCounterfactualReplayPass(
  report: CounterfactualReport,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(report);
  appendCounterfactualReplayRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: signals.length === 0 ? 'ok' : 'degraded',
    signals,
    detail: scrubSecrets(tallyDetail(report)).slice(0, COUNTERFACTUAL_REPLAY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * stage's dynamic import or call failing ahead of
 * runCounterfactualReplay's own return. `detail` is the caller's
 * scrubbed error text; the pass never measured anything, so the row
 * carries no tallies — unknown is never zeroed.
 */
export function appendCounterfactualReplayPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendCounterfactualReplayRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, COUNTERFACTUAL_REPLAY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
