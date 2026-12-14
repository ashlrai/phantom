/**
 * experiment-pass-journal.ts — per-pass journal of the daemon's two
 * experiment-machinery off-tick jobs.
 *
 * Two off-tick jobs on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched together in
 * src/core/daemon/loop.ts) are the dispatch-side consumers of the
 * runtime-policy experiment track:
 *
 *  - `experiment-stamp`        (src/core/improve/experiment-stamp.ts)
 *                     verifies the digest-chained experiment journal,
 *                     folds live exposure (canary/expanded — the only
 *                     states that may carry candidatePermille) and
 *                     stamps `ab=<id> arm=<candidate|control>` labels
 *                     onto READY/CLAIMED router-queue.md lines — the
 *                     labels dispatchd copies onto jobs.jsonl rows that
 *                     experiment-arms.ts folds into completedPerArm.
 *  - `experiment-policy-apply` (src/core/improve/experiment-policy-apply.ts)
 *                     resolves each stamped job's arm policyDigest
 *                     through the improve.policy-document.v1 store and
 *                     appends the arm's prompt fragment to the job's
 *                     queue/prompts/<job>.md before dispatch commits
 *                     it — the first consumer that makes the two arms
 *                     of a 'prompt'-kind experiment actually run
 *                     different policy.
 *
 * Each pass's whole verdict — the per-source read states (the verified
 * experiment journal, the policy-document store, router-queue.md and
 * the jobs-ledger tail), the live-experiment counts, the plan tallies
 * and the prompt-file apply tallies — was returned to the tick wrapper
 * and dropped except for the ok/degraded/skipped verdict the tick
 * ledger records. The degraded verdicts do throw (the phase settles
 * degraded naming the states), but the DESIGNED paths record ok or
 * skipped while carrying real degradation the phase verdict cannot
 * name: a missing jobs ledger leaves the executed-set empty so stamps
 * can land on already-dispatched work, and a missing policy-document
 * store leaves every live 'prompt' experiment's arm resolution
 * 'unknown' so no overlay ever applies — both look identical to a
 * healthy pass over a quiet window. The pass also reports per-source
 * states the throw collapses into one error string.
 *
 * appendExperimentStampPass / appendExperimentPolicyApplyPass close it
 * the way the sibling pass journals do: EVERY completed pass appends
 * one bounded {v:1, at, state, signals[], detail} row to
 * <runsDir>/metrics/improve-<job>.jsonl — one journal per pass so each
 * keeps its own heartbeat — and appendExperimentPassError journals a
 * pass that threw before reporting. The cadence feed
 * (pass-journal-cadence-backlog.ts) watches both journals for
 * staleness; the underlying evidence-health questions (a corrupt
 * experiment journal, an unreadable store, unstamped live exposure)
 * stay with experiment-backlog.ts, which reads the same sources
 * directly.
 *
 * Signal vocabulary (classified here, once, against each pass's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported `error` (experiment-stamp:
 *                          the queue moved under every apply attempt;
 *                          experiment-policy-apply: the runs dir failed
 *                          to resolve) or threw before reporting
 *                          (appendExperimentPassError). A reported
 *                          error's tallies are untrusted and never
 *                          printed as measured.
 *  - 'src-journal-<s>'   — the chain-verified experiment journal's
 *                          read state is 'corrupt', 'unreadable',
 *                          'not-file' or 'too-large'. 'missing' stays
 *                          detail-only: no experiment ever registered
 *                          is the clean first-run state, and it
 *                          early-returns the pass before the other
 *                          sources are read.
 *  - 'src-store-<s>'     — experiment-policy-apply only: the
 *                          policy-document store's read state is
 *                          'unreadable', 'not-file' or 'too-large' —
 *                          every arm resolution goes 'unknown' and no
 *                          overlay applies. 'missing' signals ONLY
 *                          while livePromptExperiments > 0: with no
 *                          live prompt experiment the store is never
 *                          consulted (designed absence), but with one
 *                          the store MUST hold its published arm
 *                          documents — a missing file means every
 *                          digest resolves 'unknown' and the
 *                          experiment measures identical-policy noise
 *                          while looking live.
 *  - 'src-queue-<s>'     — router-queue.md's read state is
 *                          'unreadable', 'not-file', 'too-large' or
 *                          'error'. 'missing' stays detail-only: an
 *                          absent queue is the designed skip the
 *                          daemon wrapper already records, and
 *                          'not-read' means the pass stopped before
 *                          reaching it (no live exposure, or an
 *                          earlier source failed).
 *  - 'src-jobs-<s>'      — the jobs-ledger tail's read state is
 *                          'unreadable', 'not-file', 'too-large' or
 *                          'error'. 'missing' signals: the pass only
 *                          reads the ledger while live experiments
 *                          exist, and on an armed fleet a missing
 *                          jobs.jsonl is dark evidence, not a
 *                          designed gap — the executed-set comes back
 *                          empty so stamps and skip-decisions proceed
 *                          without proof the work is undispatched.
 *                          'not-read' means the pass stopped before
 *                          reaching it.
 *  - 'write-failed'      — experiment-policy-apply only: at least one
 *                          planned arm overlay's tmp+rename write
 *                          under queue/prompts/ threw (the pass's
 *                          files.writeFailed tally — disk pressure,
 *                          directory permissions, a filesystem
 *                          refusing rename). The overlay never lands,
 *                          so both arms of a live 'prompt' experiment
 *                          keep running identical policy while every
 *                          source reads clean and the pass reports
 *                          ok — the one apply outcome no read state
 *                          can name. The per-file read conditions
 *                          (promptMissing, promptUnsafe,
 *                          promptTooLarge, alreadyApplied) stay
 *                          detail-only tallies: they name bounded
 *                          per-job file states — an absent pre-pick
 *                          prompt is the designed state — not the
 *                          pass's write path failing.
 *
 * Designed absences emit NO signal: 'missing' on the experiment
 * journal, the queue file, and (for policy-apply with no live prompt
 * experiment) the store; 'not-read' on any source; a truncated
 * 'read' jobs tail (the bounded window clipping older bytes is
 * normal on a busy fleet — jobsTrunc marks it in detail); zero live
 * experiments (a fleet with nothing in exposure is a designed quiet
 * state); and a pass over a fleet with self-improvement off — the
 * job simply does not launch, which is expected silence, not
 * evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the per-source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A reported `error`
 * journals 'pass-error' with the bounded error text only — its
 * tallies and default-valued fields are untrusted and never printed
 * as measured. The append is synchronous, bounded and throws on fs
 * failure; the daemon caller treats it as best-effort so a journal
 * problem never stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { ExperimentStampResult } from './experiment-stamp.js';
import type { ExperimentPolicyApplyResult } from './experiment-policy-apply.js';

/** The two pass job names — also the improve-<name>.jsonl journal suffix. */
export type ExperimentPassName = 'experiment-stamp' | 'experiment-policy-apply';

