/**
 * runs-history-sample-pass-journal.ts — per-pass journal of the
 * daemon's fleet runs-history sampler.
 *
 * The daemon's `runs-history-sample` off-tick job (src/core/daemon/
 * loop.ts) offers sampleIfDue (src/core/fleet/runs-history.ts) on the
 * self-improvement cadence — every twentieth maintenance tick while
 * selfImprove is armed — which appends one counts-only RunsSample
 * ({at, lanes:[{lane, running, target, queued, held}], workers,
 * leaders, paused}) to fleet/runs-history.jsonl under the Phantom
 * home: the journal the runs-history API window, the stall-window
 * projection, the console capacity panes and the runs-history
 * improvement-backlog feed read. Before this job the only writer
 * trigger was a read of GET /api/verse/runs-history, so journal
 * freshness depended on someone viewing the console; the daemon job
 * keeps the series fed whether or not the console is open.
 *
 * sampleIfDue's whole verdict is one boolean — true when a sample was
 * appended, false inside its own 60-second throttle — and the sample
 * itself collapses its two source reads into nullable fields: a
 * runs-dir state read that throws yields lanes:[] + paused:null, a
 * degraded queue/status.json yields the same empty-lane shape, and a
 * failed or unavailable process-table read yields workers/leaders
 * null. Every one of those degraded shapes still appends and still
 * returns true, so the tick phase records 'ok' while the journal
 * fills with samples whose lane, pause and worker evidence is
 * absent — indistinguishable from a genuinely quiet fleet. A thrown
 * read or append degraded the phase but left no durable trace beyond
 * the tick ledger's error bit, and a pass that threw before reporting
 * left only that bit.
 *
 * This journal records every completed pass: appendRunsHistorySamplePass
 * writes one bounded {v:1, at, state, signals[], detail} row per pass
 * to <runsDir>/metrics/improve-runs-history-sample.jsonl — sampled AND
 * designed-absence ('not due') rows included, so the journal doubles
 * as the pass's heartbeat — and appendRunsHistorySamplePassError
 * journals a pass that threw before reporting.
 * runs-history-sample-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog. Signal keys: 'pass-error',
 * 'src-dir-unreported', 'src-status-missing', 'src-status-degraded',
 * 'src-status-unreported', 'src-workers-unavailable',
 * 'src-workers-unreported'.
 *
 * The daemon caller captures the evidence states through
 * collectRunsSample's own injection seams — readRunsDir and
 * listWorkers are wrapped, not replaced, so the pass observes the
 * same source reads it always made: dirState is
 * readFleetRunsDirState's sourceState, statusSource is its
 * sources.status entry (the one source behind the sample's lanes and
 * paused fields — queue/status.json), and workersState is
 * listLiveWorkers' sourceState (the one behind workers/leaders). The
 * appended sample's own tallies ride detail as context.
 *
 * Signal vocabulary (classified here, once, against the captured
 * evidence — the only place that parses it):
 *  - 'pass-error'          — the pass threw before reporting
 *                            (appendRunsHistorySamplePassError): the
 *                            sampler's read, throttle check or append
 *                            failed — tallies stay inside detail
 *                            only, unknown never zeroed.
 *  - 'src-dir-unreported'  — a sample was appended but the runs-dir
 *                            state read's sourceState was never
 *                            captured: readFleetRunsDirState threw
 *                            (its contract says it never does — a
 *                            throw is a bug) or the capture seam
 *                            drifted. The sample recorded lanes:[]
 *                            paused:null while every consumer reads
 *                            an empty fleet.
 *  - 'src-status-missing'  — the runs dir exists (dirState is not
 *                            'missing') but its queue/status.json
 *                            reported 'missing': the dispatcher's
 *                            status producer never wrote, so every
 *                            sample records lanes:[] paused:null —
 *                            the fleet's lane occupancy evidence is
 *                            dark while reads keep answering. On an
 *                            install whose dispatcher legitimately
 *                            never ran this is a designed absence —
 *                            the backlog item's own brief names that
 *                            check.
 *  - 'src-status-degraded' — queue/status.json reported 'degraded':
 *                            the file is present but unreadable,
 *                            oversized, unparseable or failed its
 *                            field contract, so lanes and paused
 *                            come from partial or absent evidence.
 *  - 'src-status-unreported' — the runs dir read reported a state
 *                            but sources.status was never captured:
 *                            contract drift between the sampler and
 *                            the state reader — the lane-evidence
 *                            source's health is unknown, never
 *                            guessed.
 *  - 'src-workers-unavailable' — listLiveWorkers reported
 *                            'unavailable': the /bin/ps process-table
 *                            read failed or its output did not parse,
 *                            so workers/leaders stay null in every
 *                            sample — the live-process columns are
 *                            dark. On a host without a usable ps this
 *                            is a designed platform absence — the
 *                            backlog item's own brief names that
 *                            check.
 *  - 'src-workers-unreported' — a sample was appended but the
 *                            process-table read's sourceState was
 *                            never captured: contract drift — the
 *                            workers/leaders evidence source's health
 *                            is unknown, never guessed.
 *
 * Designed absences emit NO signal: a 'not due' pass (a sample
 * landed inside the sampler's own 60-second throttle — the strongest
 * possible liveness proof, journaled as a clean row), a sampled pass
 * over a missing runs dir (dirState 'missing' — no fleet state exists
 * to degrade; status signals stay off because every source reports
 * 'missing' by construction), a 'healthy' status or workers source,
 * and a pass over a host where self-improvement is off — the job
 * simply does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass observed —
 * signals derive from the captured source states, detail is the
 * pass's own verdict plus the appended sample's recorded tallies and
 * the three source states formatted compactly (scrubbed, bounded),
 * and nothing is inferred. A pass that never sampled carries no
 * source tallies — unknown is never zeroed. The append is
 * synchronous, bounded and throws on fs failure; the daemon caller
 * treats it as best-effort so a journal problem never stalls the
 * pass it records.
 */
