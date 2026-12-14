/**
 * learn-propose-pass-journal.ts — per-pass journal of the daemon's
 * harness-proposal fold.
 *
 * The daemon's `learn-propose` off-tick job (src/core/daemon/loop.ts)
 * runs syncHarnessProposals (src/core/learn/propose-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which runs the same dry-run fold
 * `phm learn propose` runs by hand: the last 7 days of
 * metrics/jobs.jsonl plus the dispatch event log, the reaper's
 * termination journals, the merge pipeline's red-master journal, the
 * cross-review ledger's reject verdicts and merge decisions, the
 * merge-events ledger's check failures and queue blockers, the
 * empty-tags ledger's WHY tags and the standing revert sets, clustered
 * into bounded harness patch hypotheses recorded OPEN in the harness
 * registry. Its result — {state, jobs, failed, merged, clusters,
 * proposed, recorded, refused, sources} — was returned to the tick
 * wrapper and dropped except for the ok/error bit the tick ledger
 * records: a pass whose evidence ledgers went missing or unreadable,
 * whose fold found zero job facts, or whose hypothesis recording
 * kept refusing looked identical to a healthy pass with nothing new
 * to propose — and a pass that threw before reporting was settled
 * onto the tick ledger with no durable trace at all.
 *
 * Worse, the fold itself could not tell those cases apart:
 * proposeHarnessChanges' private tail read returned null for a
 * missing, unreadable, non-file or empty ledger alike, so a dark
 * evidence pipeline reported state:'ok' with all-zero tallies —
 * indistinguishable from a healthy empty window — and the hypothesis
 * pool's only scheduled producer starved silently. ProposeReport now
 * carries per-source read states (ProposeSourceRead, the shared
 * LedgerTailState vocabulary) and this journal records them: a
 * 'missing' jobs ledger and a genuinely idle fleet are different
 * rows.
 *
 * appendLearnProposePass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-learn-propose.jsonl
 * — the runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the discoveryRunsDir
 * resolution). Healthy passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat, and
 * learn-propose-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (a call
 *                            threw inside the sync) or threw before
 *                            reporting (appendLearnProposePassError):
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *  - 'src-<name>-<state>'  — one per evidence ledger whose reported
 *                            read state is not 'read', where <name>
 *                            is the ProposeSourceName ('jobs',
 *                            'dispatchEvents', 'jobStops',
 *                            'stuckJobs', 'redMaster', 'crossReview',
 *                            'mergeEvents', 'emptyTags') and <state>
 *                            is 'missing' | 'unreadable' | 'not-file'.
 *                            The two primary sources — 'jobs' and
 *                            'dispatchEvents' — signal on every
 *                            non-'read' state: on a fleet with
 *                            self-improvement armed both ledgers
 *                            must exist, so their absence is dark
 *                            evidence, not a designed gap. The six
 *                            side ledgers signal only on
 *                            'unreadable'/'not-file' — a present-but-
 *                            broken file is never a designed absence,
 *                            while 'missing' stays detail-only: each
 *                            channel may simply have no evidence yet
 *                            (the reaper never fired, no red-master
 *                            incident, no recorded review).
 *  - 'empty-fold'          — state:'ok' with jobs:0 while every
 *                            fact-producing source (jobs,
 *                            dispatchEvents, jobStops, stuckJobs)
 *                            reported 'read': the fold ran to
 *                            completion over readable ledgers and
 *                            still found zero job facts in the
 *                            7-day window — either the fleet is
 *                            genuinely idle or the ledger dialect
 *                            drifted past what foldOutcomes
 *                            recognizes, and the tallies alone
 *                            cannot tell those apart. A pass with
 *                            a dark fact source never emits it —
 *                            the src-* signals already name the
 *                            dark channel — and a pass that never
 *                            reached the fold (no sources reported)
 *                            stays silent: unknown is not an
 *                            empty fold.
 *
 * Designed absences emit NO signal: a 'missing' side ledger (above),
 * a truncated 'read' (the 8 MiB tail clipping older bytes is normal
 * on a busy fleet — the window is what matters, and the detail line
 * marks the truncation), recordHypotheses refusals ('already
 * recorded' dedup is the mechanism working, not a failure), and a
 * pass over a fleet with self-improvement off — the job simply does
 * not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the lane-health evidence mode (lane=health when a
 * fleet snapshot scored the clusters, lane=share-fallback when each
 * engine's in-window failure share did) plus the per-source read
 * states formatted compactly (scrubbed, bounded), and nothing is
 * inferred. A state:'error'
 * result journals 'pass-error' with the bounded error text only —
 * its zeroed tallies are untrusted and never printed as measured.
 * The append is synchronous, bounded and throws on fs failure; the
 * daemon caller treats it as best-effort so a journal problem never
 * stalls the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import { PROPOSE_SOURCE_NAMES } from '../learn/propose-sources.js';
import type { ProposeSourceName, ProposeSourceRead } from '../learn/propose-sources.js';
import type { HarnessProposeSyncResult } from '../learn/propose-sync.js';

/** Journal path relative to the runs dir: metrics/improve-learn-propose.jsonl. */
export const LEARN_PROPOSE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-learn-propose.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const LEARN_PROPOSE_PASS_MAX_SIGNALS = 16;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const LEARN_PROPOSE_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 12;
/** The two primary evidence ledgers: their absence is dark evidence on an armed fleet. */
const PRIMARY_SOURCES: ReadonlySet<ProposeSourceName> = new Set(['jobs', 'dispatchEvents']);
/** Side-ledger states that signal: a present-but-broken file is never a designed absence. */
const ADVERSE_SIDE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);
/**
 * The four ledgers that can produce job facts — jobs.jsonl plus the
 * dispatch-event and termination syntheses foldOutcomes counts. The
 * other four are join-enrichment only (they re-theme recorded
 * failures, never create them), so their state cannot explain a zero
 * job count and does not gate the empty-fold verdict.
 */