export const EXPERIMENT_PASS_NAMES: readonly ExperimentPassName[] = [
  'experiment-stamp',
  'experiment-policy-apply',
];

/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const EXPERIMENT_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. Exported so pass-journal readers validate against the writer's own bound. */
export const EXPERIMENT_PASS_MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const EXPERIMENT_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Source read states that always signal: a present-but-broken, over-bound or failed read is never a designed absence. */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['corrupt', 'unreadable', 'not-file', 'not-dir', 'too-large', 'error']);

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function experimentPassRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Journal path relative to the runs dir for one pass: metrics/improve-<job>.jsonl. */
export function experimentPassJournalRelative(name: ExperimentPassName): string {
  return join('metrics', `improve-${name}.jsonl`);
}

/** Absolute journal path for one pass (default runs dir: experimentPassRunsDir()). */
export function experimentPassJournalPath(name: ExperimentPassName, runsDir?: string): string {
  return join(runsDir ?? experimentPassRunsDir(), experimentPassJournalRelative(name));
}

// ---------------------------------------------------------------------------
// Normalized pass view — each typed append extracts this from its pass's
// result, then the shared classifier turns it into signals + detail.
// ---------------------------------------------------------------------------

interface SourceCell {
  /** Evidence name used in the src-<name>-<state> signal. */
  name: string;
  /** Reported read state; undefined/'read'/'not-read' are never adverse. */
  state: string | undefined;
  /**
   * Whether 'missing' signals for this source. True only for the
   * jobs-ledger tail — the fleet's primary outcome evidence, which the
   * pass reads precisely because live experiments exist — and, for
   * experiment-policy-apply, the policy-document store while live
   * 'prompt' experiments need it.
   */
  missingAdverse: boolean;
}

interface ExperimentPassView {
  /** Bounded failure text the pass carried on a reported error; absent otherwise. */
  error?: string;
  sources: readonly SourceCell[];
  /**
   * experiment-policy-apply only: prompt-overlay tmp+rename writes
   * that threw this pass (the result's files.writeFailed tally).
   * >0 signals 'write-failed' — the one apply outcome no source read
   * state can name. Absent/0 on every other pass and outcome.
   */
  writeFailed?: number;
  /** Detail tally pairs [label, value] in display order. */
  tallies: ReadonlyArray<readonly [string, number | string | boolean | undefined]>;
}

/**
 * Classify one normalized pass into bounded adverse signals. The
 * pass-level failure leads, then source cells in declaration order so
 * the same pass always yields the same row.
 */
