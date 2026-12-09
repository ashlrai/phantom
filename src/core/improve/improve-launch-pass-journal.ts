/**
 * improve-launch-pass-journal.ts — per-pass journal of the cloud
 * scheduler's self-improvement launch pick.
 *
 * The improve job's last step calls runSelfImprove
 * (src/core/cloud/service.ts) once per hourly tick — the scheduled
 * producer that turns backlog items into cloud sessions. Its result
 * is a {launched, skipped} pair where every skipped entry carries a
 * plain-language reason and, since this change, the launch verdict's
 * typed failure code plus a satisfied flag. Until this journal the
 * scheduler returned the response to the tick wrapper and dropped it:
 * the only trace of a pick was the tick's once-per-distinct-error
 * stderr line on a THROW, so a pick that kept refusing every item —
 * a broken seat, dead credentials, a checkout that never prepares, or
 * an uncoded validation refusal — looked identical to a healthy idle
 * one, and a permanently-refused or starved launch lane left no
 * durable record anywhere.
 *
 * appendImproveLaunchPass closes it the way the sibling pass journals
 * do: EVERY completed pick appends one bounded {v:1, at, state,
 * signals[], detail, launched, skipped} row to
 * <runsDir>/metrics/improve-launch-passes.jsonl — the runs-dir journal
 * layout every sibling feed reads (default $ASHLR_RUNS_DIR else
 * ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy picks write
 * rows too (signals: []): the journal doubles as the pick's heartbeat —
 * the job runs once per hourly scheduler tick, so the newest row is
 * never more than a few hours old while the job lives, and
 * improve-launch-backlog.ts folds both the recurring adverse signals
 * and a stalled pick into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the pick's own
 * result fields — the only place that reads them):
 *  - 'skip:<code>'   — one signal per distinct adverse launch verdict
 *                      code across the pick's skipped entries:
 *                      seat-unavailable, auth, not-enabled,
 *                      rate-limited, no-remote, checkout-failed,
 *                      timeout, unparsed, unknown. Each names a
 *                      launch that reached the launcher (or its
 *                      checkout prep) and failed — recurring
 *                      occurrences mean the seat, credentials, repo
 *                      remote or launcher itself is broken, not that
 *                      the backlog ran dry.
 *  - 'skip:refused'  — an uncoded refusal: a skipped entry whose
 *                      failure field is absent, null or outside the
 *                      code vocabulary (validation, playbook or a
 *                      response from an older server). Recurring
 *                      uncoded refusals mean the pick is being
 *                      rejected before the launcher — worth a look,
 *                      never silently healthy.
 *  - 'pass-error'    — the pick threw before reporting (a contract
 *                      violation or module failure); the launched /
 *                      skipped tallies stay null — unknown, never
 *                      zeroed.
 *
 * Designed absences emit NO signal: 'budget' failures — every
 * cloudBudgetView gate refusal (self-improvement off, per-day caps,
 * concurrency, credits, review backpressure, reserve) is an
 * operator-configured cap doing its job — and 'satisfied' skips,
 * whose doneWhen acceptance check already held on the default branch
 * so no launch was ever owed. Their tallies still journal in the
 * detail line: the row records what the pick saw, and a designed
 * refusal is not adverse evidence.
 *
 * Honesty rules: the row records only what the pick reported —
 * signals derive from the skipped entries' typed fields, never from
 * parsing reason text; detail is the pick's own tallies formatted
 * compactly (scrubbed, bounded) plus at most one adverse example
 * reason; and nothing is inferred. The append is synchronous,
 * bounded and throws on fs failure; the scheduler caller treats it
 * as best-effort so a journal problem never stalls the pick.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { CloudImproveResponse, CloudLaunchFailureCode } from '../cloud/types.js';
import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-launch-passes.jsonl. */
export const IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-launch-passes.jsonl');
/** Signal keys kept per row; the classifier's vocabulary is far smaller. */
export const IMPROVE_LAUNCH_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 80;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const IMPROVE_LAUNCH_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line; the widest pass records a handful of skip buckets. */
const MAX_DETAIL_PARTS = 14;
/** One adverse example reason quoted per row, after scrubbing. */
const MAX_EXAMPLE_CHARS = 140;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function improveLaunchRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: improveLaunchRunsDir()). */
export function improveLaunchPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? improveLaunchRunsDir(), IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE);
}

/**
 * The launch verdict codes a skip can carry, mirroring the
 * CloudLaunchFailureCode union in src/core/cloud/types.ts — the
 * classifier's boundary: a code inside this set journals as
 * 'skip:<code>', anything else (absent, null, foreign) as
 * 'skip:refused'.
 */
