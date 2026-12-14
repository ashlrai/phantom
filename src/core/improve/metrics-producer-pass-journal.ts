/**
 * metrics-producer-pass-journal.ts — per-pass journal of the daemon's
 * outcome-evidence producer syncs.
 *
 * Six off-tick jobs on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched together in
 * src/core/daemon/loop.ts) fold fleet, outside, session and rating
 * evidence into the outcome metrics every scoring and routing consumer
 * reads:
 *
 *  - `reward-sync`       (src/core/metrics/reward-feed.ts)
 *                        jobs.jsonl tail + api-spend costs →
 *                        $ASHLR_HOME/metrics/reward-signals.jsonl, the
 *                        reward substrate router calibration, the eval
 *                        harness and `phm router outcomes` join read.
 *  - `pr-telemetry-sync` (src/core/metrics/pr-lifecycle.ts)
 *                        jobs.jsonl tail → pr.opened/pr.merged/pr.reverted
 *                        rows in metrics/events.jsonl.
 *  - `session-telemetry-sync` (src/core/metrics/session-lifecycle.ts)
 *                        jobs.jsonl tail + api-spend + work-market joins →
 *                        session.started/session.ended/usage rows.
 *  - `outside-pr-telemetry-sync` (src/core/metrics/outside-pr-lifecycle.ts)
 *                        the outside-PR outcomes journal → pr.opened/
 *                        pr.merged/pr.reverted rows — the community-merge
 *                        half of the outcome channel.
 *  - `tool-telemetry-sync` (src/core/metrics/tool-lifecycle.ts)
 *                        the Verse session event logs → tool.called rows
 *                        in metrics/events.jsonl — the per-tool verdict
 *                        channel the tool-called backlog feed reads.
 *  - `pr-rating-sync`    (src/core/metrics/pr-rating-sync.ts →
 *                        pr-rating.ts → raters.ts)
 *                        unjudged pr.merged telemetry rows → sampled
 *                        pr.rated rows in metrics/events.jsonl — the
 *                        llm-judge rating channel scoring.quality()'s
 *                        rating blend reads.
 *
 * Each sync's whole verdict — {state, per-source read states, fold and
 * write tallies} — was returned to the tick wrapper and dropped except
 * for the ok/error bit the tick ledger records: a pass whose jobs
 * ledger went missing or unreadable, whose telemetry journal could not
 * be read back for dedup, whose recordEvent batch kept refusing
 * candidates (contract or secret-shape violations), or whose reward
 * writer kept refusing conflicting outcomes looked identical to a
 * healthy pass over a quiet window — and a pass that threw before
 * reporting left only the tick ledger's error bit. telemetryCapture-
 * BacklogItems detects a designed kind family at zero rows, but it
 * cannot tell "the producer stopped producing" from "every candidate
 * was refused at the write boundary" — the pass-level tallies that
 * answer that were discarded.
 *
 * appendMetricsProducerPass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-<job>.jsonl — one
 * journal per producer so each pass keeps its own heartbeat — and
 * appendMetricsProducerPassError journals a pass that threw before
 * reporting. metrics-producer-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against each sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported state:'error' or
 *                          'telemetry-unreadable' (the telemetry journal
 *                          read-back failed, so dedup cannot run and the
 *                          channel is dead), or threw before reporting
 *                          (appendMetricsProducerPassError).
 *  - 'src-<name>-<state>' — one per evidence source whose reported read
 *                          state is adverse, where <name> is the
 *                          source's journal name ('jobs', 'spend',
 *                          'market', 'outsideJournal', 'verseSessions')
 *                          and <state> is
 *                          'missing' | 'unreadable' | 'not-file' |
 *                          'not-dir' | 'too-large'. The jobs ledger signals on every
 *                          non-'read' state — on a fleet with
 *                          self-improvement armed it must exist, so its
 *                          absence is dark evidence, not a designed gap.
 *                          'spend' and 'market' are join sources: only
 *                          'unreadable'/'not-file' signal — 'missing'
 *                          (no spend or market evidence recorded yet)
 *                          and 'not-read' (the jobs tail never reached
 *                          them) are designed absences whose cost stays
 *                          detail-only. 'outsideJournal' and
 *                          'verseSessions' signal only
 *                          on 'unreadable'/'not-file'/'not-dir' — the
 *                          outside-PR outcomes journal and the Verse
 *                          session logs legitimately do not exist on an
 *                          install that has never synced or run one.
 *  - 'invalid-rows'      — the write boundary refused candidates
 *                          (recordEvent contract or secret-shape
 *                          violations): evidence was folded but dropped
 *                          at emission, the exact blindness
 *                          telemetry-capture-backlog cannot see.
 *  - 'conflicts-rows'    — reward-sync only: the reward batch writer
 *                          refused jobIds whose outcomes conflicted —
 *                          the same job resolved differently across
 *                          passes, a ledger inconsistency.
 *  - 'ignored-rows'      — outside-pr-telemetry-sync only: journal
 *                          lines failed the outcome-row contract or
 *                          carried an unusable receipt stamp — upstream
 *                          dialect drift the fold counted but could
 *                          not use.
 *  - 'producer-missing'  — pr-rating-sync only: the producer module
 *                          (metrics/pr-rating.ts) failed the lazy
 *                          import. The module ships in this tree, so a
 *                          miss is build/install/bundling damage — the
 *                          same dark channel as a dead fold.
 *  - 'dropped-rows'      — pr-rating-sync only: the rater or the
 *                          recordEvent writer dropped fetched ratings
 *                          (gradeBatch rater errors or telemetry
 *                          contract/secret-shape refusals) — evidence
 *                          folded but never emitted.
 *  - 'fetch-failed'      — pr-rating-sync only: gh pr view fetches
 *                          failed for sampled PRs (gh missing,
 *                          unauthenticated, rate-limited or
 *                          unparseable/title-less replies) — counted,
 *                          never rated on guesses, so a persistently
 *                          broken gh is a dark rating channel.
 *
 * pr-rating-sync's result nests its verdict one level down: state
 * 'ok' carries the producer's own PrRatingResult under `rating`, whose
 * 'journal-unreadable' means the events journal read-back failed — the
 * same dead-dedup condition the sibling syncs report as
 * 'telemetry-unreadable', so it journals as pass-error with the
 * producer's zeroed tallies untrusted. Its 'producer-missing' and
 * 'error' states journal 'producer-missing'/'pass-error' rows before
 * the daemon job applies its skip/throw settle.
 *
 * Designed absences emit NO signal: 'missing'/'not-read' on the join
 * sources, 'missing' on the outside-PR journal and on the Verse
 * sessions dir (an install that never ran a Verse session has nothing
 * to fold), a truncated 'read'
 * (the bounded tail clipping older bytes is normal on a busy fleet —
 * the detail line marks it), duplicate dedup ('skippedRecorded',
 * 'duplicates' — the mechanism working), 'ambiguous'/'undated' fold
 * skips (contested claims and unstamped rows are evidence-shaped, not
 * failures), the tool fold's 'unpaired'/'invalidResults'/'capped'
 * bounded-loss tallies, and a pass over a fleet with self-improvement
 * off — the job simply does not launch, which is expected silence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus per-source read states formatted compactly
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
import type { RewardFeedResult } from '../metrics/reward-feed.js';
import type { PrLifecycleSyncResult } from '../metrics/pr-lifecycle.js';
import type { SessionLifecycleSyncResult } from '../metrics/session-lifecycle.js';
import type { OutsidePrLifecycleSyncResult } from '../metrics/outside-pr-lifecycle.js';
import type { ToolTelemetrySyncResult } from '../metrics/tool-lifecycle.js';
import type { PrRatingSyncResult } from '../metrics/pr-rating-sync.js';

/** The six producer job names — also the improve-<name>.jsonl journal suffix. */
export type MetricsProducerName =
  | 'reward-sync'
  | 'pr-telemetry-sync'
  | 'session-telemetry-sync'
  | 'outside-pr-telemetry-sync'
  | 'tool-telemetry-sync'
  | 'pr-rating-sync';

