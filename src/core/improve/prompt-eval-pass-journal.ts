/**
 * prompt-eval-pass-journal.ts — per-pass journal of the daemon's
 * prompt-arm eval refresh.
 *
 * The daemon's `prompt-eval-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncPromptArmEval (src/core/eval/prompt-eval-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which folds the bounded trajectory read into a
 * prompt-arm router-eval.v1 dataset, replays the shipped
 * PROMPT_AB_DEFAULT_SPEC through the cohort/counterfactual evaluators,
 * and merges the measured gate verdicts into the prompt-variant
 * promotions registry (~/.ashlr/eval/prompts/promotions.json) that
 * dispatchPromptVariant routes live dispatches on — the scheduled path
 * docs/daemon-tick-phases.md and the prompt-variant backlog's
 * verify-first item name as the only cadence refresh. Its result —
 * {state, considered, emitted, skipped, datasetJobs, measuredClasses,
 * unmeasuredClasses, promoted, held, preservedPromoted, preservedHeld,
 * write} — was returned to the tick wrapper and reduced to the
 * ok/skipped/degraded verdict the tick ledger keeps: a pass whose
 * trajectory fold declined every stamped record as corrupt, whose eval
 * measured nothing while unmeasured cohorts preserved every prior row,
 * or whose registry write kept deduping looked identical to a healthy
 * pass over an unchanged evidence window — and a pass that reported
 * 'error' carried no failure text at all (the sync's catch discarded
 * it) while a pass that threw before reporting left only the tick
 * ledger's error bit.
 *
 * PromptEvalSyncResult now carries the bounded error text and this
 * journal records every completed pass: appendPromptEvalPass writes one
 * bounded {v:1, at, state, signals[], detail} row per pass to
 * <runsDir>/metrics/improve-prompt-eval-sync.jsonl — healthy passes
 * included, so the journal doubles as the pass's heartbeat — and
 * appendPromptEvalPassError journals a pass that threw before
 * reporting. prompt-eval-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'      — the pass reported state:'error' (the
 *                        trajectory read, the dataset fold/replay, the
 *                        registry load/merge or the promotions write
 *                        threw inside the sync — the bounded
 *                        result.error text rides detail) or threw
 *                        before reporting (appendPromptEvalPassError):
 *                        tallies stay inside detail only — unknown,
 *                        never zeroed.
 *  - 'invalid-stamps'  — the fold's skipped.invalidStamp tally is
 *                        positive on a non-error pass: stamped
 *                        trajectory records whose arm/classId/mode
 *                        failed the RoutePromptVariant contract the
 *                        dataset fold validates (the same bounded
 *                        'invalid-rows' count-signal precedent the
 *                        sibling producer journals apply). Each one is
 *                        live per-arm evidence the eval must decline —
 *                        a writer/validator drift or foreign record —
 *                        so the measured cohort silently shrinks while
 *                        the pass still reports ok/empty.
 *
 * Designed absences emit NO signal: state:'empty' (the fold emitted
 * zero dataset lines — on a fleet whose promotions registry is absent
 * or held-only, dispatchPromptVariant correctly stamps nothing and the
 * eval correctly has nothing to measure; the phase settles it
 * 'skipped'), state:'skipped' (an aborted pass — the daemon caller does
 * not journal aborted passes at all), write:'duplicate' (decision-
 * content dedup is the mechanism working — an unchanged evidence
 * window rewrites nothing by design), write:'empty-registry' (the
 * verdict-free-registry suppression — a first run that measured
 * nothing must not activate live A/B bucketing), unmeasured verdicts
 * (trajectory folds carry no counterfactual arms, so thin live cohorts
 * produce only 'thin-coverage'/'insufficient-data' verdicts that
 * preserve prior rows — the documented steady state, not a failure),
 * the other fold skip tallies (ineligible/noStamp/unknownClass/
 * armNotInSpec/duplicate are evidence-shaped declines, not failures),
 * and a pass over a fleet with self-improvement off — the job simply
 * does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the fold skip reasons formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded error text only — its
 * zeroed tallies are untrusted and never printed as measured. The
 * append is synchronous, bounded and throws on fs failure; the daemon
 * caller treats it as best-effort so a journal problem never stalls
 * the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { PromptEvalSyncResult } from '../eval/prompt-eval-sync.js';
import type { PromptArmDatasetSkips } from '../eval/prompt-arm-dataset.js';

/** Journal path relative to the runs dir: metrics/improve-prompt-eval-sync.jsonl. */
export const PROMPT_EVAL_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-prompt-eval-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the pass-level keys. */
export const PROMPT_EVAL_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const PROMPT_EVAL_PASS_MAX_DETAIL_CHARS = 400;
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
 * failure leads; the fold's corrupt-stamp tally follows — it is only
 * meaningful once the fold reported, so an error pass never double-
 * counts it.
 */
function classifyPass(result: PromptEvalSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= PROMPT_EVAL_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
  } else {
    const invalidStamps = result.skipped?.invalidStamp;
    if (typeof invalidStamps === 'number' && Number.isFinite(invalidStamps) && invalidStamps > 0) {
      signal('invalid-stamps');
    }
  }
  return signals;
}

/** The fold's per-reason skip tallies as one compact `reason:N` value; '' when the fold never ran. */
function skipsDetail(skipped: PromptArmDatasetSkips | null | undefined): string {
  if (skipped === null || skipped === undefined || typeof skipped !== 'object') return '';
  const reasons: Array<readonly [string, unknown]> = [
    ['ineligible', skipped.ineligible],
    ['noStamp', skipped.noStamp],
    ['invalidStamp', skipped.invalidStamp],
    ['unknownClass', skipped.unknownClass],
    ['armNotInSpec', skipped.armNotInSpec],
    ['dup', skipped.duplicate],
  ];
  const nonzero = reasons.filter(([, value]) => typeof value === 'number' && Number.isFinite(value) && (value as number) > 0);
  if (nonzero.length === 0) return '0';
  return nonzero.map(([key, value]) => `${key}:${value}`).join(',');
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: PromptEvalSyncResult): string {
  const skips = skipsDetail(result.skipped);
  const preserved =
    typeof result.preservedPromoted === 'number' || typeof result.preservedHeld === 'number'
      ? `${result.preservedPromoted ?? 'unreported'}:${result.preservedHeld ?? 'unreported'}`
      : undefined;
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['write', result.write],
    ['considered', result.considered],
    ['emitted', result.emitted],
    ['datasetJobs', result.datasetJobs],
    ['measured', result.measuredClasses],
    ['unmeasured', result.unmeasuredClasses],
    ['promoted', result.promoted],
    ['held', result.held],
    ['preserved', preserved],
    ['skips', skips === '' ? undefined : skips],
  ];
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
 * Append one row for a completed prompt-arm eval pass
 * (syncPromptArmEval). A pass whose trajectory fold ran and whose eval
 * wrote, deduped or correctly suppressed the registry journals a clean
 * heartbeat row — the row records what the pass saw and a designed
 * absence (an empty fold over an unstamped fleet, a dedup hit, the
 * verdict-free-registry suppression) is not adverse evidence.
 */
export function appendPromptEvalPass(
  result: PromptEvalSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the zeroed
  // tallies.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'prompt-eval sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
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
