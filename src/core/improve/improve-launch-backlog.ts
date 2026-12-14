/**
 * Improve launch pass journal → self-improvement backlog items.
 *
 * WHY THIS FEED. The cloud scheduler's improve job ends in ONE
 * scheduled producer — runSelfImprove
 * (src/core/cloud/service.ts) — that turns backlog items into cloud
 * sessions on the hourly tick (CLOUD_IMPROVE_EVERY_MS in
 * src/core/cloud/cloud-api.ts). Its result is a {launched, skipped}
 * pair whose skipped entries each carry a plain-language reason and,
 * since this change, the launch verdict's typed failure code plus a
 * satisfied flag. Until improve-launch-pass-journal.ts the scheduler
 * returned the response to the tick wrapper and dropped it: the only
 * trace of a pick was the tick's once-per-distinct-error stderr line
 * on a THROW. A pick that kept refusing every item — a missing or
 * signed-out seat, cloud sessions disabled on the account, a
 * provider-side limit, a checkout that never prepares, launches that
 * time out or parse nothing, or an uncoded validation refusal —
 * looked identical to a healthy idle one, and a permanently-refused
 * or starved self-improvement lane left no durable record anywhere.
 *
 * appendImproveLaunchPass now writes one bounded {v:1, at, state,
 * signals[], detail, launched, skipped} row per completed pick to
 * <runsDir>/metrics/improve-launch-passes.jsonl — healthy picks
 * included, so the journal doubles as the pick's heartbeat — and
 * 'pass-error' rows for picks that threw.
 * improveLaunchBacklogItems folds that journal into discoverBacklog.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first pick; an unreadable or non-file
 *    one yields the degraded-source item alone rather than folding
 *    partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable
 *    `at`, a known state, a signals array of bounded non-empty
 *    strings, and bounded detail/launched/skipped fields. Malformed
 *    lines are counted, never guessed; rows outside the window
 *    contribute nothing to signal cells.
 *  - Recurring means recorded across days AND still current: a
 *    signal cell emits only at IMPROVE_LAUNCH_MIN_PASSES adverse rows
 *    inside the window AND IMPROVE_LAUNCH_MIN_DAYS distinct UTC days,
 *    only while the signal's last sighting sits inside the
 *    IMPROVE_LAUNCH_SIGNAL_RECENT_HOURS recency bound, and only while
 *    no signal-free pick has landed after that sighting — a
 *    condition the pick has since recovered from never queues a
 *    session, and rotating failure modes each stay reportable while
 *    they keep occurring. A thrown pick journals 'pass-error' and
 *    its tallies stay null — unknown, never zeroed.
 *  - Stalled means silent: the pick runs once per hourly scheduler
 *    tick, so a pick whose newest row is older than
 *    IMPROVE_LAUNCH_STALE_HOURS has stopped completing — the stall
 *    item emits, and only while no unattended hold is active (the
 *    deliberate-silence gate mirrors the scheduler's own: a held
 *    improve job produces no rows by design, which is expected
 *    silence, not a stall). The self-improvement budget gate does
 *    NOT apply: the improve job runs and journals its pick even with
 *    self-improvement off — the budget only turns the launches into
 *    designed 'budget' refusals, which journal clean.
 *  - Fleet machinery only: the journal describes this install's
 *    scheduler, which maintains this repository's self-improvement
 *    lane — items emit only when the backlog target's repository name
 *    is 'phantom', the same last-segment rule the sibling feeds
 *    apply. Dedup is downstream: the item id hashes the signal key,
 *    never the counts or timestamps, so a refresh re-derives the same
 *    id and appendUserBacklogItems adds only what is new; a pick
 *    that recovers simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE,
  IMPROVE_LAUNCH_PASS_MAX_DETAIL_CHARS,
  IMPROVE_LAUNCH_PASS_MAX_SIGNALS,
} from './improve-launch-pass-journal.js';
import { unattendedHoldGate } from './discovery-cadence-backlog.js';

/** Items one call may emit; the signal space is bounded by the writer's vocabulary. */
export const IMPROVE_LAUNCH_BACKLOG_MAX_ITEMS = 10;
const IMPROVE_LAUNCH_ITEM_HARD_MAX = 24;
/** A signal cell emits only at this many adverse rows inside the window... */
export const IMPROVE_LAUNCH_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const IMPROVE_LAUNCH_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const IMPROVE_LAUNCH_WINDOW_HOURS = 168;
/**
 * A pick whose newest row is older than this has stopped completing —
 * the pick runs once per hourly scheduler tick, so six hours sits well
 * past the healthy bound while still catching a dead job inside one
 * working day.
 */