const FACT_SOURCES: readonly ProposeSourceName[] = ['jobs', 'dispatchEvents', 'jobStops', 'stuckJobs'];

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function learnProposeRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: learnProposeRunsDir()). */
export function learnProposePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? learnProposeRunsDir(), LEARN_PROPOSE_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then per-source cells in PROPOSE_SOURCE_NAMES order so
 * the same pass always yields the same row, then the empty-fold verdict
 * last — it is only meaningful once every source reported 'read'.
 */
function classifyPass(result: HarnessProposeSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= LEARN_PROPOSE_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') signal('pass-error');
  const sources = result.sources;
  if (sources !== undefined) {
    for (const name of PROPOSE_SOURCE_NAMES) {
      const read = sources[name];
      if (read === undefined || read.state === 'read') continue;
      if (PRIMARY_SOURCES.has(name) || ADVERSE_SIDE_STATES.has(read.state)) {
        signal(`src-${name}-${read.state}`);
      }
    }
  }
  // The empty-fold verdict needs the fold's own completeness evidence:
  // every fact-producing source read 'read' and the fold still found
  // zero in-window job facts — a genuine empty window or a dialect
  // the fold no longer recognizes, which the tallies cannot tell
  // apart. A dark fact source already signalled src-* above, and a
  // pass that never reached the fold (no sources reported) stays
  // silent — unknown is not an empty fold.
  if (result.state === 'ok' && result.jobs === 0 && sources !== undefined
      && FACT_SOURCES.every((name) => sources[name]?.state === 'read')) {
    signal('empty-fold');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: HarnessProposeSyncResult): string {
  const parts: Array<readonly [string, number | string | null | undefined]> = [
    ['state', result.state],
    ['jobs', result.jobs],
    ['failed', result.failed],
    ['merged', result.merged],
    ['clusters', result.clusters],
    ['proposed', result.proposed],
    ['recorded', result.recorded],
    ['refused', result.refused],
    // The standing OPEN pool depth the pass finished with — recorded=0
    // against a full pool and recorded=0 against thin evidence are
    // different readings; absent when the store was unreadable.
    ['open', result.openHypotheses],
    // Which error-rate evidence scored the clusters: a real lane-health
    // snapshot ('health') or each engine's in-window failure share
    // ('share-fallback') — the two populations are not interchangeable,
    // so the pass records which one ran.
    ['lane', result.laneHealthKnown ? 'health' : 'share-fallback'],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact per-source read-state suffix: `src=jobs:read dispatchEvents:read
 * ...` with a `+T` marker on truncated tails, or `src=unreported` when the
 * pass never reached the fold. Absent keys inside a reported map stay
 * 'unreported' per source — unknown is never a guessed 'read'.
 */
function sourceDetail(result: HarnessProposeSyncResult): string {
  const sources = result.sources;
  if (sources === undefined) return 'src=unreported';
  const parts = PROPOSE_SOURCE_NAMES.map((name) => {
    const read = sources[name] as ProposeSourceRead | undefined;
    if (read === undefined) return `${name}:unreported`;
    return `${name}:${read.state}${read.truncated ? '+T' : ''}`;
  });
  return `src=${parts.join(' ')}`;
}

/** One journaled pass row — the contract learn-propose-pass-backlog.ts validates. */
export interface LearnProposePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: HarnessProposeSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendLearnProposeRow(
  row: LearnProposePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? learnProposePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed learn-propose pass
 * (syncHarnessProposals). A pass over an armed fleet with every
 * ledger read and a non-empty fold journals a clean heartbeat row —
 * the row records what the pass saw and a designed absence (a missing
 * side ledger, a deduped hypothesis set) is not adverse evidence.
 */
export function appendLearnProposePass(
  result: HarnessProposeSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' zeroed its tallies — they are untrusted and
  // never print as measured; the bounded error text is the detail.
  const detail = result.state === 'error'
    ? [`error=${result.error ?? 'proposal sync failed'}`]
    : [tallyDetail(result), sourceDetail(result)];
  appendLearnProposeRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, LEARN_PROPOSE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendLearnProposePassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendLearnProposeRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, LEARN_PROPOSE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
