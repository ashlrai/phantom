/**
 * post-merge-stability-pass-journal.ts — per-pass journal of the
 * daemon's post-merge stability observer.
 *
 * Inside the regression-sentinel block of ancillary maintenance
 * (src/core/daemon/loop.ts, gated by foundry.regressionSentinel) each
 * pass that ends in a fresh green observation calls
 * observePostMergeStability (src/core/fleet/post-merge-stability-observer.ts)
 * for the monitored repo: it scans that repo's applied proposals whose
 * signed GitHub merge handoffs have outlived the stable window, rules
 * out candidates already carrying adverse post-merge evidence or a
 * recorded stable witness, inspects at most MAX_INSPECTIONS_PER_TICK
 * (one) merge windows per pass, and writes the survivors as signed
 * stable-window witnesses + cohorts through
 * recordStableWindowWitnesses — the positive evidence
 * post-merge-credit.ts requires as release witness #4 before it frees
 * a proposal's credit hold.
 *
 * Until this journal the observation's whole
 * PostMergeStabilityObservationResult — attempted, stable,
 * alreadyStable, adverse, inconclusive, witnessesRecorded,
 * cohortsRecorded, cohortsReplayed, writeFailed, sourceComplete,
 * candidateLimitReached — was consumed for exactly one field
 * (candidateAfter, which advances the monitoring cursor) and then
 * dropped. Every degraded mode looked identical to a healthy quiet
 * pass:
 *
 *  - sourceComplete:false covers four different blindnesses the
 *    observer itself cannot distinguish in its return value: the
 *    early validation return (a green observation that fails the
 *    observer's stricter freshness/authority/isolation checks — the
 *    mismatch means stability observation NEVER runs and witnesses
 *    are never produced), degraded or incomplete proposals/adverse/
 *    stability stores, a failed final re-read, and an internal catch.
 *    Credit release then fails closed on missing witness #4 while
 *    every surface looks healthy.
 *  - candidateLimitReached:true means the inspectable backlog exceeds
 *    the one-inspection-per-pass bound — the witness pipeline is
 *    falling behind merges it could otherwise certify, silently.
 *  - writeFailed:true means recordStableWindowWitnesses reported
 *    cohort write failures — candidates that proved stable produced
 *    no durable witness, so the same merges are re-inspected every
 *    pass and the credit they should release never does.
 *
 * appendPostMergeStabilityPass writes one bounded
 * {v:1, at, state, signals[], detail} row per completed observation
 * to <runsDir>/metrics/improve-post-merge-stability.jsonl — healthy
 * passes included, so the journal doubles as the pass's heartbeat —
 * and post-merge-stability-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the result's own
 * fields — the only place that parses them):
 *  - 'write-failed'      — result.writeFailed: the stable-window
 *                          cohort write reported failures (or recorded
 *                          fewer cohorts than candidates), so proven-
 *                          stable merges left no durable witness.
 *  - 'candidate-limit'   — result.candidateLimitReached: more
 *                          inspectable candidates survived the
 *                          evidence filters than the per-pass
 *                          inspection bound allows; the backlog grows
 *                          faster than the pass drains it.
 *  - 'source-incomplete' — result.sourceComplete === false: the pass
 *                          could not fully account for its evidence
 *                          base. This is the umbrella the observer
 *                          itself sets — it also rides write-failed
 *                          and candidate-limit rows — and alone it
 *                          covers the validation rejections, degraded
 *                          stores, failed re-reads and internal faults
 *                          the result cannot name.
 *
 * Designed absences emit NO row at all: the observer runs only inside
 * a regression-sentinel pass that produced a fresh green observation
 * — a sentinel that is disabled, unconfigured, mid-rotation on a red
 * or inconclusive repo, or stopped writes nothing, the same silence
 * convention every sibling pass journal keeps for passes that never
 * ran. There is no pass-error row: observePostMergeStability is
 * contracted to catch every internal failure into
 * sourceComplete:false — the 'source-incomplete' signal IS its error
 * channel — and the call site journals best-effort inside the
 * sentinel's own try, so a throw between the observation and the
 * append is already the sentinel pass's evidence, not this pass's.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, and detail prints the
 * measured tallies verbatim (the result always carries real counts;
 * its early returns leave them at their measured zero, which IS the
 * measurement — the pass attempted nothing). repo rides detail as the
 * monitored repo's basename only: the absolute local path can carry
 * operator-identifying directories that have no place in a journal
 * prompts quote. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { PostMergeStabilityObservationResult } from '../fleet/post-merge-stability-observer.js';

/** Journal path relative to the runs dir: metrics/improve-post-merge-stability.jsonl. */
export const POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-post-merge-stability.jsonl');
/** Signal keys kept per row; the vocabulary is three pass-level keys. */
export const POST_MERGE_STABILITY_PASS_MAX_SIGNALS = 4;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const POST_MERGE_STABILITY_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row; the tally vocabulary is bounded by the result shape. */
const MAX_DETAIL_PARTS = 14;
/** Monitored-repo basename bound inside the detail line. */
const MAX_REPO_CHARS = 96;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function postMergeStabilityRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: postMergeStabilityRunsDir()). */
export function postMergeStabilityPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? postMergeStabilityRunsDir(), POST_MERGE_STABILITY_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed observation into bounded adverse signals.
 * The specific self-declared degradations lead (a failed witness
 * write loses produced evidence; a reached candidate bound starves
 * the pipeline), then the umbrella source-incomplete the observer
 * sets on every degraded return — including those two.
 */