export const IMPROVE_LAUNCH_STALE_HOURS = 6;
/**
 * A signal cell's last adverse row must sit inside this recency bound
 * to emit — "still occurring recently", not merely recurring somewhere
 * in the window. A signal that stopped while the pick kept failing
 * differently (or recovered) ages out of currency within a day instead
 * of queueing work for the whole 7-day window; a stalled pick's cells
 * never reach this check at all.
 */
export const IMPROVE_LAUNCH_SIGNAL_RECENT_HOURS = 24;
/** Bounded tail read; one hourly row a tick keeps months inside this. */
const IMPROVE_LAUNCH_TAIL_BYTES = 512 * 1024;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: the journal is this install's machinery. */
const FLEET_REPO_NAME = 'phantom';
/** Longest signal key kept as a cell identity. */
const MAX_SIGNAL_CHARS = 80;
/** Example detail lines quoted per cell inside one prompt. */
const MAX_EXAMPLE_DETAILS = 2;
/** Per-example character bound after scrubbing. */
const MAX_EXAMPLE_CHARS = 160;
/** Clock skew tolerated for rows timestamped just past the read instant. */
const IMPROVE_LAUNCH_FUTURE_SKEW_MS = 60_000;

const PICK_STATES: ReadonlySet<string> = new Set(['ok', 'degraded', 'error']);

/** Human-facing names for the launch verdict codes, used across titles and prompts. */
const CODE_LABELS: Record<string, string> = {
  'seat-unavailable': 'the seat gate — the Claude seat launcher is missing or not a native profile',
  'auth': 'seat authentication — the Claude seat is not signed in with a Claude.ai account',
  'not-enabled': 'account entitlement — Claude Code cloud sessions are not enabled for the account',
  'rate-limited': 'provider refusal — the account is out of credits or hit a usage limit',
  'no-remote': 'the checkout — no usable GitHub origin or the branch is not pushed',
  'checkout-failed': 'checkout preparation — the isolated checkout could not be prepared',
  'timeout': 'the launch timeout — the CLI produced no session in time',
  'unparsed': 'launch output — the CLI exited without a recognisable session',
  'unknown': 'an unclassified launch failure',
};

export interface ImproveLaunchItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/improve-launch-passes.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'improve-launch-passes.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default IMPROVE_LAUNCH_WINDOW_HOURS). */
  windowHours?: number;
  /** Staleness bound in hours for the stall item (default IMPROVE_LAUNCH_STALE_HOURS). */
  staleHours?: number;
  /** Most items one call emits (default IMPROVE_LAUNCH_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window and staleness (default: now). */
  now?: Date;
  /** Unattended-hold gate for the stall item (default: the shared scheduler gate). */
  held?: () => boolean | Promise<boolean>;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one pick row exactly as the journal's append functions write it
// ---------------------------------------------------------------------------

/** One projected pick row: the journal's {v:1, at, state, signals[], detail, launched, skipped} flattened for the fold. */
export interface ImproveLaunchPassRow {
  atMs: number;
  state: 'ok' | 'degraded' | 'error';
  signals: string[];
  /** The pick's own compact tally line, when the writer recorded one. */
  detail: string | null;
  /** Recorded tallies — null when the writer left them unknown (error rows). */
  launched: number | null;
  skipped: number | null;
}

