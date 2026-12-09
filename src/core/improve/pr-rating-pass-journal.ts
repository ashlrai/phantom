/**
 * pr-rating-pass-journal.ts — per-pass journal of the daemon's
 * sampled PR-rating fold.
 *
 * The daemon's `pr-rating-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncPrRating (src/core/metrics/pr-rating-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which resolves the metrics/pr-rating.ts
 * producer lazily and runs rateMergedPrs under daemon-bounded
 * rate/limit: the distinct `pr.merged` keys of metrics/events.jsonl
 * minus PRs already carrying an llm-judge rating, fetched through
 * bounded `gh pr view` reads and graded through localModelRater over
 * the model router, appending the `pr.rated` rows scoring.quality()
 * blends into agent quality — the rating channel docs/metrics.md
 * describes as previously reachable only through the caller-driven
 * `phm metrics rate` verb. Its result — {state, detail, rating} —
 * was returned to the tick wrapper and kept only as
 * skipped/degraded/ok: a producer that would not resolve, a telemetry
 * journal the producer could not read, gh failing every fetch, or a
 * rater/writer dropping every grade all looked identical to a healthy
 * pass over a quiet window — and the producer's own tallies
 * (merged/alreadyRated/sampled/fetched/fetchFailed/rated/dropped)
 * were discarded whole.
 *
 * Worse, the sync's own 'ok' could hide the worst case: rateMergedPrs
 * reports an unreadable telemetry journal as its INNER state
 * 'journal-unreadable' — zeroed tallies the sync still wraps as
 * {state:'ok', rating}, so a dark events.jsonl made every pass a
 * silent no-op that recorded ok on the tick ledger. appendPrRatingPass
 * closes it the way the sibling pass journals do: EVERY completed
 * pass appends one bounded {v:1, at, state, signals[], detail} row to
 * <runsDir>/metrics/improve-pr-rating-sync.jsonl — the runs-dir
 * journal layout every sibling feed reads (default $ASHLR_RUNS_DIR
 * else ~/.ashlr-runs, the discoveryRunsDir resolution). Healthy
 * passes write rows too (signals: []): the journal doubles as the
 * pass's heartbeat, and pr-rating-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'            — the pass reported state:'error' (the
 *                               producer call threw inside the sync)
 *                               or threw before reporting
 *                               (appendPrRatingPassError): detail
 *                               carries the bounded error text only —
 *                               a failed pass measured nothing
 *                               durable, so no tallies print as
 *                               measured.
 *  - 'producer-missing'      — state:'producer-missing': the lazy
 *                               import of metrics/pr-rating.ts
 *                               resolved null. The producer HAS
 *                               shipped in this tree, so on a
 *                               complete install a missing
 *                               resolution is a packaging or path
 *                               defect, not a designed absence — the
 *                               rating channel is dead while the
 *                               phase records 'skipped' forever.
 *  - 'producer-shape'        — state:'ok' but the producer's result
 *                               record is absent, carries no
 *                               readable inner state, or reports an
 *                               inner state outside the
 *                               'ok'/'journal-unreadable'
 *                               vocabulary: the pass "succeeded"
 *                               while reporting nothing the fold
 *                               can trust — contract drift hiding
 *                               inside an ok.
 *  - 'src-journal-unreadable'— the producer's inner state is
 *                               'journal-unreadable': readTelemetry
 *                               could not read metrics/events.jsonl,
 *                               so the pass rated nothing and its
 *                               zeroed tallies are untrusted — the
 *                               same dark-pipeline verdict the
 *                               telemetry-sync pass journal records
 *                               on the write side, seen here on the
 *                               read side.
 *  - 'gh-fetch-failed'       — inner 'ok' with sampled > 0 and
 *                               fetchFailed === sampled: EVERY gh
 *                               fetch the pass attempted failed —
 *                               gh missing, unauthenticated or
 *                               unreachable — so no PR could ever
 *                               be rated. Partial fetch failures
 *                               stay detail-only: a deleted or
 *                               private PR failing once is normal.
 *  - 'ratings-dropped'       — inner 'ok' with fetched > 0,
 *                               rated === 0 and dropped > 0: every
 *                               fetched PR's grade or pr.rated write
 *                               was refused — the rater erroring on
 *                               every prompt or recordEvent
 *                               rejecting every row — while the
 *                               pass still recorded ok. Partial
 *                               drops stay detail-only.
 *
 * Designed absences emit NO signal: a clean pass over a quiet
 * window (merged:0, nothing unjudged, or every candidate already
 * llm-judge-rated — alreadyRated is the dedup mechanism working),
 * partial gh fetch failures, partial rater/writer drops, the
 * deterministic sampled() gate declining candidates at a rate below
 * 1, and a pass over an install with self-improvement off — the job
 * simply does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the producer's inner state formatted compactly
 * (scrubbed, bounded), and nothing is inferred. Count fields are
 * read defensively off the pass-through Record — a missing or
 * non-numeric tally stays absent from detail, never zeroed, and a
 * non-'ok' inner state contributes neither count signals nor count
 * tallies (its figures are the producer's zero-fill or an
 * unverifiable shape — untrusted, never printed as measured). The
 * append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the
 * pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { PrRatingSyncResult } from '../metrics/pr-rating-sync.js';

/** Journal path relative to the runs dir: metrics/improve-pr-rating-sync.jsonl. */
export const PR_RATING_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-pr-rating-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded module constants. */
export const PR_RATING_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const PR_RATING_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** Inner-state bound: the producer's vocabulary is two words; drift text is capped. */
const MAX_INNER_STATE_CHARS = 40;
/** Count fields carried from the producer's pass-through result record. */
const RATING_COUNT_KEYS = [
  'merged', 'alreadyRated', 'sampled', 'fetched', 'fetchFailed', 'rated', 'dropped',
] as const;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function prRatingRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: prRatingRunsDir()). */
export function prRatingPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? prRatingRunsDir(), PR_RATING_PASS_JOURNAL_RELATIVE);
}