const LAUNCH_FAILURE_CODES: ReadonlySet<string> = new Set<CloudLaunchFailureCode>([
  'seat-unavailable', 'auth', 'not-enabled', 'rate-limited', 'no-remote',
  'checkout-failed', 'budget', 'timeout', 'unparsed', 'unknown',
]);

/** The one verdict code that is designed backpressure, not adverse evidence. */
const DESIGNED_FAILURE = 'budget';

interface ClassifiedSkips {
  /** Adverse signal keys, deduplicated, bounded. */
  signals: string[];
  /** Per-bucket skip tallies for the detail line ('satisfied', 'budget', a code, or 'refused'). */
  buckets: Map<string, number>;
  /** The first adverse skip's reason, for prompt context — scrubbed later. */
  adverseExample: string | null;
}

/**
 * Classify one pick's skipped entries into bounded adverse signals and
 * detail tallies. A satisfied skip is a designed absence; a 'budget'
 * failure is an operator cap refusing as designed; every other coded
 * verdict signals 'skip:<code>' and an uncoded one 'skip:refused'.
 * Reason text is never parsed — only the typed fields decide.
 */
function classifySkips(skipped: CloudImproveResponse['skipped']): ClassifiedSkips {
  const signals: string[] = [];
  const seen = new Set<string>();
  const buckets = new Map<string, number>();
  let adverseExample: string | null = null;
  const bump = (key: string): void => { buckets.set(key, (buckets.get(key) ?? 0) + 1); };
  const signal = (key: string): void => {
    if (signals.length >= IMPROVE_LAUNCH_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  for (const skip of Array.isArray(skipped) ? skipped : []) {
    if (skip === null || typeof skip !== 'object') continue;
    if (skip.satisfied === true) { bump('satisfied'); continue; }
    const failure = skip.failure;
    if (failure === DESIGNED_FAILURE) { bump('budget'); continue; }
    if (typeof failure === 'string' && LAUNCH_FAILURE_CODES.has(failure)) {
      bump(failure);
      signal(`skip:${failure}`);
    } else {
      bump('refused');
      signal('skip:refused');
    }
    if (adverseExample === null && typeof skip.reason === 'string' && skip.reason !== '') {
      adverseExample = skip.reason;
    }
  }
  return { signals, buckets, adverseExample };
}

/** Compact recorded-tally suffix for the detail line. */
function tallyDetail(launched: number | null, skipped: number | null, buckets: Map<string, number>): string {
  const parts: string[] = [];
  if (launched !== null) parts.push(`launched=${launched}`);
  if (skipped !== null) parts.push(`skipped=${skipped}`);
  for (const [key, count] of [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    parts.push(`${key}=${count}`);
  }
  return parts.slice(0, MAX_DETAIL_PARTS).join(' ');
}

/** One journaled pick row — the contract improve-launch-backlog.ts validates. */
export interface ImproveLaunchPassJournalRow {
  v: 1;
  at: string;
  /** Pick outcome; 'error' marks a pick that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-refusal pick. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pick carried no detail. */
  detail: string;
  /** Backlog items launched this pick; null on error rows (unknown, never zeroed). */
  launched: number | null;
  /** Backlog items skipped this pick, whatever the reason; null on error rows. */
  skipped: number | null;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendImproveLaunchRow(
  row: ImproveLaunchPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? improveLaunchPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed launch pick (runSelfImprove's
 * {launched, skipped} result). Budget refusals and satisfied skips are
 * designed absences — they tally in the detail line but emit no
 * signal, so an idle-but-capped pick still journals a clean heartbeat
 * row.
 */
export function appendImproveLaunchPass(
  result: CloudImproveResponse,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const launched = Array.isArray(result.launched) ? result.launched.length : null;
  const skippedList = Array.isArray(result.skipped) ? result.skipped : [];
  const skipped = Array.isArray(result.skipped) ? result.skipped.length : null;
  const { signals, buckets, adverseExample } = classifySkips(skippedList);
  const example = adverseExample === null ? ''
    : ` e.g. '${scrubSecrets(adverseExample).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS)}'`;
  appendImproveLaunchRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(`${tallyDetail(launched, skipped, buckets)}${example}`).slice(0, IMPROVE_LAUNCH_PASS_MAX_DETAIL_CHARS),
    launched,
    skipped,
  }, opts);
}

/**
 * Append one row for a pick that threw before reporting — the
 * scheduler's catch path. `detail` is the caller's scrubbed error
 * text; the tallies stay null: the pick never measured anything, and
 * unknown is never zeroed.
 */
export function appendImproveLaunchPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendImproveLaunchRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, IMPROVE_LAUNCH_PASS_MAX_DETAIL_CHARS),
    launched: null,
    skipped: null,
  }, opts);
}
