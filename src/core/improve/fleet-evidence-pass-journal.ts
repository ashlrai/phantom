/**
 * fleet-evidence-pass-journal.ts — per-pass journal of the daemon's
 * jobs-ledger finish-evidence syncs.
 *
 * Two off-tick jobs on the self-improvement cadence (every twentieth
 * maintenance tick while selfImprove is armed, launched together in
 * src/core/daemon/loop.ts) fold the same jobs-ledger tail's
 * current-attempt finishes plus worker-log and .base.meta evidence into
 * the fleet evidence ledgers every empty-job and routing consumer
 * reads:
 *
 *  - `empty-tag-sync` (src/core/fleet/empty-tag-sync.ts)
 *                     windowed empty finishes → job.empty-tag.v1 rows in
 *                     metrics/empty-tags.jsonl plus the dupcheck outcome
 *                     rows — the per-job WHY tags `phm jobs empty`, the
 *                     dupcheck gate, learn-propose's failure clusters
 *                     and the router outcome fold join.
 *  - `model-cap-sync`  (src/core/fleet/model-cap-sync.ts)
 *                     windowed finishes' worker-log cap detections and
 *                     explicit-success clears → metrics/model-caps.json —
 *                     the per-model usage-cap marks `phm pools` lists as
 *                     cappedModels and pickModel falls back on.
 *
 * Each sync's whole verdict — {state, jobsPath, truncated, candidates,
 * deferred, write tallies} plus the secondary ledger's own read state —
 * was returned to the tick wrapper and dropped except for the ok/error
 * bit the tick ledger records: a pass whose jobs ledger went missing or
 * unreadable looked like a designed quiet window, and worse, BOTH syncs
 * gate their whole pass on a secondary ledger they can only skip —
 * an unreadable or non-file empty-tags.jsonl stops ALL tag and
 * dupcheck-outcome recording (first-write-wins dedup cannot be trusted
 * without the seen-set) and an unreadable model-caps.json stops ALL cap
 * refresh (a blind read-modify-write could drop live marks) — while the
 * result's state stayed 'read' and the phase recorded ok. The pass
 * reported the degraded gate in tagsState/capsState and the tick
 * wrapper threw it away.
 *
 * appendFleetEvidencePass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-<job>.jsonl — one
 * journal per sync so each pass keeps its own heartbeat — and
 * appendFleetEvidencePassError journals a pass that threw before
 * reporting. fleet-evidence-pass-backlog.ts folds the recurring adverse
 * signals into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against each sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'        — the pass reported state:'error' (a call
 *                          threw inside the sync — recordEmptyTags,
 *                          recordDupcheckOutcomes or writeModelCaps —
 *                          or an unexpected failure; the bounded
 *                          result.error text rides detail) or threw
 *                          before reporting (appendFleetEvidencePassError).
 *                          A reported error's zeroed tallies are
 *                          untrusted and never printed as measured.
 *  - 'src-jobs-<state>'  — the jobs ledger's read state is not 'read',
 *                          where <state> is 'missing' | 'unreadable' |
 *                          'not-file' | 'too-large'. Every non-'read'
 *                          state signals: the sync's own `state` field
 *                          IS the jobs-ledger health, and on a fleet
 *                          with self-improvement armed the job only
 *                          launches on the cadence, so a missing jobs
 *                          ledger is dark evidence, not a designed gap —
 *                          the same call the skill-nudge and
 *                          learn-propose journals make for their
 *                          primary sources.
 *  - 'src-tags-<state>'  — empty-tag-sync only: the empty-tags ledger's
 *                          read state is 'unreadable', 'not-file' or
 *                          'too-large'. The ledger gates the whole
 *                          pass, so this is the signature of empty-job
 *                          evidence capture silently stopped while the
 *                          phase recorded ok. 'missing' stays
 *                          detail-only: no tags recorded yet is the
 *                          clean first-run ledger.
 *  - 'src-caps-<state>'  — model-cap-sync only: the model-caps
 *                          ledger's read state is 'unreadable',
 *                          'not-file' or 'too-large' — same gated-pass
 *                          signature for the cap marks pickModel
 *                          honors. 'missing' stays detail-only: no
 *                          caps recorded yet is the clean first-run
 *                          ledger (ENOENT reads as the empty ledger).
 *
 * Designed absences emit NO signal: 'missing' on either secondary
 * ledger (above), 'not-read' on the secondary state (the pass never
 * reached it — the jobs ledger already failed, or the pass aborted
 * before the read; the daemon caller skips journaling aborted passes
 * entirely), a truncated 'read' (the bounded tail clipping older bytes
 * is normal on a busy fleet — the window is what matters, and the
 * detail line marks the truncation), 'deferred' tallies past the
 * per-pass classify/read caps (bounded loss that drains on later
 * syncs — the tool-telemetry 'capped' precedent), zero 'candidates'
 * (a fleet with no empty finishes or no finishes in the 72 h window
 * is a designed quiet state, not dialect drift — unlike the
 * jobs-fact folds there is no "should have found something" floor),
 * and a pass over a fleet with self-improvement off — the job simply
 * does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the per-source read states formatted compactly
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
import type { EmptyTagSyncResult } from '../fleet/empty-tag-sync.js';
import type { ModelCapSyncResult } from '../fleet/model-cap-sync.js';

/** The two sync job names — also the improve-<name>.jsonl journal suffix. */
export type FleetEvidenceSyncName = 'empty-tag-sync' | 'model-cap-sync';

