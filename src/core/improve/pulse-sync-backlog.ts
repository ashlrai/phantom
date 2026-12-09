/**
 * Pulse-sync pass journal adverse signals → self-improvement backlog items.
 *
 * WHY THIS FEED. The resident daemon's pulse-sync pass
 * (src/core/integrations/pulse-sync.ts runPulseSync, driven by
 * runOwnedPulseSync in src/core/daemon/loop.ts) runs the fleet's
 * Pulse round-trip every owned tick while configured: emit the tick span,
 * poll and apply fleet_command rows (assign_goal, approve/reject
 * proposal, enroll_repo), ship enrolled-repo dep edges. The pass never
 * throws — every failure returns a typed result — and until
 * pulse-sync-pass-journal.ts the caller discarded it whole: no journal,
 * no status file, no tick phase. An enabled install whose endpoint is
 * dead, whose outward-mutation fence refuses, whose round-trip throws,
 * or whose command applies keep failing looked identical to a healthy
 * one, and the proposal approve/reject command channel could be dark
 * indefinitely with zero recorded evidence.
 *
 * appendPulseSyncPass now writes one bounded {v:1, at, signals[], detail}
 * row per adverse enabled pass to <runsDir>/metrics/pulse-sync.jsonl —
 * healthy, disabled, aborted and global-KILL-held passes write nothing,
 * so every row is signal. pulseSyncBacklogItems folds that journal into
 * discoverBacklog: each recurring signal becomes one item once it
 * reaches the bars.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing journal is a clean empty source — the writer
 *    creates it lazily on the first adverse pass; an unreadable or
 *    non-file one yields the degraded-source item alone rather than
 *    folding partial evidence.
 *  - Rows count only under the writer's contract: v:1, a parseable `at`,
 *    a signals array of bounded non-empty strings, and an optional
 *    bounded detail string. Malformed lines are counted, never guessed;
 *    future-stamped rows beyond the skew allowance and rows outside the
 *    window contribute nothing.
 *  - Recurring means recorded across days: a signal emits only at
 *    PULSE_SYNC_MIN_PASSES adverse rows inside the window AND
 *    PULSE_SYNC_MIN_DAYS distinct UTC days — one endpoint outage or one
 *    crashed pass never queues a session.
 *  - Fleet machinery only: the journal describes this install's Pulse
 *    sync, which targets this repository's fleet — items emit only when
 *    the backlog target's repository name is 'phantom', the same
 *    last-segment rule the sibling feeds apply. Dedup is downstream:
 *    the item id hashes the signal key, never the counts or timestamps,
 *    so a refresh re-derives the same id and appendUserBacklogItems adds
 *    only what is new; a channel that recovers simply stops re-adding.
 *  - The feed trusts the writer's classification: 'tick-export',
 *    'authority-block', 'sync-error' and 'command:<kind>' are the only
 *    signal shapes the writer emits; a foreign or malformed signal
 *    string is counted as an invalid row's content, never folded into a
 *    cell.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';
import { scrubSecrets } from '../util/scrub.js';
import {
  PULSE_SYNC_PASS_JOURNAL_RELATIVE,
  PULSE_SYNC_PASS_MAX_DETAIL_CHARS,
  PULSE_SYNC_PASS_MAX_SIGNALS,
} from '../integrations/pulse-sync-pass-journal.js';

/** Items one call may emit; the signal space is bounded by the writer's cap. */
export const PULSE_SYNC_BACKLOG_MAX_ITEMS = 6;
const PULSE_SYNC_ITEM_HARD_MAX = 12;
/** A signal emits only at this many adverse rows inside the window... */
export const PULSE_SYNC_MIN_PASSES = 3;
/** ...across at least this many distinct UTC days. */
export const PULSE_SYNC_MIN_DAYS = 2;
/** Evidence window: the sibling fleet-evidence convention. */
export const PULSE_SYNC_WINDOW_HOURS = 168;
/** Bounded tail read; adverse-only rows keep months of passes inside this. */
const PULSE_SYNC_TAIL_BYTES = 512 * 1024;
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
const PULSE_SYNC_FUTURE_SKEW_MS = 60_000;