export const METRICS_PRODUCER_NAMES: readonly MetricsProducerName[] = [
  'reward-sync',
  'pr-telemetry-sync',
  'session-telemetry-sync',
  'outside-pr-telemetry-sync',
  'tool-telemetry-sync',
  'pr-rating-sync',
];

/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const METRICS_PRODUCER_PASS_MAX_SIGNALS = 12;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const METRICS_PRODUCER_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Pass states that mean the sync itself failed — the telemetry journal could not be read back for dedup, or the call threw. */
const ERROR_STATES: ReadonlySet<string> = new Set(['error', 'telemetry-unreadable']);
/** Source read states that always signal: a present-but-broken or over-bound file is never a designed absence. */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'not-dir', 'too-large']);

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function metricsProducerRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Journal path relative to the runs dir for one producer: metrics/improve-<job>.jsonl. */
export function metricsProducerPassJournalRelative(name: MetricsProducerName): string {
  return join('metrics', `improve-${name}.jsonl`);
}

/** Absolute journal path for one producer (default runs dir: metricsProducerRunsDir()). */
export function metricsProducerPassJournalPath(name: MetricsProducerName, runsDir?: string): string {
  return join(runsDir ?? metricsProducerRunsDir(), metricsProducerPassJournalRelative(name));
}