/** The producer's inner state when the pass-through record carries a readable one. */
function ratingStateOf(rating: Record<string, unknown> | undefined): string | null {
  const state = rating?.['state'];
  if (typeof state !== 'string' || state === '') return null;
  return state.slice(0, MAX_INNER_STATE_CHARS);
}

/** A non-negative safe-integer tally off the pass-through record; null when absent or drifted. */
function ratingCount(rating: Record<string, unknown> | undefined, key: (typeof RATING_COUNT_KEYS)[number]): number | null {
  const value = rating?.[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the producer-resolution and inner-read verdicts,
 * then the all-or-nothing tallies — each gated on the inner state
 * being 'ok', since a non-'ok' inner result carries the producer's
 * zero-fill, which is untrusted and never signals.
 */
function classifyPass(result: PrRatingSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= PR_RATING_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') signal('pass-error');
  if (result.state === 'producer-missing') signal('producer-missing');
  if (result.state !== 'ok') return signals;
  const rating = result.rating;
  const innerState = ratingStateOf(rating);
  if (rating === undefined || innerState === null || (innerState !== 'ok' && innerState !== 'journal-unreadable')) {
    signal('producer-shape');
  }
  if (innerState === 'journal-unreadable') {
    signal('src-journal-unreadable');
    // The producer zero-fills every tally on this path — untrusted,
    // so the count signals below stay silent.
    return signals;
  }
  if (innerState !== 'ok') return signals;
  const sampled = ratingCount(rating, 'sampled');
  const fetchFailed = ratingCount(rating, 'fetchFailed');
  if (sampled !== null && sampled > 0 && fetchFailed === sampled) signal('gh-fetch-failed');
  const fetched = ratingCount(rating, 'fetched');
  const rated = ratingCount(rating, 'rated');
  const dropped = ratingCount(rating, 'dropped');
  if (fetched !== null && fetched > 0 && rated === 0 && dropped !== null && dropped > 0) {
    signal('ratings-dropped');
  }
  return signals;
}

/**
 * Compact tally suffix shared by every pass row's detail. Count
 * fields print only under an inner 'ok' — a 'journal-unreadable' or
 * drifted inner state carries the producer's zero-fill or an
 * unverifiable shape, and untrusted tallies never print as measured.
 */
function tallyDetail(result: PrRatingSyncResult): string {
  const rating = result.rating;
  const inner = ratingStateOf(rating);
  const parts: string[] = [`state=${result.state}`];
  if (inner !== null) parts.push(`rating.state=${inner}`);
  if (rating !== undefined && inner === 'ok') {
    for (const key of RATING_COUNT_KEYS) {
      const value = ratingCount(rating, key);
      if (value !== null) parts.push(`${key}=${value}`);
    }
  }
  return parts.slice(0, MAX_DETAIL_PARTS).join(' ');
}

/** One journaled pass row — the contract pr-rating-pass-backlog.ts validates. */
export interface PrRatingPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: PrRatingSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendPrRatingRow(
  row: PrRatingPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? prRatingPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed pr-rating pass (syncPrRating). A
 * pass that resolved the producer, read the telemetry journal and
 * completed its bounded fold journals a clean heartbeat row — the
 * row records what the pass saw and a designed absence (a quiet
 * window, a fully deduped candidate set, partial gh or rater misses)
 * is not adverse evidence.
 */
export function appendPrRatingPass(
  result: PrRatingSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing durable — the bounded error
  // text is the detail and no tallies print as measured. A
  // 'producer-missing' pass carries its own detail line; an 'ok'
  // pass prints the producer's tallies plus its inner state.
  const detail = result.state === 'error'
    ? [`error=${result.detail ?? 'pr-rating sync failed'}`]
    : result.state === 'producer-missing'
      ? [`state=producer-missing`, ...(result.detail !== undefined && result.detail !== '' ? [`detail=${result.detail}`] : [])]
      : [tallyDetail(result), ...(result.detail !== undefined && result.detail !== '' ? [`detail=${result.detail}`] : [])];
  appendPrRatingRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, PR_RATING_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendPrRatingPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendPrRatingRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, PR_RATING_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
