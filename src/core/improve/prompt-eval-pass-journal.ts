/**
 * prompt-eval-pass-journal.ts — per-pass journal of the daemon's
 * scheduled prompt-arm eval refresh.
 *
 * The daemon's `prompt-eval-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncPromptArmEval (src/core/eval/prompt-eval-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which folds stamped trajectory records into
 * a prompt-arm router-eval.v1 dataset, replays PROMPT_AB_DEFAULT_SPEC
 * through the cohort evaluator and merges the verdicts into
 * ~/.ashlr/eval/prompts/promotions.json through mergePromotions,
 * narrowed to classes the fresh eval actually measured: the scheduled
 * path that keeps live per-arm evidence reaching the promotions
 * registry dispatchPromptVariant (src/core/eval/prompt-dispatch.ts)
 * routes on. Its result — {state, considered, emitted, skipped,
 * datasetJobs, measuredClasses, unmeasuredClasses, promoted, held,
 * preservedPromoted, preservedHeld, write} — was returned to the tick
 * wrapper and dropped except for the ok/error bit the tick ledger
 * records, and 'empty' passes settled 'skipped': a pass whose stamped
 * records all failed validation, whose stamps named classes the
 * shipped spec cannot represent, or whose eval produced zero measured
 * verdicts looked identical to a designed quiet window — the
 * promotions registry silently preserved whatever it already held
 * while the A/B evidence pipeline rotted underneath.
 *
 * appendPromptEvalPass closes it the way the sibling pass journals do:
 * EVERY completed pass appends one bounded {v:1, at, state, signals[],
 * detail} row to <runsDir>/metrics/improve-prompt-eval.jsonl — the
 * runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the discoveryRunsDir
 * resolution). Healthy passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat, and
 * prompt-eval-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported state:'error' (the sync
 *                          catches internally and reports rather than
 *                          throwing) or threw before reporting
 *                          (appendPromptEvalPassError): tallies stay
 *                          inside detail only — unknown, never
 *                          zeroed.
 *  - 'stamp-invalid'     — the fold's skipped.invalidStamp tally is
 *                          nonzero: trajectory records carry
 *                          promptVariant stamps that fail the
 *                          dataset fold's validation (missing or
 *                          empty arm/classId, an out-of-vocabulary
 *                          mode, an out-of-shape id) — corrupt stamp
 *                          evidence the eval can never score,
 *                          written by a stamping bug or a journal
 *                          dialect drift.
 *  - 'stamp-spec-drift'  — skipped.unknownClass + skipped.armNotInSpec
 *                          is nonzero: valid stamps naming classes or
 *                          arms the shipped PROMPT_AB_DEFAULT_SPEC
 *                          cannot represent — the spec changed since
 *                          the records were stamped, or the records
 *                          belong to a different experiment's
 *                          cohorts; either way the scheduled eval
 *                          skips them every pass.
 *  - 'eval-unmeasured'   — state:'ok' over a nonempty emitted dataset
 *                          (datasetJobs > 0) yet measuredClasses is 0
 *                          while unmeasuredClasses is nonzero: the
 *                          eval ran to completion and not one spec
 *                          class produced a measured verdict, so
 *                          mergePromotions preserves every prior
 *                          promoted and held row and the registry
 *                          can never update — thin cohorts are the
 *                          designed case, but a streak across days
 *                          means the cohort floors or the outcome
 *                          resolution are not being met.
 *
 * Designed absences emit NO signal: state:'empty' with clean skip
 * tallies (no stamped dispatches in the 720-hour trajectory window —
 * the fleet simply has no prompt-experiment traffic yet), 'skipped'
 * (the abort signal fired — loop.ts journals nothing for an aborted
 * pass), skip tallies that are all zero, write:'empty-registry' (a
 * first run that measures nothing correctly refuses to create a
 * verdict-free registry), write:'duplicate' (the dedup mechanism
 * working), unmeasured verdicts that preserve prior rows BY DESIGN
 * when some classes did measure, and a pass over a fleet with
 * self-improvement off — the job simply does not launch, which is
 * expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the fold's per-reason skip counts formatted
 * compactly (scrubbed, bounded), and nothing is inferred. A
 * state:'error' result journals 'pass-error' with a fixed note only
 * — the sync reports no error text and its zeroed tallies are
 * untrusted, never printed as measured. The append is synchronous,
 * bounded and throws on fs failure; the daemon caller treats it as
 * best-effort so a journal problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { PromptEvalSyncResult } from '../eval/prompt-eval-sync.js';

/** Journal path relative to the runs dir: metrics/improve-prompt-eval.jsonl. */
export const PROMPT_EVAL_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-prompt-eval.jsonl');
/** Signal keys kept per row; the vocabulary is four pass-level keys. */
export const PROMPT_EVAL_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const PROMPT_EVAL_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 18;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function promptEvalRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: promptEvalRunsDir()). */
export function promptEvalPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? promptEvalRunsDir(), PROMPT_EVAL_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the fold's corrupt/drifted stamp tallies, then
 * the never-measuring eval verdict — each derived only from fields the
 * result actually reported.
 */
