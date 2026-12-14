/**
 * outcome-watcher-pass-journal.ts — per-pass journal of the daemon's
 * real-world outcome watcher.
 *
 * Inside the producer-maintenance block of ancillary maintenance
 * (src/core/daemon/loop.ts, gated by foundry.outcomeWatcher !== false)
 * each pass calls scanRealWorldOutcomes
 * (src/core/fleet/outcome-watcher.ts): it enumerates the enrolled
 * repos' auto-merged proposals, inspects up to
 * MAX_OUTCOME_CANDIDATES_PER_PASS (25) merge windows per pass for
 * post-merge reverts and follow-up fixes, and writes signed
 * post-merge observations — the adverse-outcome evidence that feeds
 * judge calibration, learned-skill credit and outcome-driven router
 * weights. The pass self-throttles to one real scan per 6h through
 * the monitoring cursor.
 *
 * Until this journal the pass's whole OutcomeScan — scanned, reverts,
 * followUps, skipped, throttled, sourceComplete,
 * candidateLimitReached, skippedReason — was awaited and dropped.
 * Every degraded mode looked identical to a healthy quiet pass:
 *
 *  - sourceComplete:false covers the blindnesses the scan itself
 *    cannot distinguish in its return value: proposal/trace
 *    enumeration or candidate-bound reads that came back degraded,
 *    a skipped candidate whose evidence was never examined, and an
 *    internal catch. The detector then certifies "no adverse outcome"
 *    on evidence it never fully read — while judge calibration and
 *    router weights consume the resulting observation stream.
 *  - candidateLimitReached:true means more inspectable merge windows
 *    survived the filters than the 25-per-pass bound allows — the
 *    outcome detector falls behind merges it could otherwise
 *    inspect, silently.
 *  - skippedReason set ('ancillary-budget' | 'phase-cancelled')
 *    means the shared ancillary observation budget or a daemon stop
 *    cut the pass short mid-scan — the cursor resumes next pass but
 *    coverage that tick was partial, and a pass that keeps getting
 *    starved never catches up.
 *
 * appendOutcomeWatcherPass writes one bounded
 * {v:1, at, state, signals[], detail} row per completed scan —
 * healthy passes included, so the journal doubles as the pass's
 * heartbeat — and outcome-watcher-pass-backlog.ts folds the
 * recurring adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the result's own
 * fields — the only place that parses them):
 *  - 'pass-interrupted' — result.skippedReason is set: the shared
 *                          ancillary budget or a phase cancel stopped
 *                          the scan before it finished its candidate
 *                          set.
 *  - 'candidate-limit'  — result.candidateLimitReached: more
 *                          inspectable candidates survived the
 *                          evidence filters than the per-pass bound
 *                          allows; the inspection backlog grows
 *                          faster than the pass drains it.
 *  - 'source-incomplete'— result.sourceComplete === false: the pass
 *                          could not fully account for its evidence
 *                          base. This is the umbrella the scan sets —
 *                          it also rides interrupted and
 *                          candidate-limit rows — and alone it covers
 *                          the degraded enumerations, skipped
 *                          candidates and internal faults the result
 *                          cannot name.
 *
 * Designed absences emit NO row at all: the stage runs only inside
 * producer maintenance — a dry run, a stop request, an exhausted
 * metered budget, proposal-only activation or foundry.outcomeWatcher
 * === false never reaches the scan, the same silence convention every
 * sibling pass journal keeps for passes that never ran. A pass the
 * shared ancillary budget skips before its callback runs
 * (createAncillaryObservationBudget's onSkip) likewise writes nothing
 * — that skip is already the tick ledger's evidence. A scan that
 * DOES complete journals a row even when throttled: the throttle is
 * the pass's own verdict (throttled=1 in detail), not an absent pass.
 *
 * appendOutcomeWatcherPassError writes the 'pass-error' row for the
 * one failure the scan cannot report itself: the stage's dynamic
 * import or call throwing before scanRealWorldOutcomes returned a
 * result (scanRealWorldOutcomes catches every internal failure into
 * sourceComplete:false, so a throw here means the pass never
 * measured anything).
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, and detail prints the
 * measured tallies verbatim (the result always carries real counts;
 * its throttle and early returns leave them at their measured zero,
 * which IS the measurement — the pass scanned nothing). `repos`
 * prints the enrolled-repo count the daemon handed the scan when the
 * caller supplies it — a count, never a path, so no operator-
 * identifying directory reaches the journal. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the
 * pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { OutcomeScan } from '../fleet/outcome-watcher.js';

/** Journal path relative to the runs dir: metrics/improve-outcome-watcher.jsonl. */
export const OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-outcome-watcher.jsonl');
/** Signal keys kept per row; the vocabulary is four pass-level keys. */
export const OUTCOME_WATCHER_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row; the tally vocabulary is bounded by the result shape. */
const MAX_DETAIL_PARTS = 12;
/** Enrolled-repo count bound inside the detail line. */
const MAX_REPOS = 1_000_000;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function outcomeWatcherRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: outcomeWatcherRunsDir()). */
export function outcomeWatcherPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? outcomeWatcherRunsDir(), OUTCOME_WATCHER_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed scan into bounded adverse signals. The
 * specific self-declared degradations lead (an interrupted pass lost
 * coverage it was scheduled for; a reached candidate bound starves
 * the inspection pipeline), then the umbrella source-incomplete the
 * scan sets on every degraded return — including those two.
 */