function classifyPass(view: ExperimentPassView): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= EXPERIMENT_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, EXPERIMENT_PASS_MAX_SIGNAL_CHARS));
  };
  if (view.error !== undefined) signal('pass-error');
  if ((view.writeFailed ?? 0) > 0) signal('write-failed');
  for (const cell of view.sources) {
    const state = cell.state;
    if (state === undefined || state === 'read' || state === 'not-read') continue;
    if (ADVERSE_SOURCE_STATES.has(state) || (cell.missingAdverse && state === 'missing')) {
      signal(`src-${cell.name}-${state}`);
    }
  }
  return signals;
}

/** Compact source-state suffix: `src=journal:read queue:read jobs:read` — 'unreported' when a cell carried no state. */
function sourceDetail(view: ExperimentPassView): string {
  if (view.sources.length === 0) return '';
  const parts = view.sources.map((cell) => `${cell.name}:${cell.state ?? 'unreported'}`);
  return `src=${parts.join(' ')}`;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(view: ExperimentPassView): string {
  const parts = view.tallies
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`);
  return parts.join(' ');
}

/** One journaled pass row — the contract the cadence feed and any future fold validate. */
export interface ExperimentPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(view: ExperimentPassView, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (view.error !== undefined) return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendExperimentRow(
  name: ExperimentPassName,
  row: ExperimentPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? experimentPassJournalPath(name, opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function appendPass(name: ExperimentPassName, view: ExperimentPassView, opts: { now?: Date; runsDir?: string; journalPath?: string }): void {
  const signals = classifyPass(view);
  // A reported error's tallies are untrusted — the bounded error text
  // the pass carried is the detail, never the default-valued counts.
  const detail = view.error !== undefined
    ? [`error=${view.error.slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(view), sourceDetail(view)];
  appendExperimentRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(view, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, EXPERIMENT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

// ---------------------------------------------------------------------------
// Per-pass views — field names are each pass's own result contract.
// ---------------------------------------------------------------------------

/**
 * experiment-stamp: verified experiment journal → live-exposure fold →
 * per-attempt queue/jobs reads → arm labels stamped onto READY/CLAIMED
 * router-queue.md lines. `journalState` is the chain-verified journal's
 * read state ('missing' = no experiment ever registered — the pass
 * early-returns before the other sources); `queueState`/`jobsState`
 * are 'not-read' when the pass stopped before reaching them.
 */
export function appendExperimentStampPass(result: ExperimentStampResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  const counts = result.plan?.counts;
  appendPass('experiment-stamp', {
    error: result.error,
    sources: [
      { name: 'journal', state: result.journalState, missingAdverse: false },
      { name: 'queue', state: result.queueState, missingAdverse: false },
      { name: 'jobs', state: result.jobsState, missingAdverse: true },
    ],
    tallies: [
      ['live', result.liveExperiments],
      ['attempts', result.attempts],
      ['applied', result.applied],
      ['candidates', counts?.candidates],
      ['stamped', counts?.stamped],
      ['already', counts?.alreadyLabeled],
      ['executed', counts?.executed],
      ['noArm', counts?.noArm],
      ['running', counts?.running],
      ['editsTrunc', result.plan?.editsTruncated],
      ['jobsTrunc', result.jobsTruncated],
    ],
  }, opts);
}

/**
 * experiment-policy-apply: verified experiment journal → live 'prompt'
 * exposure fold → policy-document store read → queue/jobs reads → arm
 * prompt fragments appended to queue/prompts/<job>.md. `storeState` is
 * the store's file-level read state; 'missing' is adverse only while
 * livePromptExperiments > 0 (the store must hold the live experiments'
 * published arm documents — see the module header).
 */
export function appendExperimentPolicyApplyPass(result: ExperimentPolicyApplyResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  const counts = result.plan?.counts;
  const files = result.files;
  appendPass('experiment-policy-apply', {
    error: result.error,
    writeFailed: files?.writeFailed,
    sources: [
      { name: 'journal', state: result.journalState, missingAdverse: false },
      { name: 'store', state: result.storeState, missingAdverse: result.livePromptExperiments > 0 },
      { name: 'queue', state: result.queueState, missingAdverse: false },
      { name: 'jobs', state: result.jobsState, missingAdverse: true },
    ],
    tallies: [
      ['live', result.liveExperiments],
      ['livePrompt', result.livePromptExperiments],
      ['applied', result.applied],
      ['labeled', counts?.labeled],
      ['planned', counts?.planned],
      ['polUnk', counts?.policyUnknown],
      ['polMis', counts?.policyMismatch],
      ['polInv', counts?.policyInvalid],
      ['polDef', counts?.policyDefault],
      ['executed', counts?.executed],
      ['badArm', counts?.badArm],
      ['foreign', counts?.foreignExperiment],
      ['overlaysTrunc', result.plan?.overlaysTruncated],
      ['jobsTrunc', result.jobsTruncated],
      ['fApplied', files?.applied],
      ['fWriteFailed', files?.writeFailed],
    ],
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendExperimentPassError(
  name: ExperimentPassName,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendExperimentRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, EXPERIMENT_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
