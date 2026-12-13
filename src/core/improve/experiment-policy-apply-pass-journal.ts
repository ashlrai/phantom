/**
 * experiment-policy-apply-pass-journal.ts — per-pass journal of the
 * daemon's experiment arm-policy application pass.
 *
 * The daemon's `experiment-policy-apply` off-tick job
 * (src/core/daemon/loop.ts) runs syncExperimentPolicyApply
 * (src/core/improve/experiment-policy-apply.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which is the first consumer that turns a
 * stamped arm into behavior: for every live-exposure 'prompt'-kind
 * experiment it resolves each READY/CLAIMED router-queue.md line's
 * stamped ab=/arm= labels through the improve.policy-document.v1 store
 * and appends the arm's prompt fragment to the job's dispatch prompt
 * file before launch, so completedPerArm measures a real policy delta
 * instead of identical-policy task-mix noise.
 *
 * Its result — {journalState, storeState, storeCorrupt, queueState,
 * jobsState, jobsTruncated, livePromptExperiments, liveExperiments,
 * plan, files, applied, error} — was returned to the tick wrapper and
 * dropped except for the ok/error bit the tick ledger records: a pass
 * whose policy-document store read 'unreadable' (every digest then
 * resolves 'unknown' and the pass plans ZERO overlays while still
 * reporting a completed plan — indistinguishable from a fleet with no
 * eligible jobs), whose queue or jobs ledger read
 * 'unreadable'/'not-file'/'too-large'/'error', whose store carried
 * corrupt lines (a torn document resolves its digest 'default' — the
 * arm silently runs the incumbent prompt), or whose prompt writes
 * failed all looked identical to a healthy pass over a fleet with no
 * live prompt exposure — the common early-return case — and a pass
 * that threw before reporting left only the tick ledger's error bit.
 *
 * appendExperimentPolicyApplyPass closes it the way the sibling pass
 * journals do: EVERY completed pass appends one bounded {v:1, at,
 * state, signals[], detail} row to
 * <runsDir>/metrics/improve-experiment-policy-apply.jsonl — the
 * runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs). Healthy passes write rows too
 * (signals: []): the journal doubles as the pass's heartbeat, and the
 * cadence feed's PASS_JOURNAL_CADENCE_WATCHED entry watches it for
 * staleness.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'             — the pass reported error (a runs-dir
 *                               resolution failure — 'runs-dir-invalid')
 *                               or threw before reporting
 *                               (appendExperimentPolicyApplyPassError).
 *  - 'src-journal-<state>'    — the experiment journal's reported read
 *                               state is adverse: 'corrupt' (the
 *                               digest chain failed verification —
 *                               unverifiable exposure applies nothing)
 *                               | 'unreadable' | 'not-file' |
 *                               'too-large'. 'missing' is a designed
 *                               absence — no experiment has ever been
 *                               journaled on this install — and never
 *                               signals.
 *  - 'src-store-<state>'      — the policy-document store's read state
 *                               is adverse: 'unreadable' | 'not-file' |
 *                               'too-large'. Every non-'read' state
 *                               resolves every arm digest 'unknown',
 *                               so the pass plans zero overlays and
 *                               reports a completed plan — the
 *                               signature of live exposure running
 *                               identical-policy arms while the phase
 *                               records ok. 'missing' stays
 *                               detail-only: no policy documents
 *                               proposed yet is the clean first-run
 *                               store.
 *  - 'src-store-corrupt'      — the store read 'read' but skipped
 *                               storeCorrupt damaged lines: each torn
 *                               document resolves its digest
 *                               'default', so that arm silently runs
 *                               the incumbent prompt — measured
 *                               completedPerArm noise the pass exists
 *                               to remove.
 *  - 'src-queue-<state>'      — the router-queue.md read state is
 *                               adverse: 'unreadable' | 'not-file' |
 *                               'too-large' | 'error'. 'missing' (no
 *                               queue file yet) and 'not-read' (the
 *                               pass ended before touching it — no
 *                               live prompt exposure or an abort) are
 *                               designed absences and never signal.
 *  - 'src-jobs-<state>'       — the jobs-ledger tail read state is
 *                               adverse: 'unreadable' | 'not-file' |
 *                               'error'. 'missing' is the sync's own
 *                               tolerated absence (an empty executed
 *                               set only widens what may overlay; the
 *                               pass still completes) and 'not-read'
 *                               the early-return sentinel — neither
 *                               signals.
 *  - 'overlays-truncated'     — the plan hit EXPERIMENT_POLICY_APPLY_MAX
 *                               with eligible overlays remaining: the
 *                               queue's appliable backlog grows faster
 *                               than one pass drains.
 *  - 'files-write-failed'     — at least one tmp+rename prompt write
 *                               failed this pass.
 *  - 'files-prompt-unsafe'    — at least one planned job's prompt path
 *                               was not a readable regular file
 *                               (symlink, unreadable, absent handled
 *                               separately as 'missing').
 *  - 'files-prompt-too-large' — at least one planned job's prompt file
 *                               exceeded EXPERIMENT_POLICY_PROMPT_FILE_BYTES.
 *
 * Designed absences emit NO signal: a pass over a fleet with no live
 * prompt exposure early-returns applied:false with queue/jobs
 * 'not-read' — the common healthy quiet case, journaled as a clean
 * heartbeat; 'default'/'unknown'/'mismatch'/'invalid' digest
 * resolutions and executed/alreadyApplied/promptMissing tallies are
 * the mechanism working, not failures; and a fleet with
 * self-improvement off simply does not launch the job — expected
 * silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported — signals
 * derive from the result's own fields, detail is the pass's own tallies
 * plus the four source read states formatted compactly (scrubbed,
 * bounded), and nothing is inferred. A result carrying error journals
 * 'pass-error' with the bounded error text leading the detail. The
 * append is synchronous, bounded and throws on fs failure; the daemon
 * caller treats it as best-effort so a journal problem never stalls
 * the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentPolicyApplyResult } from './experiment-policy-apply.js';

/** Journal path relative to the runs dir: metrics/improve-experiment-policy-apply.jsonl. */
export const EXPERIMENT_POLICY_APPLY_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-experiment-policy-apply.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the four sources plus the pass- and file-level keys. */
export const EXPERIMENT_POLICY_APPLY_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_POLICY_APPLY_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 20;
/**
 * Read states that always signal when reported, per source — the same
 * degraded verdict the daemon's tick wrapper derives. 'missing' and
 * 'not-read' are designed absences for every source and never appear
 * here; the experiment journal's own 'corrupt' is adverse (unverifiable
 * exposure) while a missing journal is a designed empty install.
 */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'too-large']);