export const FLEET_EVIDENCE_SYNC_NAMES: readonly FleetEvidenceSyncName[] = [
  'empty-tag-sync',
  'model-cap-sync',
];

/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const FLEET_EVIDENCE_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const FLEET_EVIDENCE_PASS_MAX_DETAIL_CHARS = 400;
/** Tally parts kept per detail line. */
const MAX_DETAIL_PARTS = 16;
/** Error text kept inside an error row's detail before the shared scrub/bound. */
const MAX_ERROR_DETAIL_CHARS = 200;

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/** Pass states that mean the sync itself failed — every other non-'read' state is ledger evidence, classified per source. */
const ERROR_STATES: ReadonlySet<string> = new Set(['error']);
/** Source read states that always signal: a present-but-broken or over-bound file is never a designed absence. */
const ADVERSE_SOURCE_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file', 'not-dir', 'too-large']);

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function fleetEvidenceRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Journal path relative to the runs dir for one sync: metrics/improve-<job>.jsonl. */
export function fleetEvidencePassJournalRelative(name: FleetEvidenceSyncName): string {
  return join('metrics', `improve-${name}.jsonl`);
}

/** Absolute journal path for one sync (default runs dir: fleetEvidenceRunsDir()). */
export function fleetEvidencePassJournalPath(name: FleetEvidenceSyncName, runsDir?: string): string {
  return join(runsDir ?? fleetEvidenceRunsDir(), fleetEvidencePassJournalRelative(name));
}

// ---------------------------------------------------------------------------
// Normalized pass view — each typed append extracts this from its sync's
// result, then the shared classifier turns it into signals + detail.
// ---------------------------------------------------------------------------

interface SourceCell {
  /** Ledger name used in the src-<name>-<state> signal. */
  name: string;
  /** Reported read state; undefined/'read'/'not-read' are never adverse. */
  state: string | undefined;
  /**
   * Whether 'missing' signals for this source. True only for the jobs
   * ledger — the fleet's primary outcome evidence, which must exist on
   * an armed fleet. The secondary ledgers leave 'missing' as a designed
   * absence (no tags or caps recorded yet).
   */
  missingAdverse: boolean;
}

interface FleetEvidencePassView {
  /** The sync's own state string — 'error' classifies pass-error. */
  state: string;
  sources: readonly SourceCell[];
  /** Bounded failure text the sync carried on a reported 'error'; absent otherwise. */
  error?: string;
  /** Detail tally pairs [label, value] in display order. */
  tallies: ReadonlyArray<readonly [string, number | string | boolean | undefined]>;
}

/**
 * Classify one normalized pass into bounded adverse signals. Pass-level
 * failure leads, then source cells in declaration order so the same
 * pass always yields the same row.
 */