/**
 * Structural validation of one persisted pick row against the writer's
 * contract: v:1, a parseable `at`, a known state, a signals array of
 * bounded non-empty strings, optional bounded detail, and
 * launched/skipped finite-number-or-null. Returns null for a corrupted
 * or foreign row so the caller counts it skipped rather than let
 * damaged evidence masquerade as a real pick. The fold re-checks the
 * same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): ImproveLaunchPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const state = row['state'];
  if (typeof state !== 'string' || !PICK_STATES.has(state)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length > IMPROVE_LAUNCH_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > IMPROVE_LAUNCH_PASS_MAX_DETAIL_CHARS)) return null;
  const tally = (key: string): number | null => {
    const raw = row[key];
    if (raw === null || raw === undefined) return null;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  };
  return {
    atMs,
    state: state as ImproveLaunchPassRow['state'],
    signals,
    detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null,
    launched: tally('launched'),
    skipped: tally('skipped'),
  };
}

// ---------------------------------------------------------------------------
// Fold — one pass over the journal's retained rows
// ---------------------------------------------------------------------------

interface SignalAccum {
  signal: string;
  /** Adverse rows carrying this signal inside the window. */
  rows: number;
  /** Distinct UTC days the carrying rows span. */
  days: Set<string>;
  /** Prompt-safe example detail lines (scrubbed, bounded). */
  examples: string[];
  firstMs: number | null;
  lastMs: number | null;
}

export interface ImproveLaunchFold {
  /** Per-signal accumulators for in-window rows. */
  cells: Map<string, SignalAccum>;
  /** Whether the pick's newest row outlived the staleness bound. */
  stalled: boolean;
  /** Newest retained row by timestamp — the journal's last word on whether the pick is alive and how it ended. */
  newest: ImproveLaunchPassRow | null;
  /** Newest signal-free ('ok') row — a clean pick newer than a signal's last sighting is recovery evidence. */
  newestClean: ImproveLaunchPassRow | null;
  /** The clock instant the fold ran against — signal recency is measured from it. */
  nowMs: number;
  /** Valid pick rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-signal tallies inside
 * [now-window, now+skew] plus the stall verdict from the newest
 * retained row. Pure: the same rows always yield the same fold, and
 * rows that cannot be placed inside the window are counted, never
 * guessed. The newest row decides both halves: a fresh adverse row
 * keeps its signal cells eligible, a fresh 'ok' row suppresses them
 * (the condition recovered), and a row past the staleness bound emits
 * a stall instead of cells — an old adverse streak is history, not
 * current evidence.
 */
export function foldImproveLaunchPasses(
  rows: readonly ImproveLaunchPassRow[],
  nowMs: number,
  windowMs: number,
  staleMs: number,
): ImproveLaunchFold {
  const fold: ImproveLaunchFold = { cells: new Map(), stalled: false, newest: null, newestClean: null, nowMs, rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + IMPROVE_LAUNCH_FUTURE_SKEW_MS;
  // Newest retained row by timestamp — the journal's last word on
  // whether the pick is alive and how it ended. The writer appends
  // chronologically so file order normally agrees, but a skewed stamp
  // must not make an older pick look newer: max `at` wins, with later
  // file position breaking ties. Rows stamped past now+skew are
  // corrupt or replayed evidence — they can neither prove a pick
  // alive nor mark a recovery, so they never become the newest.
  let newest: ImproveLaunchPassRow | null = null;
  let newestClean: ImproveLaunchPassRow | null = null;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs <= windowEndMs) {
      if (newest === null || row.atMs >= newest.atMs) newest = row;
      if (row.signals.length === 0 && (newestClean === null || row.atMs >= newestClean.atMs)) newestClean = row;
    }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.cells.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.cells.set(signal, accum);
      }
      accum.rows++;
      accum.days.add(day);
      if (example !== null && example !== '' && accum.examples.length < MAX_EXAMPLE_DETAILS && !accum.examples.includes(example)) {
        accum.examples.push(example);
      }
      accum.firstMs = accum.firstMs === null ? row.atMs : Math.min(accum.firstMs, row.atMs);
      accum.lastMs = accum.lastMs === null ? row.atMs : Math.max(accum.lastMs, row.atMs);
    }
  }
  fold.newest = newest;
  fold.newestClean = newestClean;
  // A pick with no retained rows has no evidence at all (it may simply
  // never have run on this install) — a clean empty source, never a
  // guessed stall. A stamp past now+skew can never prove a stall —
  // clock evidence only runs forward honestly.
  if (newest !== null && nowMs - newest.atMs > staleMs && newest.atMs <= nowMs + IMPROVE_LAUNCH_FUTURE_SKEW_MS) {
    fold.stalled = true;
  }
  return fold;
}