// ---------------------------------------------------------------------------
// Normalized pass view — each typed append extracts this from its sync's
// result, then the shared classifier turns it into signals + detail.
// ---------------------------------------------------------------------------

interface SourceCell {
  /** Journal/source name used in the src-<name>-<state> signal. */
  name: string;
  /** Reported read state; undefined/'read'/'not-read' are never adverse. */
  state: string | undefined;
  /**
   * Whether 'missing' signals for this source. True only for the jobs
   * ledger — the fleet's primary outcome evidence, which must exist on
   * an armed fleet. Join sources and the feature-conditional
   * outside-PR journal leave 'missing' as a designed absence.
   */
  missingAdverse: boolean;
}

interface CountSignal {
  /** Signal suffix: 'invalid-rows' | 'conflicts-rows' | 'ignored-rows'. */
  key: string;
  count: number | undefined;
}

interface ProducerPassView {
  /** The sync's own state string — 'error'/'telemetry-unreadable' classify pass-error. */
  state: string;
  sources: readonly SourceCell[];
  countSignals: readonly CountSignal[];
  /** Detail tally pairs [label, value] in display order. */
  tallies: ReadonlyArray<readonly [string, number | string | boolean | undefined]>;
}

/**
 * Classify one normalized pass into bounded adverse signals. Pass-level
 * failure leads, then source cells in declaration order so the same
 * pass always yields the same row, then the count signals.
 */
function classifyPass(view: ProducerPassView): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= METRICS_PRODUCER_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (ERROR_STATES.has(view.state)) signal('pass-error');
  for (const cell of view.sources) {
    const state = cell.state;
    if (state === undefined || state === 'read' || state === 'not-read') continue;
    if (ADVERSE_SOURCE_STATES.has(state) || (cell.missingAdverse && state === 'missing')) {
      signal(`src-${cell.name}-${state}`);
    }
  }
  for (const entry of view.countSignals) {
    if (entry.count !== undefined && entry.count > 0) signal(entry.key);
  }
  return signals;
}

