/**
 * tune-weights-pass-journal.ts — per-pass journal of the daemon's
 * learned-weight proposal producer.
 *
 * The daemon's `tune-weights-sync` off-tick job (src/core/daemon/loop.ts)
 * runs syncTuneWeights (src/core/router/tune-weights-sync.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which runs the same tuneRouterWeights fold
 * `phm router tune --apply` performs by hand over the bounded outcome,
 * work-market and route-shadow reads, and appends the deduplicated
 * router.weights.v1 proposals to <runs>/metrics/router-weights.jsonl —
 * the journal the route-shadow-eval-sync's tune-weights shadow policy
 * replays against live route decide requests, so recorded proposals
 * accrue the prospective matched evidence a learned-weight promotion
 * gate requires. Its result — {state, ledgerState, journalState,
 * cohorts, weightsProposed, appended, deduplicated, error?} — was
 * returned to the tick wrapper and reduced to the ok/degraded/skipped
 * verdict the tick ledger keeps: a pass whose jobs-ledger outcome fold
 * went missing or unreadable ('unavailable'), whose weights journal
 * could not be read so dedup was unverifiable and nothing appended
 * ('ledger-blocked'), or whose fold produced zero cohorts over a
 * readable ledger looked identical to a healthy pass over an unchanged
 * evidence window — and the pass's tallies never left the tick phase.
 *
 * syncTuneWeights never throws for source problems — they come back as
 * state — but the dynamic import or the call itself can still throw
 * before reporting, and this journal records every completed pass:
 * appendTuneWeightsPass writes one bounded {v:1, at, state, signals[],
 * detail} row per pass to <runsDir>/metrics/improve-tune-weights-sync.jsonl
 * — healthy passes included, so the journal doubles as the pass's
 * heartbeat — and appendTuneWeightsPassError journals a pass that threw
 * before reporting. tune-weights-pass-backlog.ts folds the recurring
 * adverse signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (the
 *                            outcome fold, cohort build, journal dedup
 *                            read or append threw inside the sync —
 *                            the bounded result.error text rides
 *                            detail) or threw before reporting
 *                            (appendTuneWeightsPassError): tallies
 *                            stay inside detail only — unknown,
 *                            never zeroed.
 *  - 'src-ledger-<state>'  — the pass reported state:'unavailable',
 *                            where <state> is the outcome fold's
 *                            jobs-ledger read state: 'missing' |
 *                            'unreadable' | 'not-file' | 'too-large'.
 *                            Every non-'read' state signals: on a
 *                            fleet with self-improvement armed the
 *                            job only launches on the cadence, so a
 *                            missing jobs ledger is dark evidence —
 *                            the weight fold has no honest cohorts to
 *                            propose from — not a designed gap, the
 *                            same call the sibling pass journals make
 *                            for their primary sources.
 *  - 'src-journal-<state>' — the pass reported state:'ledger-blocked',
 *                            where <state> is the weights journal's
 *                            read state: 'unreadable' | 'not-file' |
 *                            'too-large'. The journal gates every
 *                            append — without a readable (or genuinely
 *                            absent) tail the dedup key set is
 *                            unverifiable, so proposals compute but
 *                            nothing records while the write boundary
 *                            is broken. 'missing' never reaches this
 *                            state (a missing journal is the clean
 *                            first-run ledger the pass appends
 *                            against).
 *  - 'src-<source>-<state>' — one per side source the fold joined
 *                            whose reported read state is present-but-
 *                            broken, where <source> is a
 *                            TuneWeightsSourceName ('eval', 'spend',
 *                            'market', 'emptyTags', 'dupcheck',
 *                            'mergeEvents', 'redMaster',
 *                            'revertLedger', 'authority', 'reward',
 *                            'launchCost', 'crossReview',
 *                            'reviewSignal', 'jobCost', 'workMarket',
 *                            'routeShadow') and <state> is one of
 *                            'unreadable' | 'not-file' | 'too-large' |
 *                            'broken' | 'degraded'. These are all
 *                            side sources — enrichment and verdict
 *                            joins behind the cohort tallies, never
 *                            the fold's fact producers — so they
 *                            signal only on a present-but-broken
 *                            read, the learn-propose convention: a
 *                            'missing' side ledger may simply have no
 *                            evidence yet (the eval never ran, no
 *                            review was recorded, the reaper never
 *                            fired) and stays detail-only, while
 *                            'unreadable'/'not-file'/'too-large'/
 *                            'broken'/'degraded' means evidence that
 *                            should be there could not be read — a
 *                            broken revert or authority join lets
 *                            reverted merges count as held and
 *                            silently inflates the merge rates the
 *                            weights come from, and a broken
 *                            work-market read drops the route_decision
 *                            attribution fallback, so the pass must
 *                            not look identical to a healthy fold.
 *                            'skipped' (the authority opt-out this
 *                            caller never sets), 'healthy' (the
 *                            lane-scores read state), 'read' and
 *                            'missing' never signal.
 *  - 'empty-cohorts'       — state:'ok' with cohorts:0 while the
 *                            work-market attribution fallback read
 *                            cleanly ('read' or 'missing'): the
 *                            outcome fold read cleanly yet produced
 *                            zero (work_class, lane) cohorts — either
 *                            the fleet is genuinely idle or the
 *                            ledger dialect drifted past what the
 *                            outcome fold recognizes, and the tallies
 *                            alone cannot tell those apart (the
 *                            weight-replay 'empty-dataset' precedent).
 *                            Cohorts that exist but all fall below
 *                            min_sample or a zero pool merge rate emit
 *                            no weight BY DESIGN — sparse evidence is
 *                            the fold working, not a degraded pass —
 *                            so weightsProposed:0 alone never signals.
 *                            A pass whose workMarket read is
 *                            present-but-broken never emits it: zero
 *                            cohorts may be an attribution artifact
 *                            of the dark join, and the src-workMarket-*
 *                            signal already names the real cause.
 *
 * Designed absences emit NO signal: state:'skipped' (an aborted pass —
 * the daemon caller does not journal aborted passes at all), a
 * 'missing' weights journal (first run — the pass appends against the
 * clean empty ledger), a 'missing' or truncated side source (above —
 * bounded tails clipping older bytes are normal on a busy fleet), an
 * unchanged evidence window's dedup hit (appended:0,
 * deduplicated:N is the mechanism working), and a pass over a fleet
 * with self-improvement off — the job simply does not launch, which
 * is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the per-source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
 * result journals 'pass-error' with the bounded error text only —
 * its null tallies are untrusted and never printed as measured. The
 * append is synchronous, bounded and throws on fs failure; the daemon
 * caller treats it as best-effort so a journal problem never stalls
 * the pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';
import type { TuneWeightsSyncResult } from '../router/tune-weights-sync.js';
import {
  TUNE_WEIGHTS_ADVERSE_SOURCE_STATES,
  TUNE_WEIGHTS_SOURCE_NAMES,
  type TuneWeightsSourceName,
} from '../router/tune-weight-sources.js';

/** Journal path relative to the runs dir: metrics/improve-tune-weights-sync.jsonl. */
export const TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-tune-weights-sync.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source cells plus the pass-level keys (pass-error, src-ledger-*, src-journal-*, empty-cohorts). */
export const TUNE_WEIGHTS_PASS_MAX_SIGNALS = 20;
/** Per-signal character bound; signal keys are module constants plus bounded state names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line plus the sixteen source states, never a payload. */
export const TUNE_WEIGHTS_PASS_MAX_DETAIL_CHARS = 512;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 10;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;
/**
 * The outcome fold's jobs-ledger read states that signal on
 * state:'unavailable' — the fold's primary source, whose absence on
 * an armed fleet is dark evidence (the sibling journals' call).
 */