/**
 * The cells a fold emits: signals at the recurring bar whose signal
 * was still seen inside the recency bound AND whose evidence chain no
 * clean pick has superseded — "keeps failing", not "failed repeatedly
 * last week" and not "recovered an hour ago". A pick whose newest row
 * outlived the staleness bound emits its stall item instead — its
 * in-window adverse rows are history the stall quotes, not current
 * coverage. Recency is measured from the fold's clock, not the newest
 * row: rotating failure modes (seat-unavailable one pick,
 * checkout-failed the next) each stay reportable while they keep
 * occurring, where a "newest row must carry the signal" rule would
 * let the latest failure mode silence the others; only a signal-free
 * pick landing after the signal's last sighting proves recovery.
 */
export function improveLaunchCells(fold: ImproveLaunchFold): SignalAccum[] {
  if (fold.stalled) return [];
  const recentFloorMs = fold.nowMs - IMPROVE_LAUNCH_SIGNAL_RECENT_HOURS * 3_600_000;
  return [...fold.cells.values()]
    .filter((accum) => {
      if (accum.rows < IMPROVE_LAUNCH_MIN_PASSES || accum.days.size < IMPROVE_LAUNCH_MIN_DAYS) return false;
      if (accum.lastMs === null || accum.lastMs < recentFloorMs) return false;
      const clean = fold.newestClean;
      return clean === null || clean.atMs <= accum.lastMs;
    })
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/improve-launch-passes.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendImproveLaunchPass / appendImproveLaunchPassError in src/core/improve/improve-launch-pass-journal.ts — one {v:1, at, state, signals[], detail, launched, skipped} row per completed launch pick of the cloud scheduler\'s hourly improve job (runSelfImprove in src/core/cloud/service.ts, CLOUD_IMPROVE_EVERY_MS in src/core/cloud/cloud-api.ts). Until the journal existed the pick\'s {launched, skipped} result was returned to the tick wrapper and dropped, so a pick that kept refusing every item looked identical to a healthy idle one.';

const NO_CHANGE = 'If the condition was a bounded incident the later picks recovered from (the newest retained row no longer carries the signal — this feed only emits while it does), Phantom is paused or the kill switch is armed (the deliberate-silence gate — the improve job runs inside the held jobs, so a held plane writes no rows by design), the runs dir moved ($ASHLR_RUNS_DIR resolving differently for the scheduler process than for this read — a moved dir reads as a missing journal, a clean empty source), or repairing the cause needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function signalKindText(signal: string): string {
  if (signal === 'pass-error') return 'the launch pick — the pick threw before reporting a result, so its launched/skipped tallies stayed null';
  if (signal === 'skip:refused') return 'the launch pick — items keep being refused before the launcher (an uncoded refusal: validation, playbook, or a response from an older server)';
  const code = signal.startsWith('skip:') ? signal.slice('skip:'.length) : signal;
  const label = CODE_LABELS[code];
  return label === undefined
    ? `the launch pick — it keeps recording '${signal}'`
    : `the launch pick — launches keep failing at ${label}`;
}