/** Compact source-state suffix: `src=jobs:read spend:unreadable` — 'unreported' when a cell carried no state. */
function sourceDetail(view: ProducerPassView): string {
  if (view.sources.length === 0) return '';
  const parts = view.sources.map((cell) => `${cell.name}:${cell.state ?? 'unreported'}`);
  return `src=${parts.join(' ')}`;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(view: ProducerPassView): string {
  const parts = view.tallies
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`);
  return parts.join(' ');
}

/** One journaled pass row — the contract metrics-producer-pass-backlog.ts validates. */
export interface MetricsProducerPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(view: ProducerPassView, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (ERROR_STATES.has(view.state)) return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendProducerRow(
  name: MetricsProducerName,
  row: MetricsProducerPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? metricsProducerPassJournalPath(name, opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function appendPass(name: MetricsProducerName, view: ProducerPassView, opts: { now?: Date; runsDir?: string; journalPath?: string }): void {
  const signals = classifyPass(view);
  // A reported error state zeroed its tallies — they are untrusted and
  // never print as measured; the bounded error text is the detail.
  const detail = ERROR_STATES.has(view.state)
    ? ['error=producer sync failed']
    : [tallyDetail(view), sourceDetail(view)];
  appendProducerRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(view, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, METRICS_PRODUCER_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

// ---------------------------------------------------------------------------
// Per-producer views — field names are each sync's own result contract.
// ---------------------------------------------------------------------------

/** reward-sync: jobs.jsonl + api-spend → reward-signals.jsonl. */
export function appendRewardSyncPass(result: RewardFeedResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('reward-sync', {
    state: result.state,
    sources: [
      { name: 'jobs', state: result.state, missingAdverse: true },
      { name: 'spend', state: result.spendState, missingAdverse: false },
    ],
    countSignals: [
      { key: 'invalid-rows', count: result.invalid },
      { key: 'conflicts-rows', count: result.conflicts },
    ],
    tallies: [
      ['folded', result.folded],
      ['skipped', result.skippedRecorded],
      ['recorded', result.recorded],
      ['dup', result.duplicates],
      ['conflicts', result.conflicts],
      ['invalid', result.invalid],
      ['trunc', result.truncated],
    ],
  }, opts);
}

/** pr-telemetry-sync: jobs.jsonl → events.jsonl pr.opened/pr.merged/pr.reverted. */
export function appendPrTelemetrySyncPass(result: PrLifecycleSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('pr-telemetry-sync', {
    state: result.state,
    sources: [
      { name: 'jobs', state: result.state, missingAdverse: true },
    ],
    countSignals: [
      { key: 'invalid-rows', count: result.invalid },
    ],
    tallies: [
      ['folded', result.folded],
      ['ambiguous', result.ambiguous],
      ['opened', result.opened],
      ['skipped', result.skippedRecorded],
      ['recorded', result.recorded],
      ['invalid', result.invalid],
      ['trunc', result.truncated],
    ],
  }, opts);
}

/** session-telemetry-sync: jobs.jsonl + api-spend + work-market → events.jsonl session/usage. */
export function appendSessionTelemetrySyncPass(result: SessionLifecycleSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('session-telemetry-sync', {
    state: result.state,
    sources: [
      { name: 'jobs', state: result.state, missingAdverse: true },
      { name: 'spend', state: result.spendState, missingAdverse: false },
      { name: 'market', state: result.marketState, missingAdverse: false },
    ],
    countSignals: [
      { key: 'invalid-rows', count: result.invalid },
    ],
    tallies: [
      ['launches', result.launches],
      ['finishes', result.finishes],
      ['launchFailed', result.launchFailures],
      ['candidates', result.candidates],
      ['skipped', result.skippedRecorded],
      ['recorded', result.recorded],
      ['invalid', result.invalid],
      ['trunc', result.truncated],
      ['marketTrunc', result.marketTruncated],
    ],
  }, opts);
}

/** outside-pr-telemetry-sync: outside-PR outcomes journal → events.jsonl pr.* (community merges). */
export function appendOutsidePrTelemetrySyncPass(result: OutsidePrLifecycleSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('outside-pr-telemetry-sync', {
    state: result.state,
    sources: [
      { name: 'outsideJournal', state: result.state, missingAdverse: false },
    ],
    countSignals: [
      { key: 'invalid-rows', count: result.invalid },
      { key: 'ignored-rows', count: result.ignored },
    ],
    tallies: [
      ['folded', result.folded],
      ['ignored', result.ignored],
      ['undated', result.undated],
      ['opened', result.opened],
      ['skipped', result.skippedRecorded],
      ['recorded', result.recorded],
      ['invalid', result.invalid],
      ['trunc', result.truncated],
    ],
  }, opts);
}

/**
 * tool-telemetry-sync: Verse session event logs → events.jsonl
 * tool.called. The result's own `state` doubles as the sessions-dir
 * read state for the dir-level outcomes ('read'/'missing'/'unreadable'/
 * 'not-dir'); 'telemetry-unreadable' and 'error' are pass-level failures
 * the shared ERROR_STATES vocabulary already classifies, so the source
 * cell carries them unfiltered and they never mint a src- signal.
 * 'missing' stays a designed absence — an install that has never run a
 * Verse session has no sessions dir to fold — while 'unreadable' and
 * 'not-dir' are never designed. 'invalid' is the recordEvent refusal
 * count at the write boundary; 'capped', 'unpaired' and
 * 'invalidResults' are designed bounded-loss tallies, detail only.
 */
export function appendToolTelemetrySyncPass(result: ToolTelemetrySyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('tool-telemetry-sync', {
    state: result.state,
    sources: [
      { name: 'verseSessions', state: result.state, missingAdverse: false },
    ],
    countSignals: [
      { key: 'invalid-rows', count: result.invalid },
    ],
    tallies: [
      ['sessions', result.sessions],
      ['filesScanned', result.filesScanned],
      ['filesTrunc', result.filesTruncated],
      ['uses', result.uses],
      ['results', result.results],
      ['unpaired', result.unpaired],
      ['invalidResults', result.invalidResults],
      ['candidates', result.candidates],
      ['skipped', result.skippedRecorded],
      ['recorded', result.recorded],
      ['invalid', result.invalid],
      ['capped', result.capped],
    ],
  }, opts);
}

/**
 * pr-rating-sync: unjudged pr.merged telemetry rows → sampled pr.rated
 * rows through gradeBatch. The sync's own state vocabulary is
 * 'producer-missing' | 'ok' | 'error'; the producer's verdict nests one
 * level down under `rating` (a Record — the producer result passed
 * through, read defensively field by field). The producer's
 * 'journal-unreadable' is the events journal read-back failing for
 * dedup — the same dead-channel condition the sibling syncs report as
 * 'telemetry-unreadable', so it maps onto that shared state and
 * journals pass-error with the producer's zeroed tallies untrusted.
 * 'producer-missing' is never designed now that metrics/pr-rating.ts
 * ships — it signals as its own key (the countSignals mechanism emits
 * a key on any positive count, which is exactly the boolean this
 * state needs) and keeps the sync's own detail as the row's reason.
 * 'dropped' (rater or recordEvent writer refusals) and 'fetchFailed'
 * (gh misses — counted, never rated on guesses) signal when nonzero;
 * merged/alreadyRated/sampled/fetched/rated stay heartbeat tallies.
 * sources stays empty: the events journal is the pass's only ledger
 * read and its failure already IS the pass-level state — a src- cell
 * would double-report one root cause.
 */
export function appendPrRatingSyncPass(result: PrRatingSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  const rating = result.rating;
  const ratingState = typeof rating?.['state'] === 'string' ? rating['state'] : undefined;
  const tally = (key: string): number | undefined => {
    const value = rating?.[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  };
  const state = result.state === 'ok' && ratingState === 'journal-unreadable'
    ? 'telemetry-unreadable'
    : result.state;
  appendPass('pr-rating-sync', {
    state,
    sources: [],
    countSignals: [
      { key: 'producer-missing', count: result.state === 'producer-missing' ? 1 : 0 },
      { key: 'dropped-rows', count: tally('dropped') },
      { key: 'fetch-failed', count: tally('fetchFailed') },
    ],
    tallies: [
      ['merged', tally('merged')],
      ['alreadyRated', tally('alreadyRated')],
      ['sampled', tally('sampled')],
      ['fetched', tally('fetched')],
      ['fetchFailed', tally('fetchFailed')],
      ['rated', tally('rated')],
      ['dropped', tally('dropped')],
      ['reason', result.state === 'producer-missing' ? result.detail : undefined],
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
export function appendMetricsProducerPassError(
  name: MetricsProducerName,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendProducerRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, METRICS_PRODUCER_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