const ADVERSE_LEDGER_STATES: ReadonlySet<string> = new Set(['missing', 'unreadable', 'not-file', 'too-large']);
/** The weights journal's read states that signal on state:'ledger-blocked' — 'missing' never blocks an append. */
const ADVERSE_JOURNAL_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'too-large']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function tuneWeightsRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: tuneWeightsRunsDir()). */
export function tuneWeightsPassJournalPath(runsDir?: string): string {
  return join(runsDir ?? tuneWeightsRunsDir(), TUNE_WEIGHTS_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the two primary source cells in ledger-then-
 * journal order so the same pass always yields the same row, then the
 * side sources in TUNE_WEIGHTS_SOURCE_NAMES order, then the
 * empty-cohorts verdict last — it is only meaningful once the fold
 * reported and the attribution fallback read cleanly.
 */
function classifyPass(result: TuneWeightsSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= TUNE_WEIGHTS_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
  } else {
    if (result.state === 'unavailable'
        && typeof result.ledgerState === 'string'
        && ADVERSE_LEDGER_STATES.has(result.ledgerState)) {
      signal(`src-ledger-${result.ledgerState}`);
    }
    if (result.state === 'ledger-blocked'
        && typeof result.journalState === 'string'
        && ADVERSE_JOURNAL_STATES.has(result.journalState)) {
      signal(`src-journal-${result.journalState}`);
    }
    // Per-side-source cells: only a reported, present-but-broken read
    // signals — 'missing'/'skipped'/'healthy'/'read' are designed
    // absences or clean reads (the learn-propose convention), and an
    // unreported sources map means the fold never reached the join
    // reads, so there is nothing honest to classify.
    const sources = result.sources;
    if (sources !== undefined) {
      for (const name of TUNE_WEIGHTS_SOURCE_NAMES) {
        const read = sources[name];
        if (read === undefined || !TUNE_WEIGHTS_ADVERSE_SOURCE_STATES.has(read.state)) continue;
        signal(`src-${name}-${read.state}`);
      }
    }
    // The empty-cohorts verdict needs the fold's own completeness
    // evidence: state 'ok' means the outcome read reported 'read' and
    // the journal gate permitted the append — a zero cohort count over
    // a readable ledger is a genuinely idle fleet or a dialect the
    // fold no longer recognizes, which the tallies cannot tell apart.
    // An unavailable or blocked pass never reaches it — the src-*
    // signals already name the dark channel — and an unreported
    // cohorts count (a partial result) stays silent: unknown is not
    // an empty fold. Refused cohorts (below min_sample, zero pool
    // merge rate) still count — sparse evidence is the fold working.
    // A present-but-broken workMarket read suppresses it too: zero
    // cohorts may be an attribution artifact of the dark join, and
    // the src-workMarket-* signal already names the real cause —
    // 'missing'/'read' stay clean because the fallback simply has
    // nothing (or everything) to offer.
    const workMarketAdverse = sources?.workMarket !== undefined
      && TUNE_WEIGHTS_ADVERSE_SOURCE_STATES.has(sources.workMarket.state);
    if (result.state === 'ok' && result.cohorts === 0 && !workMarketAdverse) {
      signal('empty-cohorts');
    }
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: TuneWeightsSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['ledger', result.ledgerState],
    ['journal', result.journalState],
    ['cohorts', result.cohorts],
    ['weightsProposed', result.weightsProposed],
    ['appended', result.appended],
    ['deduplicated', result.deduplicated],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact per-source read-state suffix: `src=eval:healthy spend:read
 * ...` with a `+T` marker on truncated tails, or `src=unreported` when
 * the pass never reached the fold. Absent keys inside a reported map
 * stay 'unreported' per source — unknown is never a guessed 'read'.
 */
function sourceDetail(result: TuneWeightsSyncResult): string {
  const sources = result.sources;
  if (sources === undefined) return 'src=unreported';
  const parts = TUNE_WEIGHTS_SOURCE_NAMES.map((name: TuneWeightsSourceName) => {
    const read = sources[name];
    if (read === undefined) return `${name}:unreported`;
    return `${name}:${read.state}${read.truncated ? '+T' : ''}`;
  });
  return `src=${parts.join(' ')}`;
}

/** One journaled pass row — the contract tune-weights-pass-backlog.ts validates. */
export interface TuneWeightsPassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: TuneWeightsSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendTuneWeightsRow(
  row: TuneWeightsPassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? tuneWeightsPassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed tune-weights pass
 * (syncTuneWeights). A pass over an armed fleet with a readable
 * outcome fold and a working weights journal journals a clean
 * heartbeat row — the row records what the pass saw and a designed
 * absence (a missing weights journal on first run, an unchanged
 * evidence window's dedup hit, cohorts refused on sparse evidence)
 * is not adverse evidence.
 */
export function appendTuneWeightsPass(
  result: TuneWeightsSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' measured nothing trustworthy — the bounded
  // error text the sync carried is the detail, never the null
  // tallies. Every other completed pass records its tallies plus the
  // per-source join states, so a degraded join reads differently from
  // a healthy one even before its signal recurs into a backlog item.
  const detail = result.state === 'error'
    ? [`error=${(result.error ?? 'tune-weights sync failed').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(result), sourceDetail(result)];
  appendTuneWeightsRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, TUNE_WEIGHTS_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendTuneWeightsPassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendTuneWeightsRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, TUNE_WEIGHTS_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