const ADVERSE_STORE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);
const ADVERSE_FILE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large', 'error']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function experimentPolicyApplyRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: experimentPolicyApplyRunsDir()). */
export function experimentPolicyApplyPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? experimentPolicyApplyRunsDir(), EXPERIMENT_POLICY_APPLY_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the four source cells in journal/store/queue/jobs
 * order, then the plan-cap and per-file write tallies — fixed order so
 * the same pass always yields the same row.
 */
function classifyPass(result: ExperimentPolicyApplyResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_POLICY_APPLY_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.error !== undefined) signal('pass-error');
  if (ADVERSE_JOURNAL_STATES.has(result.journalState)) signal(`src-journal-${result.journalState}`);
  if (ADVERSE_STORE_STATES.has(result.storeState)) signal(`src-store-${result.storeState}`);
  if (result.storeCorrupt > 0) signal('src-store-corrupt');
  if (ADVERSE_FILE_STATES.has(result.queueState)) signal(`src-queue-${result.queueState}`);
  if (ADVERSE_FILE_STATES.has(result.jobsState)) signal(`src-jobs-${result.jobsState}`);
  if (result.plan?.overlaysTruncated === true) signal('overlays-truncated');
  if (result.files !== null) {
    if (result.files.writeFailed > 0) signal('files-write-failed');
    if (result.files.promptUnsafe > 0) signal('files-prompt-unsafe');
    if (result.files.promptTooLarge > 0) signal('files-prompt-too-large');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: ExperimentPolicyApplyResult): string {
  const counts = result.plan?.counts;
  const parts: Array<readonly [string, number | string | boolean | undefined]> = [
    ['state', result.error !== undefined ? 'error' : 'ok'],
    ['live', result.liveExperiments],
    ['livePrompt', result.livePromptExperiments],
    ['applied', result.applied],
    ['labeled', counts?.labeled],
    ['planned', counts?.planned],
    ['exec', counts?.executed],
    ['polDef', counts?.policyDefault],
    ['polUnk', counts?.policyUnknown],
    ['polMis', counts?.policyMismatch],
    ['polInv', counts?.policyInvalid],
    ['overTrunc', result.plan?.overlaysTruncated],
    ['jobsTrunc', result.jobsTruncated],
    ['storeCorrupt', result.storeCorrupt > 0 ? result.storeCorrupt : undefined],
    ['fApplied', result.files?.applied],
    ['fAlready', result.files?.alreadyApplied],
    ['fMissing', result.files?.promptMissing],
    ['fUnsafe', result.files?.promptUnsafe],
    ['fLarge', result.files?.promptTooLarge],
    ['fFailed', result.files?.writeFailed],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact four-source read-state suffix: `src=journal:read
 * store:read queue:read jobs:read+T` with a `+T` marker on a truncated
 * jobs tail and `+<n>c` on a store that skipped corrupt lines, or
 * `src=...:not-read` when the pass ended before touching a file.
 * Absent states stay 'not-read'/'unreported' — unknown is never a
 * guessed 'read'.
 */
function sourceDetail(result: ExperimentPolicyApplyResult): string {
  const store = `${result.storeState}${result.storeCorrupt > 0 ? `+${result.storeCorrupt}c` : ''}`;
  return `src=journal:${result.journalState} store:${store} queue:${result.queueState} jobs:${result.jobsState}${result.jobsTruncated === true ? '+T' : ''}`;
}

/** One journaled pass row — the contract the cadence feed's {v:1, at} heartbeat read validates. */
export interface ExperimentPolicyApplyPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: ExperimentPolicyApplyResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.error !== undefined) return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendExperimentPolicyApplyRow(
  row: ExperimentPolicyApplyPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? experimentPolicyApplyPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed experiment-policy-apply pass
 * (syncExperimentPolicyApply). A pass whose four source reads landed
 * and whose overlay writes stayed clean journals a heartbeat row —
 * the row records what the pass saw and a designed absence (no live
 * prompt exposure, a missing experiment journal, queue or store on a
 * fresh install, digests resolving 'default'/'unknown', deduped or
 * not-yet-generated prompt files) is not by itself adverse evidence
 * beyond the src-* signal the armed-fleet rule assigns.
 */
export function appendExperimentPolicyApplyPass(
  result: ExperimentPolicyApplyResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported error means the pass could not run to a plan — the
  // tallies stay as recorded context but the error text leads the
  // detail so the row never reads as a measured quiet window.
  const detail = result.error !== undefined
    ? [`error=${result.error}`, tallyDetail(result), sourceDetail(result)]
    : [tallyDetail(result), sourceDetail(result)];
  appendExperimentPolicyApplyRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, EXPERIMENT_POLICY_APPLY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendExperimentPolicyApplyPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendExperimentPolicyApplyRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, EXPERIMENT_POLICY_APPLY_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