function classifyPass(view: FleetEvidencePassView): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= FLEET_EVIDENCE_PASS_MAX_SIGNALS || seen.has(key)) return;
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
  return signals;
}

/** Compact source-state suffix: `src=jobs:read tags:read` — 'unreported' when a cell carried no state. */
function sourceDetail(view: FleetEvidencePassView): string {
  if (view.sources.length === 0) return '';
  const parts = view.sources.map((cell) => `${cell.name}:${cell.state ?? 'unreported'}`);
  return `src=${parts.join(' ')}`;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(view: FleetEvidencePassView): string {
  const parts = view.tallies
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, MAX_DETAIL_PARTS)
    .map(([key, value]) => `${key}=${value}`);
  return parts.join(' ');
}

/** One journaled pass row — the contract fleet-evidence-pass-backlog.ts validates. */
export interface FleetEvidencePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(view: FleetEvidencePassView, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (ERROR_STATES.has(view.state)) return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendFleetEvidenceRow(
  name: FleetEvidenceSyncName,
  row: FleetEvidencePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? fleetEvidencePassJournalPath(name, opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function appendPass(name: FleetEvidenceSyncName, view: FleetEvidencePassView, opts: { now?: Date; runsDir?: string; journalPath?: string }): void {
  const signals = classifyPass(view);
  // A reported error's tallies are untrusted — the bounded error text
  // the sync carried is the detail, never the zeroed counts.
  const detail = ERROR_STATES.has(view.state)
    ? [`error=${(view.error ?? 'sync reported state:error').slice(0, MAX_ERROR_DETAIL_CHARS)}`]
    : [tallyDetail(view), sourceDetail(view)];
  appendFleetEvidenceRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(view, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, FLEET_EVIDENCE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

// ---------------------------------------------------------------------------
// Per-sync views — field names are each sync's own result contract.
// ---------------------------------------------------------------------------

/**
 * empty-tag-sync: jobs.jsonl windowed empty finishes → empty-tags.jsonl
 * job.empty-tag.v1 rows + dupcheck outcome rows. The sync's `state`
 * field IS the jobs-ledger health; `tagsState` is the secondary
 * ledger's read state ('not-read' when the pass never reached it —
 * jobs failure or an aborted pass the caller never journals).
 */
export function appendEmptyTagSyncPass(result: EmptyTagSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('empty-tag-sync', {
    state: result.state,
    sources: [
      { name: 'jobs', state: result.state, missingAdverse: true },
      { name: 'tags', state: result.tagsState, missingAdverse: false },
    ],
    error: result.error,
    tallies: [
      ['candidates', result.candidates],
      ['alreadyTagged', result.alreadyTagged],
      ['classified', result.classified],
      ['deferred', result.deferred],
      ['recorded', result.recorded],
      ['dupcheck', result.dupcheckOutcomes],
      ['trunc', result.truncated],
    ],
  }, opts);
}

/**
 * model-cap-sync: jobs.jsonl windowed finishes + worker-log/.base.meta
 * evidence → model-caps.json cap marks and success clears. Same
 * dialect: `state` is the jobs-ledger health, `capsState` the
 * model-caps document's read state.
 */
export function appendModelCapSyncPass(result: ModelCapSyncResult, opts: { now?: Date; runsDir?: string; journalPath?: string } = {}): void {
  appendPass('model-cap-sync', {
    state: result.state,
    sources: [
      { name: 'jobs', state: result.state, missingAdverse: true },
      { name: 'caps', state: result.capsState, missingAdverse: false },
    ],
    error: result.error,
    tallies: [
      ['candidates', result.candidates],
      ['processed', result.processed],
      ['deferred', result.deferred],
      ['capsFound', result.capsFound],
      ['marksWritten', result.marksWritten],
      ['clears', result.clearsApplied],
      ['wrote', result.wrote],
      ['trunc', result.truncated],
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
export function appendFleetEvidencePassError(
  name: FleetEvidenceSyncName,
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendFleetEvidenceRow(name, {
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, FLEET_EVIDENCE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
