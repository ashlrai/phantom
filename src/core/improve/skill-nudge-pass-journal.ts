/**
 * skill-nudge-pass-journal.ts — per-pass journal of the daemon's
 * learned-skill candidate fold.
 *
 * The daemon's `skill-nudge` off-tick job (src/core/daemon/loop.ts)
 * runs syncSkillNudgesFromJobsLedger (src/core/fleet/skill-nudge.ts)
 * on the self-improvement cadence — every twentieth maintenance tick
 * while selfImprove is armed — which folds the tail of the fleet jobs
 * ledger (metrics/jobs.jsonl) plus the synthesized termination rows
 * the runs-root dispatch event log, the stray-stop reaper's
 * job-stops ledger and the ghost-close stuck-jobs ledger carry into
 * candidate shadow skill cards — the only scheduled producer feeding
 * the card ledger's candidate drafts while the verified pipeline
 * stays dormant. Its result — {state, jobsPath, truncated, folded,
 * candidates} — was returned to the tick wrapper and dropped except
 * for the ok/error bit the tick ledger records: a pass whose jobs
 * ledger went missing or unreadable, whose three termination journals
 * went dark (each folded as the same null a healthy empty one gave),
 * or whose fold found zero job facts looked identical to a healthy
 * pass with nothing new to draft — and a pass that threw before
 * reporting was settled onto the tick ledger with no durable trace
 * at all.
 *
 * SkillNudgeSyncResult now carries per-source read states
 * (SkillNudgeSyncResult.sources, the shared LedgerTailState
 * vocabulary) and this journal records them: a 'missing' jobs ledger
 * and a genuinely idle fleet are different rows.
 *
 * appendSkillNudgePass closes it the way the sibling pass journals
 * do: EVERY completed pass appends one bounded {v:1, at, state,
 * signals[], detail} row to <runsDir>/metrics/improve-skill-nudge.jsonl
 * — the runs-dir journal layout every sibling feed reads (default
 * $ASHLR_RUNS_DIR else ~/.ashlr-runs, the discoveryRunsDir
 * resolution). Healthy passes write rows too (signals: []): the
 * journal doubles as the pass's heartbeat, and
 * skill-nudge-pass-backlog.ts folds the recurring adverse signals
 * into discoverBacklog.
 *
 * Signal vocabulary (classified here, once, against the sync's own
 * result fields — the only place that parses them):
 *  - 'pass-error'          — the pass reported state:'error' (a call
 *                            threw inside the sync) or threw before
 *                            reporting (appendSkillNudgePassError):
 *                            tallies stay inside detail only —
 *                            unknown, never zeroed.
 *  - 'src-jobs-<state>'    — the jobs ledger's read state is not
 *                            'read', where <state> is 'missing' |
 *                            'unreadable' | 'not-file' | 'too-large'.
 *                            Every non-'read' state signals: on a
 *                            fleet with self-improvement armed the
 *                            job only launches on the cadence, so a
 *                            missing jobs ledger is dark evidence,
 *                            not a designed gap — the same call the
 *                            learn-propose journal makes for its
 *                            primary sources.
 *  - 'src-<name>-<state>'  — one per termination-journal source
 *                            (dispatchEvents, jobStops, stuckJobs)
 *                            whose reported read state is
 *                            'unreadable' or 'not-file'. 'missing'
 *                            stays detail-only: each channel may
 *                            legitimately have no evidence yet — the
 *                            reaper never fired, dispatchd never
 *                            wrote a verdict — while a present-but-
 *                            broken file is never a designed
 *                            absence.
 *  - 'empty-fold'          — state:'read' with folded:0 while every
 *                            termination source reported 'read' or
 *                            'missing': the fold ran to completion
 *                            over readable ledgers and still found
 *                            zero job facts in the retained tail —
 *                            either the fleet is genuinely idle or
 *                            the ledger dialect drifted past what
 *                            skillNudgeJobsFromLedger recognizes,
 *                            and the tallies alone cannot tell those
 *                            apart. A termination source in an
 *                            adverse state suppresses it — hidden
 *                            kill/ghost evidence could explain the
 *                            zero — and a pass that never reached
 *                            the fold (no sources reported) stays
 *                            silent: unknown is not an empty fold.
 *
 * Designed absences emit NO signal: a 'missing' termination journal
 * (above), a truncated 'read' (the bounded tail clipping older bytes
 * is normal on a busy fleet — the window is what matters, and the
 * detail line marks the truncation), a zero `candidates` count (the
 * drafting bar — three recurring failures or a retry/recut on a
 * qualifying merge — legitimately produces nothing most passes), and
 * a pass over a fleet with self-improvement off — the job simply
 * does not launch, which is expected silence, not evidence.
 *
 * Honesty rules: the row records only what the pass reported —
 * signals derive from the result's own fields, detail is the pass's
 * own tallies plus the per-source read states formatted compactly
 * (scrubbed, bounded), and nothing is inferred. A state:'error'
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
import {
  SKILL_NUDGE_SOURCE_NAMES,
  type SkillNudgeSourceName,
  type SkillNudgeSourceRead,
} from '../fleet/skill-nudge-sources.js';
import type { SkillNudgeSyncResult } from '../fleet/skill-nudge.js';

/** Journal path relative to the runs dir: metrics/improve-skill-nudge.jsonl. */
export const SKILL_NUDGE_PASS_JOURNAL_RELATIVE = join('metrics', 'improve-skill-nudge.jsonl');
/** Signal keys kept per row; the vocabulary is bounded by the source count plus the pass-level keys. */
export const SKILL_NUDGE_PASS_MAX_SIGNALS = 8;
/** Per-signal character bound; signal keys are module constants plus bounded source names. */
const MAX_SIGNAL_CHARS = 96;
/** Detail bound after scrubbing — a compact tally line, never a payload. */
export const SKILL_NUDGE_PASS_MAX_DETAIL_CHARS = 400;
/** The three termination journals: their 'missing' state is a designed absence, their adverse states signal. */
const TERMINATION_SOURCES: readonly SkillNudgeSourceName[] = ['dispatchEvents', 'jobStops', 'stuckJobs'];
/** Termination-source states that suppress the empty-fold verdict — hidden kill/ghost evidence could explain the zero. */
const DARK_TERMINATION_STATES: ReadonlySet<string> = new Set(['unreadable', 'not-file']);