function classifyPass(result: PromptEvalSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= PROMPT_EVAL_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') signal('pass-error');
  const skipped = result.skipped ?? null;
  if (skipped !== null) {
    if (skipped.invalidStamp > 0) signal('stamp-invalid');
    if (skipped.unknownClass + skipped.armNotInSpec > 0) signal('stamp-spec-drift');
  }
  // The stall verdict needs the eval's own completeness evidence: a
  // real emitted dataset (datasetJobs > 0), a completed eval
  // (state:'ok' — 'empty' never reaches it, 'skipped' aborted), and
  // zero measured class verdicts while at least one class stayed
  // unmeasured. A pass that never reached the eval (null tallies)
  // stays silent — unknown is not an unmeasured eval.
  if (result.state === 'ok'
      && result.datasetJobs !== null && result.datasetJobs > 0
      && result.measuredClasses === 0
      && (result.unmeasuredClasses ?? 0) > 0) {
    signal('eval-unmeasured');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: PromptEvalSyncResult): string {
  const parts: Array<readonly [string, number | string | null | undefined]> = [
    ['state', result.state],
    ['considered', result.considered],
    ['emitted', result.emitted],
    ['datasetJobs', result.datasetJobs],
    ['measuredClasses', result.measuredClasses],
    ['unmeasuredClasses', result.unmeasuredClasses],
    ['promoted', result.promoted],
    ['held', result.held],
    ['write', result.write],
    ['preservedPromoted', result.preservedPromoted],
    ['preservedHeld', result.preservedHeld],
  ];
  const skipped = result.skipped ?? null;
  if (skipped !== null) {
    parts.push(
      ['skip.ineligible', skipped.ineligible],
      ['skip.noStamp', skipped.noStamp],
      ['skip.invalidStamp', skipped.invalidStamp],
      ['skip.unknownClass', skipped.unknownClass],
      ['skip.armNotInSpec', skipped.armNotInSpec],
      ['skip.duplicate', skipped.duplicate],
    );
  }
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract prompt-eval-pass-backlog.ts validates. */
export interface PromptEvalPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: PromptEvalSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendPromptEvalRow(
  row: PromptEvalPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? promptEvalPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed prompt-eval-sync pass
 * (syncPromptArmEval). A pass over stamped evidence that evaluated
 * cleanly — including the designed 'empty' window with no stamped
 * dispatches — journals a clean heartbeat row: the row records what
 * the pass saw and a designed absence is not adverse evidence.
 */
export function appendPromptEvalPass(
  result: PromptEvalSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' carries no error text and its tallies are
  // untrusted defaults — never print them as measured.
  const detail = result.state === 'error'
    ? ['the pass reported state:\'error\' — tallies withheld as untrusted']
    : [tallyDetail(result)];
  appendPromptEvalRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, PROMPT_EVAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendPromptEvalPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPromptEvalRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, PROMPT_EVAL_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