export interface PulseSyncItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/pulse-sync.jsonl; $ASHLR_RUNS_DIR wins when set and non-empty, else <home>/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Journal override (default: join(runsDir, 'metrics', 'pulse-sync.jsonl')). */
  journalPath?: string;
  /** Evidence window in hours (default PULSE_SYNC_WINDOW_HOURS). */
  windowHours?: number;
  /** Most items one call emits (default PULSE_SYNC_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Row contract — one adverse pass row exactly as appendPulseSyncPass writes it
// ---------------------------------------------------------------------------

/** One projected pass row: the journal's {v:1, at, signals[], detail} flattened for the fold. */
export interface PulseSyncPassRow {
  atMs: number;
  signals: string[];
  /** The pass's own detail one-liner, when the writer recorded one. */
  detail: string | null;
}

/**
 * Structural validation of one persisted pass row against the writer's
 * contract: v:1, a parseable `at`, a signals array of 1..MAX bounded
 * non-empty strings, and an optional bounded detail string. Returns null
 * for a corrupted or foreign row so the caller counts it skipped rather
 * than let damaged evidence masquerade as a real pass. The fold re-checks
 * the same shape because injected readers are not trusted.
 */
function projectRow(value: unknown): PulseSyncPassRow | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (row['v'] !== 1) return null;
  if (typeof row['at'] !== 'string') return null;
  const atMs = Date.parse(row['at']);
  if (!Number.isFinite(atMs)) return null;
  const signalsRaw = row['signals'];
  if (!Array.isArray(signalsRaw) || signalsRaw.length === 0 || signalsRaw.length > PULSE_SYNC_PASS_MAX_SIGNALS) return null;
  const signals: string[] = [];
  for (const entry of signalsRaw) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_SIGNAL_CHARS) return null;
    signals.push(entry);
  }
  const detailRaw = row['detail'];
  if (detailRaw !== undefined && (typeof detailRaw !== 'string' || detailRaw.length > PULSE_SYNC_PASS_MAX_DETAIL_CHARS)) return null;
  return { atMs, signals, detail: typeof detailRaw === 'string' && detailRaw !== '' ? detailRaw : null };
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

export interface PulseSyncFold {
  /** Per-signal accumulators for in-window pass rows. */
  signals: Map<string, SignalAccum>;
  /** Adverse rows seen inside the window (rows with a usable timestamp). */
  rows: number;
  /** Rows skipped for malformed shape or unparseable timestamp. */
  skippedRows: number;
  /** Rows outside the window — normal aging, counted for context only. */
  outOfWindow: number;
}

/**
 * Fold projected rows into per-signal tallies inside [now-window,
 * now+skew]. Pure: the same rows always yield the same fold, and rows
 * that cannot be placed inside the window are counted, never guessed.
 */