const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;

/**
 * The runs dir pass journals live under: $ASHLR_RUNS_DIR when set and
 * non-empty (an empty value is unset, never a cwd-relative path), else
 * ~/.ashlr-runs — the same resolution the sibling feeds apply.
 */
export function skillNudgeRunsDir(): string {
  const env = process.env['ASHLR_RUNS_DIR'];
  return env !== undefined && env !== '' ? env : join(homedir(), '.ashlr-runs');
}

/** Absolute journal path for a runs dir (default: skillNudgeRunsDir()). */
export function skillNudgePassJournalPath(runsDir?: string): string {
  return join(runsDir ?? skillNudgeRunsDir(), SKILL_NUDGE_PASS_JOURNAL_RELATIVE);
}

/**
 * Classify one completed pass into bounded adverse signals. Pass-level
 * failure leads, then the jobs ledger's own state (the sync's `state`
 * field IS the jobs-ledger health), then the termination sources in
 * SKILL_NUDGE_SOURCE_NAMES order so the same pass always yields the
 * same row, then the empty-fold verdict last — it is only meaningful
 * once every source reported.
 */
function classifyPass(result: SkillNudgeSyncResult): string[] {
  const signals: string[] = [];
  const seen = new Set<string>();
  const signal = (key: string): void => {
    if (signals.length >= SKILL_NUDGE_PASS_MAX_SIGNALS || seen.has(key)) return;
    seen.add(key);
    signals.push(key.slice(0, MAX_SIGNAL_CHARS));
  };
  if (result.state === 'error') {
    signal('pass-error');
  } else if (result.state !== 'read') {
    // The jobs ledger is the fold's primary and only always-read
    // source: every non-'read' state — 'missing' included — is dark
    // evidence on a fleet whose self-improvement cadence launched
    // this pass at all.
    signal(`src-jobs-${result.state}`);
  }
  const sources = result.sources;
  if (sources !== undefined) {
    for (const name of TERMINATION_SOURCES) {
      const read = sources[name];
      if (read === undefined || read.state === 'read' || read.state === 'missing') continue;
      if (DARK_TERMINATION_STATES.has(read.state)) signal(`src-${name}-${read.state}`);
    }
  }
  // The empty-fold verdict needs the fold's own completeness evidence:
  // the jobs ledger read 'read' (implied by state:'read', re-checked
  // against the reported source), every termination source answered
  // 'read' or the designed-absence 'missing' — never an adverse state
  // that could hide synthesized rows — and the fold still found zero
  // job facts in the retained tail: a genuine empty window or a
  // dialect the fold no longer recognizes, which the tallies cannot
  // tell apart. A pass that never reached the fold (no sources
  // reported) stays silent — unknown is not an empty fold.
  if (result.state === 'read' && result.folded === 0 && sources !== undefined
      && sources.jobs?.state === 'read'
      && TERMINATION_SOURCES.every((name) => {
        const state = sources[name]?.state;
        return state === 'read' || state === 'missing';
      })) {
    signal('empty-fold');
  }
  return signals;
}