function signalTitle(signal: string): string {
  if (signal === 'pass-error') return 'Self-improve launch pick keeps throwing before reporting';
  if (signal === 'skip:refused') return 'Self-improve launches keep being refused before the launcher';
  const code = signal.startsWith('skip:') ? signal.slice('skip:'.length) : signal;
  const short: Record<string, string> = {
    'seat-unavailable': 'seat unavailable',
    'auth': 'seat auth',
    'not-enabled': 'sessions not enabled',
    'rate-limited': 'provider limit',
    'no-remote': 'no usable remote',
    'checkout-failed': 'checkout prep',
    'timeout': 'launch timeout',
    'unparsed': 'unparsed output',
    'unknown': 'unclassified failure',
  };
  return `Self-improve launches keep failing: ${short[code] ?? code}`.slice(0, MAX_TITLE_CHARS);
}

function signalPrompt(accum: SignalAccum, fold: ImproveLaunchFold, repo: string): string {
  const windowDays = Math.round(IMPROVE_LAUNCH_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's scheduled self-improvement launch pick on ${repo} keeps recording '${accum.signal}' — ${accum.rows} adverse pick row(s) carrying the signal recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, the signal still seen inside the last ${IMPROVE_LAUNCH_SIGNAL_RECENT_HOURS} hours with no clean pick since, so the self-improvement lane is degraded while the scheduler looks healthy.`,
    '',
    `The launch pick (runSelfImprove in src/core/cloud/service.ts) is a total function over the backlog: every skip lands in its {launched, skipped} result with a typed failure code, and until appendImproveLaunchPass journaled each pick the scheduler kept only a once-per-distinct-error stderr line on a throw. '${accum.signal}' is the writer's own classification of those results; ${fold.rows} pick row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'skip:seat-unavailable' check the Claude seat's launcher wiring (readCloudSeatArgv / the native profile); for 'skip:auth'/'skip:not-enabled'/'skip:rate-limited' check the seat's sign-in state and account entitlement from the launcher's own diagnostics; for 'skip:no-remote'/'skip:checkout-failed' reproduce the isolated-checkout preparation for the picked item's repo and base branch; for 'skip:timeout'/'skip:unparsed'/'skip:unknown' find which CLI phase produced no recognisable session; for 'skip:refused' find which pre-launcher validation or playbook resolution keeps refusing (the reason text rides the row's detail line); for 'pass-error' find which phase threw inside the improve job before the pick reported. Budget refusals and satisfied skips are designed absences and never carry a signal — if the streak was a bounded incident that no longer reproduces, the newest retained row carries no '${accum.signal}' and this feed would not have emitted; report no-change only if the journal itself shows recovery. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function stallPrompt(fold: ImproveLaunchFold, repo: string, staleHours: number): string {
  const newest = fold.newest;
  const lines = [
    `Phantom's scheduled self-improvement launch pick on ${repo} has gone quiet: the newest pick row in metrics/improve-launch-passes.jsonl is ${newest === null ? 'unknown' : ageText(fold.nowMs - newest.atMs)} old (${newest === null ? 'unknown' : new Date(newest.atMs).toISOString()}), past the ${staleHours}-hour staleness bound — while this evaluation is itself running inside a discovery pass, so discovery ran yet no pick row has been journaled since.`,
    '',
    `The launch pick journals one row per completed pick — healthy picks included — on the cloud scheduler's hourly improve tick, so a live job's newest row is never more than a few hours old. ${newest !== null && newest.detail !== null ? `The newest row's detail: '${newest.detail}'.` : 'The newest row carried no detail line.'} A missing row means one of the recorded silences: the scheduler job itself stopped ticking, the pick now throws before the journal append (the catch path journals 'pass-error' rows, so a silent gap points earlier — at the job wrapper or an import failure), or the journal write itself is failing (the append is best-effort and swallows fs errors, so a read-only runs dir produces exactly this silence).`,
    '',
    'Check the cloud scheduler\'s improve job (src/core/cloud/cloud-api.ts — the job wraps the revert scan, outside-PR sync, discovery, the outcome-ledger syncs and the launch pick), that $ASHLR_RUNS_DIR resolves to the same runs dir for the scheduler process, that metrics/ is writable, and that the job is not held (unattendedHold — this feed already suppresses the item under a hold, so a live item means no hold was seen). Run the affected suite. ' + NO_CHANGE,
    '',
    EVIDENCE,
  ];
  return lines.join('\n');
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `improve-launch-degraded-${sha(`improve-launch-degraded:${state}`)}`;
  return {
    id,
    title: 'Improve launch pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's improve launch pass journal at metrics/improve-launch-passes.jsonl under the runs dir reads as '${state}' — the per-pick evidence the scheduled launch pick writes can no longer be folded, so a starved or broken self-improvement lane would go dark again exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by the appendImproveLaunchPass functions in src/core/improve/improve-launch-pass-journal.ts inside the cloud scheduler\'s improve job; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no pick has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no launch pick has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'improve-launch',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

interface Emittable {
  id: string;
  title: string;
  prompt: string;
  /** The stall item is the only gated signal — deliberate silence is expected, not a stall. */
  gated: boolean;
}

function signalItem(accum: SignalAccum, fold: ImproveLaunchFold, repo: string): Emittable {
  return {
    id: `improve-launch-${sha(`improve-launch:${accum.signal}`)}`,
    title: signalTitle(accum.signal),
    prompt: signalPrompt(accum, fold, repo),
    gated: false,
  };
}

function stallItem(fold: ImproveLaunchFold, repo: string, staleHours: number): Emittable {
  return {
    id: `improve-launch-stall-${sha('improve-launch-stall')}`,
    title: 'Self-improve launch pick has stopped journaling passes'.slice(0, MAX_TITLE_CHARS),
    prompt: stallPrompt(fold, repo, staleHours),
    gated: true,
  };
}

function toBacklogItem(emittable: Emittable, repo: string): CloudBacklogItem {
  return {
    id: emittable.id,
    title: emittable.title,
    prompt: scrubSecrets(emittable.prompt),
    area: 'improve-launch',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals and a stalled pick in the
 * improve launch pass journal. Total: a missing journal yields no items
 * (no pick has been recorded — a clean empty source), an unreadable or
 * non-file journal yields the degraded-source item alone, and any read
 * or fold failure yields no items rather than throwing into discovery.
 * The stall item additionally requires no unattended hold — deliberate
 * silence is expected, not a stall; the self-improvement budget gate
 * does not apply because the improve job runs and journals its pick
 * even with self-improvement off (budget refusals are designed).
 */
export async function improveLaunchBacklogItems(opts: ImproveLaunchItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, IMPROVE_LAUNCH_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : IMPROVE_LAUNCH_WINDOW_HOURS * 3_600_000;
    const staleMs = (opts.staleHours !== undefined && Number.isFinite(opts.staleHours) && opts.staleHours > 0
      ? opts.staleHours
      : IMPROVE_LAUNCH_STALE_HOURS) * 3_600_000;
    const tail = await readLedgerTail(journalPath, IMPROVE_LAUNCH_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: ImproveLaunchPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldImproveLaunchPasses(rows, nowMs, windowMs, staleMs);
    fold.skippedRows += skippedRows;
    const emittables: Emittable[] = [];
    // The stall first — a pick that stopped completing is the more
    // urgent evidence — then recurring signal cells, worst-first.
    if (fold.stalled) emittables.push(stallItem(fold, repo, staleMs / 3_600_000));
    for (const cell of improveLaunchCells(fold)) emittables.push(signalItem(cell, fold, repo));
    if (emittables.length === 0) return [];
    // The stall item is the only gated signal: deliberate silence
    // (kill switch or pause holding the whole improve job — the pick
    // runs inside it) is expected, not a stall. Degraded and
    // recurring-signal evidence is recorded fact and needs no gate.
    // The self-improvement budget gate does not apply: the job runs
    // and journals its pick even with self-improvement off.
    let visible = emittables;
    if (emittables.some((e) => e.gated)) {
      const held = await (opts.held ?? unattendedHoldGate)();
      if (held) visible = emittables.filter((e) => !e.gated);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? IMPROVE_LAUNCH_BACKLOG_MAX_ITEMS, IMPROVE_LAUNCH_ITEM_HARD_MAX));
    return visible.slice(0, limit).map((e) => toBacklogItem(e, repo));
  } catch {
    return [];
  }
}