function classifyPass(result: PostMergeStabilityObservationResult): string[] {
  const signals: string[] = [];
  // Only explicitly-measured adverse values signal — a partial result
  // (a test double, a future slimmer return) claims nothing it did not
  // measure, and unknown is never a degraded verdict.
  if (result.writeFailed === true) signals.push('write-failed');
  if (result.candidateLimitReached === true) signals.push('candidate-limit');
  if (result.sourceComplete === false) signals.push('source-incomplete');
  return signals.slice(0, POST_MERGE_STABILITY_PASS_MAX_SIGNALS).map((s) => s.slice(0, MAX_SIGNAL_CHARS));
}

/**
 * Compact recorded-tally suffix shared by every pass row's detail.
 * Every printed field is a value the pass actually measured: the
 * result's counters are always real numbers on a completed pass (its
 * early returns leave them at the measured zero — the pass attempted
 * nothing), and a tally a partial result does not carry stays
 * unprinted — unknown is never a zero. repo prints as the monitored
 * repo's basename — never the absolute path, which can carry
 * operator-identifying directories.
 */
function tallyDetail(result: PostMergeStabilityObservationResult, repo: string | undefined): string {
  const parts: Array<readonly [string, number | string | undefined]> = [];
  if (typeof repo === 'string' && repo !== '') {
    parts.push(['repo', basename(repo).slice(0, MAX_REPO_CHARS)]);
  }
  parts.push(
    ['attempted', result.attempted],
    ['stable', result.stable],
    ['already', result.alreadyStable],
    ['adverse', result.adverse],
    ['inconclusive', result.inconclusive],
    ['witnesses', result.witnessesRecorded],
    ['cohorts', result.cohortsRecorded],
    ['replayed', result.cohortsReplayed],
  );
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract post-merge-stability-pass-backlog.ts validates. */
export interface PostMergeStabilityPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'degraded' marks a pass that recorded adverse signals. */
  state: 'ok' | 'degraded';
  /** Adverse signal keys; empty on a fully healthy observation pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function appendPostMergeStabilityRow(
  row: PostMergeStabilityPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? postMergeStabilityPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed post-merge stability observation
 * (observePostMergeStability). Every completed pass journals a row —
 * healthy passes included, so the journal doubles as the pass's
 * heartbeat — whether it certified witnesses, found only
 * already-recorded or inconclusive candidates, or reported a degraded
 * source base. `opts.repo` is the monitored repo the sentinel pass
 * observed (its basename rides detail); the result carries no repo of
 * its own.
 */
export function appendPostMergeStabilityPass(
  result: PostMergeStabilityObservationResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string; repo?: string } = {},
): void {
  const signals = classifyPass(result);
  appendPostMergeStabilityRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: signals.length === 0 ? 'ok' : 'degraded',
    signals,
    detail: scrubSecrets(tallyDetail(result, opts.repo)).slice(0, POST_MERGE_STABILITY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