/** Compact recorded-tally suffix shared by every pass row's detail. */
function tallyDetail(result: SkillNudgeSyncResult): string {
  const parts: Array<readonly [string, number | string | boolean | null | undefined]> = [
    ['state', result.state],
    ['folded', result.folded],
    ['candidates', result.candidates],
    ['truncated', result.truncated],
  ];
  return parts
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, 8)
    .map(([key, value]) => `${key}=${value}`)
    .join(' ');
}

/**
 * Compact per-source read-state suffix: `src=jobs:read dispatchEvents:read
 * ...` with a `+T` marker on truncated tails, or `src=unreported` when the
 * pass never reached the fold. Absent keys inside a reported map stay
 * 'unreported' per source — unknown is never a guessed 'read'.
 */
function sourceDetail(result: SkillNudgeSyncResult): string {
  const sources = result.sources;
  if (sources === undefined) return 'src=unreported';
  const parts = SKILL_NUDGE_SOURCE_NAMES.map((name) => {
    const read = sources[name] as SkillNudgeSourceRead | undefined;
    if (read === undefined) return `${name}:unreported`;
    return `${name}:${read.state}${read.truncated ? '+T' : ''}`;
  });
  return `src=${parts.join(' ')}`;
}

/** One journaled pass row — the contract skill-nudge-pass-backlog.ts validates. */
export interface SkillNudgePassJournalRow {
  v: 1;
  at: string;
  /** Pass outcome; 'error' marks a pass that reported or threw a failure. */
  state: 'ok' | 'degraded' | 'error';
  /** Adverse signal keys; empty on a fully healthy or designed-absence pass. */
  signals: string[];
  /** Scrubbed compact summary; '' when the pass carried no detail. */
  detail: string;
}

function stateFor(result: SkillNudgeSyncResult, signals: readonly string[]): 'ok' | 'degraded' | 'error' {
  if (result.state === 'error') return 'error';
  return signals.length === 0 ? 'ok' : 'degraded';
}

function appendSkillNudgeRow(
  row: SkillNudgePassJournalRow,
  opts: { now?: Date; runsDir?: string; journalPath?: string },
): void {
  const path = opts.journalPath ?? skillNudgePassJournalPath(opts.runsDir);
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | NO_FOLLOW, 0o600);
  try {
    appendFileSync(fd, `${JSON.stringify(row)}\n`, 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * Append one row for a completed skill-nudge pass
 * (syncSkillNudgesFromJobsLedger). A pass over an armed fleet with
 * every ledger read and a non-empty fold journals a clean heartbeat
 * row — the row records what the pass saw and a designed absence (a
 * missing termination journal, a quiet drafting window) is not
 * adverse evidence.
 */
export function appendSkillNudgePass(
  result: SkillNudgeSyncResult,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  const signals = classifyPass(result);
  // A reported 'error' zeroed its tallies — they are untrusted and
  // never print as measured; the bounded error text is the detail.
  const detail = result.state === 'error'
    ? [`error=${result.error ?? 'skill-nudge sync failed'}`]
    : [tallyDetail(result), sourceDetail(result)];
  appendSkillNudgeRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: stateFor(result, signals),
    signals,
    detail: scrubSecrets(detail.filter((part) => part !== '').join('; ')).slice(0, SKILL_NUDGE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}

/**
 * Append one row for a pass that threw before reporting — the daemon
 * job's catch path (a module load or deadline failure inside the tick
 * wrapper). `detail` is the caller's scrubbed error text; the pass
 * never measured anything, so the row carries no tallies — unknown is
 * never zeroed.
 */
export function appendSkillNudgePassError(
  detail: string,
  opts: { now?: Date; runsDir?: string; journalPath?: string } = {},
): void {
  appendSkillNudgeRow({
    v: 1,
    at: (opts.now ?? new Date()).toISOString(),
    state: 'error',
    signals: ['pass-error'],
    detail: scrubSecrets(detail).slice(0, SKILL_NUDGE_PASS_MAX_DETAIL_CHARS),
  }, opts);
}