function classifyPass(result: OutcomeScan): string[] {
  const signals: string[] = [];
  // Only explicitly-measured adverse values signal — a partial result
  // (a test double, a future slimmer return) claims nothing it did not
  // measure, and unknown is never a degraded verdict.
  if (typeof result.skippedReason === 'string') signals.push('pass-interrupted');
  if (result.candidateLimitReached === true) signals.push('candidate-limit');
  if (result.sourceComplete === false) signals.push('source-incomplete');
  return signals.slice(0, OUTCOME_WATCHER_PASS_MAX_SIGNALS).map((s) => s.slice(0, MAX_SIGNAL_CHARS));
}

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Every printed field is a value the pass actually measured: the
 * result's counters are always real numbers on a completed scan (its
 * throttle and early returns leave them at the measured zero — the
 * pass scanned nothing), and a tally a partial result does not carry
 * stays unprinted — unknown is never a zero. `repos` is the count of
 * enrolled repos the caller handed the scan — never the paths, which
 * can carry operator-identifying directories.
 */
function tallyDetail(result: OutcomeScan, repos: number | undefined): string {
  const parts: Array<readonly [string, number | string | undefined]> = [];
  if (repos !== undefined && Number.isSafeInteger(repos) && repos >= 0 && repos <= MAX_REPOS) {
    parts.push(['repos', repos]);
  }
  parts.push(
    ['scanned', result.scanned],
    ['reverts', result.reverts],
    ['followUps', result.followUps],
    ['skipped', result.skipped],
    ['throttled', result.throttled === true ? 1 : result.throttled === false ? 0 : undefined],
    ['complete', result.sourceComplete === true ? 1 : result.sourceComplete === false ? 0 : undefined],
    ['limit', result.candidateLimitReached === true ? 1 : result.candidateLimitReached === false ? 0 : undefined],
  );
  if (typeof result.skippedReason === 'string') {
    parts.push(['skip', result.skippedReason.slice(0, 48)]);
  }
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract outcome-watcher-pass-backlog.ts validates. */
export interface OutcomeWatcherPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'degraded' marks a pass that recorded adverse signals, 'error' a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy scan pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function appendOutcomeWatcherRow(
  row: OutcomeWatcherPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? outcomeWatcherPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed outcome-watcher scan
 * (scanRealWorldOutcomes). Every completed pass journals a row —
 * healthy passes included, so the journal doubles as the pass's
 * heartbeat — whether it scanned clean, deferred on its throttle,
 * hit the candidate bound or reported a degraded source base.
 * `opts.repos` is the enrolled-repo count the daemon handed the scan
 * (its paths stay out of the journal); the result carries no repo of
 * its own.
 */
export function appendOutcomeWatcherPass(
  result: OutcomeScan,
  opts: { now?: Date; runsDir?: string; journalPath?: string; repos?: number } = {},
): void {
  const signals = classifyPass(result);
  appendOutcomeWatcherRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: signals.length === 0 ? 'ok' : 'degraded',
    signals,
    detail: scrubSecrets(tallyDetail(result, opts.repos)).slice(0, OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the
 * stage's dynamic import or call failing ahead of
 * scanRealWorldOutcomes's own internal catch. `detail` is the
 * caller's scrubbed error text; the pass never measured anything,
 * so the row carries no tallies — unknown is never zeroed.
 */
export function appendOutcomeWatcherPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendOutcomeWatcherRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, OUTCOME_WATCHER_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