export function foldPulseSyncPasses(
  rows: readonly PulseSyncPassRow[],
  nowMs: number,
  windowMs: number,
): PulseSyncFold {
  const fold: PulseSyncFold = { signals: new Map(), rows: 0, skippedRows: 0, outOfWindow: 0 };
  const windowStartMs = nowMs - windowMs;
  const windowEndMs = nowMs + PULSE_SYNC_FUTURE_SKEW_MS;
  for (const row of rows) {
    if (!Number.isFinite(row.atMs)) { fold.skippedRows++; continue; }
    if (row.atMs < windowStartMs || row.atMs > windowEndMs) { fold.outOfWindow++; continue; }
    fold.rows++;
    const day = dayOf(row.atMs);
    const example = row.detail === null ? null
      : scrubSecrets(row.detail).replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, MAX_EXAMPLE_CHARS);
    for (const signal of new Set(row.signals)) {
      let accum = fold.signals.get(signal);
      if (!accum) {
        accum = { signal, rows: 0, days: new Set(), examples: [], firstMs: null, lastMs: null };
        fold.signals.set(signal, accum);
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
  return fold;
}

/** The cells a fold emits: signals at the recurring bar, worst-first by rows. */
export function pulseSyncCells(fold: PulseSyncFold): SignalAccum[] {
  return [...fold.signals.values()]
    .filter((accum) => accum.rows >= PULSE_SYNC_MIN_PASSES && accum.days.size >= PULSE_SYNC_MIN_DAYS)
    .sort((a, b) => b.rows - a.rows || a.signal.localeCompare(b.signal));
}

// ---------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is <runs dir>/metrics/pulse-sync.jsonl (~/.ashlr-runs or $ASHLR_RUNS_DIR), written by appendPulseSyncPass in src/core/integrations/pulse-sync-pass-journal.ts — one {v:1, at, signals[], detail} row per adverse enabled pass of runPulseSync (src/core/integrations/pulse-sync.ts), which runOwnedPulseSync in src/core/daemon/loop.ts drives once per owned tick: the tick-span export, the fleet_command poll/apply round-trip (assign_goal, approve_proposal, reject_proposal, enroll_repo) and enrolled-repo dep-edge shipping. Until the journal existed the pass result was computed and discarded — no journal, no status file, no tick phase — so a broken Pulse channel looked identical to a healthy one; `phm pulse-test` probes connectivity on demand but folds nothing.';

const NO_CHANGE = 'If the window has rolled forward the failures were a transient outage that has since stopped (a rotated journal, a Pulse-side incident, a host network event), the signal was a deliberate hold this feed misread, the endpoint or PAT configuration was retired, or repairing the channel needs an owner decision (credentials, billing, a protected gate) — report no-change and name the evidence.';

function signalKindText(signal: string): string {
  if (signal === 'tick-export') return 'the tick-span export';
  if (signal === 'authority-block') return 'the outward-mutation authority fence';
  if (signal === 'sync-error') return 'the pass itself';
  if (signal.startsWith('command:')) return `the '${signal.slice('command:'.length)}' command apply`;
  return `the '${signal}' signal`;
}

function signalTitle(signal: string): string {
  if (signal === 'tick-export') return 'Pulse tick-span export keeps failing';
  if (signal === 'authority-block') return 'Pulse sync keeps being refused by the outward-mutation fence';
  if (signal === 'sync-error') return 'Pulse sync keeps hitting its unexpected-error catch-all';
  if (signal.startsWith('command:')) return `Pulse '${signal.slice('command:'.length)}' commands keep failing to apply`;
  return `Pulse sync keeps recording '${signal}'`;
}

function signalPrompt(accum: SignalAccum, fold: PulseSyncFold, repo: string): string {
  const windowDays = Math.round(PULSE_SYNC_WINDOW_HOURS / 24);
  const examples = accum.examples.length === 0 ? ''
    : ` Recorded detail: ${accum.examples.map((e) => `'${e}'`).join('; ')}.`;
  const coverage = [
    fold.skippedRows > 0 ? `${fold.skippedRows} malformed row(s) skipped` : '',
    fold.outOfWindow > 0 ? `${fold.outOfWindow} older row(s) aged out` : '',
  ].filter((s) => s !== '').join('; ');
  return [
    `Phantom's resident pulse-sync pass keeps failing at ${signalKindText(accum.signal)} on ${repo} — ${accum.rows} adverse pass(es) recorded across ${accum.days.size} distinct UTC day(s) inside the ${windowDays}-day journal window, so the fleet's Pulse round-trip is degraded while the daemon looks healthy.`,
    '',
    `runPulseSync (src/core/integrations/pulse-sync.ts) never throws: a dead endpoint, a refused fence, an exception in the round-trip or a failed command apply all return a typed result — and until appendPulseSyncPass (src/core/integrations/pulse-sync-pass-journal.ts) journaled the adverse passes, runOwnedPulseSync discarded that result whole. The '${accum.signal}' signal is the writer's own classification of those results; ${fold.rows} adverse pass row(s) sit inside the window.${examples}`,
    '',
    EVIDENCE,
    '',
    coverage === '' ? '' : `Coverage: ${coverage}.`,
    `Find why ${signalKindText(accum.signal)} keeps failing: for 'tick-export' check the Pulse endpoint reachability and the OTLP ingest status ('phm pulse-test' probes both); for 'authority-block' check the outward-mutation fence's grant path in pulse-sync.ts (underPulseAuthority/withPulseAuthority) and the sandbox policy state; for 'sync-error' find which phase threw inside the pass; for 'command:<kind>' reproduce the command apply locally (assign_goal persistence, proposal status transitions, enroll_repo registry writes). If the failures were a transient window that no longer reproduces — recent passes journal no '${accum.signal}' rows — report no-change and name the evidence. ${NO_CHANGE}`,
  ].filter((line) => line !== '').join('\n');
}

function signalItem(accum: SignalAccum, fold: PulseSyncFold, repo: string): CloudBacklogItem {
  const id = `pulse-sync-${sha(`pulse-sync:${accum.signal}`)}`;
  return {
    id,
    title: signalTitle(accum.signal).slice(0, MAX_TITLE_CHARS),
    prompt: signalPrompt(accum, fold, repo),
    area: 'pulse-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

function degradedItem(state: string, repo: string): CloudBacklogItem {
  const id = `pulse-sync-degraded-${sha(`pulse-sync-degraded:${state}`)}`;
  return {
    id,
    title: 'Pulse-sync pass journal cannot be read'.slice(0, MAX_TITLE_CHARS),
    prompt: [
      `Phantom's pulse-sync pass journal at metrics/pulse-sync.jsonl under the runs dir reads as '${state}' — the adverse-pass evidence appendPulseSyncPass writes can no longer be folded, so a broken Pulse channel would go dark again exactly as it did before the journal existed.`,
      '',
      'The journal is append-only evidence written by appendPulseSyncPass (src/core/integrations/pulse-sync-pass-journal.ts) inside runOwnedPulseSync; readLedgerTail refuses symlinks, non-regular files and unstable reads, so this state means the file is missing-readably broken — a directory at the path, a permission or custody failure, or a torn environment — not merely empty (a missing journal is a clean empty source: no adverse pass has been recorded yet).',
      '',
      EVIDENCE,
      '',
      `Find why the journal cannot be read: check the runs dir resolution ($ASHLR_RUNS_DIR else ~/.ashlr-runs), the metrics/ directory, file ownership and mode (the writer opens 0600 O_APPEND|O_NOFOLLOW), and whether a foreign process replaced the file. If no adverse pulse-sync pass has ever run on this install the journal legitimately does not exist — report no-change. ${NO_CHANGE}`,
    ].join('\n'),
    area: 'pulse-sync',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for recurring adverse signals in the pulse-sync pass
 * journal. Total: a missing journal yields no items (no adverse pass has
 * been recorded — a clean empty source), an unreadable or non-file
 * journal yields the degraded-source item alone, and any read or fold
 * failure yields no items rather than throwing into discovery.
 */
export async function pulseSyncBacklogItems(opts: PulseSyncItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    const runsDir = opts.runsDir ?? (() => {
      const env = process.env['ASHLR_RUNS_DIR'];
      return env !== undefined && env !== '' ? env : join(home, '.ashlr-runs');
    })();
    const journalPath = opts.journalPath ?? join(runsDir, PULSE_SYNC_PASS_JOURNAL_RELATIVE);
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowMs = opts.windowHours !== undefined && Number.isFinite(opts.windowHours) && opts.windowHours > 0
      ? opts.windowHours * 3_600_000
      : PULSE_SYNC_WINDOW_HOURS * 3_600_000;
    const tail = await readLedgerTail(journalPath, PULSE_SYNC_TAIL_BYTES);
    if (tail.state === 'missing') return [];
    if (tail.state !== 'read') return [degradedItem(tail.state, repo)];
    const rows: PulseSyncPassRow[] = [];
    let skippedRows = 0;
    for (const line of tail.text.split('\n')) {
      if (line.trim() === '') continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { skippedRows++; continue; }
      const row = projectRow(parsed);
      if (row === null) { skippedRows++; continue; }
      rows.push(row);
    }
    const fold = foldPulseSyncPasses(rows, nowMs, windowMs);
    fold.skippedRows += skippedRows;
    const cells = pulseSyncCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? PULSE_SYNC_BACKLOG_MAX_ITEMS, PULSE_SYNC_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => signalItem(cell, fold, repo));
  } catch {
    return [];
  }
}