import { appendFileSync, closeSync, constants as fsConstants, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { scrubSecrets } from '../util/scrub.js';

/** Journal path relative to the runs dir: metrics/improve-runs-history-sample.jsonl. */
export const RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-runs-history-sample.jsonl');
/** Signal keys kept per row; the vocabulary is closed at seven. */
export const RUNS_HISTORY_SAMPLE_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact evidence line, never a payload. */
export const RUNS_HISTORY_SAMPLE_PASS_MAX_DETAIL_CHARS = 400;
/** Detail parts kept per row. */
const MAX_DETAIL_PARTS = 12;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function runsHistorySampleRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: runsHistorySampleRunsDir()). */
export function runsHistorySamplePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? runsHistorySampleRunsDir(), RUNS_HISTORY_SAMPLE_PASS_JOURNAL_RELATIVE);
}

/**
 * What one completed pass observed, captured by the daemon caller.
 * `wrote` is sampleIfDue's verdict; the three source states and the
 * sample tallies are present only when a sample actually ran — a
 * 'not due' pass measured nothing and carries none of them.
 */
export interface RunsHistorySamplePassEvidence {
  /** sampleIfDue's verdict: true = a RunsSample was appended to the journal. */
  wrote: boolean;
  /** readFleetRunsDirState.sourceState ('healthy' | 'missing' | 'degraded') captured through the read seam. */
  dirState?: string | null;
  /** FleetRunsDirState.sources.status — the one source behind the sample's lanes and paused fields. */
  statusSource?: string | null;
  /** listLiveWorkers.sourceState ('healthy' | 'unavailable') — the source behind workers/leaders. */
  workersState?: string | null;
  /** The appended sample's recorded lane count (null only when the sample itself was not captured). */
  lanes?: number | null;
  /** The appended sample's paused reading — true/false/null exactly as recorded. */
  paused?: boolean | null;
  /** The appended sample's workers count — null when the process read was unavailable. */
  workers?: number | null;
  /** The appended sample's leaders count — null when the process read was unavailable. */
  leaders?: number | null;
}

/**
 * Classify one completed pass into bounded adverse signals. A pass
 * that sampled nothing ('not due') is a designed absence and emits
 * none; a sampled pass signals on the captured source states in
 * dir-status-workers order so the same pass always yields the same
 * row. dirState 'missing' suppresses the status cells — every source
 * reports 'missing' by construction when no runs dir exists, so a
 * status 'missing' there is the designed absence, not evidence.
 */
function classifyPass(evidence: RunsHistorySamplePassEvidence): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= RUNS_HISTORY_SAMPLE_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (!evidence.wrote) return signals;
  const dirState = typeof evidence.dirState === 'string' ? evidence.dirState : null;
  if (dirState === null) {
    signal('src-dir-unreported');
  } else if (dirState !== 'missing') {
    const status = typeof evidence.statusSource === 'string' ? evidence.statusSource : null;
    if (status === 'missing') signal('src-status-missing');
    else if (status === 'degraded') signal('src-status-degraded');
    else if (status !== 'healthy') signal('src-status-unreported');
  }
  const workers = typeof evidence.workersState === 'string' ? evidence.workersState : null;
  if (workers === 'unavailable') signal('src-workers-unavailable');
  else if (workers === null) signal('src-workers-unreported');
  return signals;
}

/** Compact recorded-evidence suffix shared by every pass row's detail. */
function tallyDetail(evidence: RunsHistorySamplePassEvidence): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['verdict', evidence.wrote ? 'sampled' : 'not-due'],
    ['lanes', evidence.lanes],
    ['paused', evidence.paused],
    ['workers', evidence.workers],
    ['leaders', evidence.leaders],
    ['dir', evidence.dirState ?? 'unreported'],
    ['status', evidence.statusSource ?? 'unreported'],
    ['wstate', evidence.workersState ?? 'unreported'],
  ];
  return parts
    .filter(([, value]) => value !== undefined)
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/** One journaled pass row — the contract runs-history-sample-pass-backlog.ts validates. */
export interface RunsHistorySamplePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that threw before reporting. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(signals: readonly string[]): 'ok' | 'degraded' {
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendRunsHistorySampleRow(
  row: RunsHistorySamplePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? runsHistorySamplePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed runs-history-sample pass. A sampled
 * pass over healthy sources journals a clean heartbeat row; a 'not
 * due' pass — a sample landed inside the sampler's own throttle —
 * journals a clean designed-absence row, the strongest liveness
 * proof the pass can record.
 */
export function appendRunsHistorySamplePass(
  evidence: RunsHistorySamplePassEvidence,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(evidence);
  appendRunsHistorySampleRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(signals),
    signals,
    detail: scrubSecrets(tallyDetail(evidence)).slice(0, RUNS_HISTORY_SAMPLE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load, a sampler throw or a deadline
 * failure inside the tick wrapper). `detail` is the caller's scrubbed
 * error text; the pass never measured anything, so the row carries
 * no tallies — unknown is never zeroed.
 */
export function appendRunsHistorySamplePassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendRunsHistorySampleRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail.slice(0, MAX_ERROR_DETAIL_CHARS)).slice(0, RUNS_HISTORY_SAMPLE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
