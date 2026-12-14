/**
 * Fleet scorecard history journal health → backlog items.
 *
 * snapshotScorecardIfDue (src/core/fleet/scorecard.ts) appends one
 * ScorecardSnapshotRecord per window ('7d' and '30d') to the
 * monthly-partitioned ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl on a
 * self-throttled daily cadence. Two callers drive it: the resident
 * daemon's self-improvement off-tick cadence launches it as the
 * 'scorecard-snapshot' job — every 20th tick while foundry.selfImprove
 * is on and off-tick maintenance is enabled, each launch recorded as
 * an off-tick phase on that tick — and the Verse fleet-history service
 * calls it through runScorecardHistoryMaintenance
 * (src/core/verse/fleet-history.ts) at most hourly and only while
 * GET /api/verse/fleet/history trend views are being served (the web
 * console's Growth and Command sections poll it every 60s while
 * open). So on a host running the daemon with self-improvement on,
 * journal freshness no longer depends on someone viewing the console —
 * but an install with neither still goes quiet, and a frozen or dead
 * snapshot pipeline stays indistinguishable from that expected quiet
 * until the bound fires.
 *
 * scorecardTrendBacklogItems (src/core/improve/scorecard-trend-backlog.ts)
 * reads the same journal for ~17 week-over-week regression signals —
 * and goes deliberately silent when the newest snapshot ages past its
 * own 48h freshness bound, because a frozen journal cannot evidence a
 * current regression. That silence is correct for the trend fold and
 * leaves a hole one level up: nothing watched the journal's own
 * freshness, so every scorecard trend signal, the Growth charts and
 * the fleet-history API could all go dark at once while the
 * self-improvement loop saw a clean empty source. This feed folds the
 * journal's HEALTH, not its contents.
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readScorecardHistory's
 *    bounded newest-first worker read; nothing is written and no
 *    network is touched. Any read or fold failure yields no items
 *    rather than throwing into discovery.
 *  - Missing is a clean empty source: a journal that does not exist
 *    may simply mean snapshotScorecardIfDue never ran on this install
 *    (the daemon's self-improvement cadence never fired and the Verse
 *    service never served a trend view, or ASHLR_HOME moved) —
 *    absence proves nothing, so it emits nothing. The same
 *    applies when the platform withholds persistence entirely
 *    (win32 reports sourcePresent:false with an 'unsupported-platform'
 *    stop reason) or the read itself failed ('io-error'): those states
 *    say nothing about the journal's contents.
 *  - 'journal-stale' is judged per window, because the writer appends
 *    both windows in one pass and either can fail independently: a
 *    window fires when its newest in-read snapshot is more than
 *    SCORECARD_HISTORY_STALE_MS behind the fold clock, or when the
 *    bounded read carried no record of the window at all (absence
 *    inside the newest records means that window has not landed a
 *    snapshot for the whole read depth). At least one valid record
 *    must exist overall — an empty read is the 'journal-empty' cell's
 *    claim, not this one's. Future-dated records read as fresh, never
 *    as stall evidence. The bound sits at four missed daily write
 *    opportunities: well past the trend fold's 48h freshness gate
 *    (the signals are already dark by then) and past a normal weekend
 *    of demand-driven quiet, so a firing window has almost certainly
 *    stopped being served or stopped writing rather than merely gone
 *    unviewed for a day or two.
 *  - 'journal-empty' covers the other failure shape: the journal is
 *    present — the worker saw partition files, scanned rows, invalid
 *    rows or unreadable files — yet the bounded read produced zero
 *    valid ScorecardSnapshotRecords. computeFleetScorecard snapshots
 *    are well-formed when written, so this means format drift between
 *    writer and reader validation, permission or ownership rot on the
 *    private directory, or wholesale corruption — a present journal
 *    that holds no usable history, which darkens every consumer
 *    exactly like a missing one but for a different reason.
 *  - Degraded reads are quoted, not suppressed: a bounded read that
 *    hit file/byte/row limits still returns usable newest records, so
 *    staleness is computed from what was read and the degradation
 *    (sourceState, stopReasons, invalidRows, unreadableFiles) is stated
 *    inside the prompt — the same convention the trend fold applies.
 *  - Fleet machinery only: the journal describes this install's fleet
 *    scorecard and carries no repository column — items emit only when
 *    the backlog target is the fleet's own repository, the same
 *    last-segment rule the sibling scorecard feeds apply.
 *  - Dedup is downstream: each item id hashes a constant cell key, so
 *    a refresh re-derives the same id while the condition holds and a
 *    recovered journal simply stops re-adding.
 */
import { createHash } from 'node:crypto';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import {
  readScorecardHistory,
  type ScorecardHistoryReadResult,
  type ScorecardSnapshotRecord,
} from '../fleet/scorecard-history.js';
import type { ScorecardWindow } from '../fleet/scorecard.js';
import { scrubSecrets } from '../util/scrub.js';

/** Staleness bound: four missed daily write opportunities, past a normal demand-driven weekend. */
export const SCORECARD_HISTORY_STALE_MS = 96 * 60 * 60 * 1000;
/**
 * Records requested per read. Records arrive newest-first with both
 * windows interleaved, so 64 records cover ~32 daily snapshot passes —
 * deep enough that a window absent from the read has genuinely not
 * landed a snapshot in a month, while staying trivially inside the
 * reader's own bounds.
 */
export const SCORECARD_HISTORY_READ_LIMIT = 64;
/** Items one call may emit; the cell space is two journal-health kinds. */
export const SCORECARD_HISTORY_MAX_ITEMS = 2;
const SCORECARD_HISTORY_ITEM_HARD_MAX = 4;
/** Backlog title cap mirrored from validBacklogItem. */
const MAX_TITLE_CHARS = 200;
/** The fleet's own repository label: scorecard evidence is this repo's machinery. */
const FLEET_REPO = 'ashlrai/phantom';

const WINDOWS: readonly ScorecardWindow[] = ['7d', '30d'];

export interface ScorecardHistoryItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Injected history read result (tests); skips the journal read when set. */
  history?: ScorecardHistoryReadResult;
  /** Most items one call emits (default SCORECARD_HISTORY_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring staleness (default: now). */
  now?: Date;
  /** Staleness bound in ms (default SCORECARD_HISTORY_STALE_MS). */
  staleMs?: number;
}

// ---------------------------------------------------------------------------
// Fold — journal health derived from one bounded read
// ---------------------------------------------------------------------------

export type ScorecardHistoryCell =
  | {
      kind: 'journal-stale';
      /**
       * Windows whose trend series is frozen: either the window's newest
       * in-read snapshot is older than the bound, or the bounded read
       * carried no record of the window at all (the writer appends both
       * windows in one pass, so absence inside the newest records means
       * that window has not landed a snapshot for the whole read depth).
       */
      staleWindows: {
        window: ScorecardWindow;
        /** Newest in-read snapshot ms for the window; null when the read carried none. */
        newestMs: number | null;
        newestTs: string | null;
        /** nowMs - newestMs; null when the window has no usable timestamp. */
        ageMs: number | null;
      }[];
      /** Per-window newest snapshot timestamps (ms) across the whole read, for prompt context. */
      windowNewestMs: Record<ScorecardWindow, number | null>;
      recordsRead: number;
    }
  | {
      kind: 'journal-empty';
      sourceState: ScorecardHistoryReadResult['sourceState'];
      stopReasons: ScorecardHistoryReadResult['stopReasons'];
      filesRead: number;
      rowsScanned: number;
      invalidRows: number;
      unreadableFiles: number;
    };

/** Stop reasons that mean the read itself failed or the platform withholds persistence — never evidence about journal contents. */
const READ_FAILURE_REASONS = new Set(['io-error', 'unsupported-platform']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Pure: derive the emittable journal-health cells from one bounded read.
 * 'journal-stale' needs at least one valid record whose newest timestamp
 * is older than the bound; 'journal-empty' needs a present journal the
 * worker actually saw content in (files, rows, invalid rows or unreadable
 * files) yet produced zero valid records, with read-failure stop reasons
 * excluded. Missing journals, failed reads and withheld platforms yield
 * nothing.
 */
export function scorecardHistoryCells(
  history: ScorecardHistoryReadResult,
  nowMs: number,
  staleMs: number,
): ScorecardHistoryCell[] {
  if (!isRecord(history) || !Array.isArray(history.records)) return [];
  if (history.sourceState === 'missing' || history.sourcePresent !== true) return [];
  const records = history.records.filter(
    (record): record is ScorecardSnapshotRecord =>
      isRecord(record) && typeof record.ts === 'string' &&
      WINDOWS.includes(record.window) && isRecord(record.scorecard),
  );
  if (records.length === 0) {
    // The journal is present but the read produced no usable snapshot:
    // every scanned row failed validation or every partition refused to
    // read. A read that failed outright ('io-error') or a platform that
    // withholds persistence ('unsupported-platform') says nothing about
    // the journal's contents, so those stop reasons stay quiet; the same
    // goes for a read that saw no journal content at all (an empty
    // directory the writer created but never landed a partition in).
    const sawContent =
      (Number.isInteger(history.filesRead) && history.filesRead > 0) ||
      (Number.isInteger(history.rowsScanned) && history.rowsScanned > 0) ||
      (Number.isInteger(history.invalidRows) && history.invalidRows > 0) ||
      (Number.isInteger(history.unreadableFiles) && history.unreadableFiles > 0);
    const readFailed = Array.isArray(history.stopReasons) &&
      history.stopReasons.some((reason) => READ_FAILURE_REASONS.has(reason));
    if (!sawContent || readFailed) return [];
    return [{
      kind: 'journal-empty',
      sourceState: history.sourceState,
      stopReasons: Array.isArray(history.stopReasons) ? [...history.stopReasons] : [],
      filesRead: Number.isInteger(history.filesRead) ? history.filesRead : 0,
      rowsScanned: Number.isInteger(history.rowsScanned) ? history.rowsScanned : 0,
      invalidRows: Number.isInteger(history.invalidRows) ? history.invalidRows : 0,
      unreadableFiles: Number.isInteger(history.unreadableFiles) ? history.unreadableFiles : 0,
    }];
  }
  // Per-window newest snapshot and record counts. The writer stamps both
  // windows in one pass, so a window whose records all fall outside the
  // bounded newest-first read has not landed a snapshot for the whole
  // read depth — staleness is therefore judged per window, not on one
  // global newest that a healthy sibling window could mask.
  const windowNewestMs: Record<ScorecardWindow, number | null> = { '7d': null, '30d': null };
  const windowNewestTs: Record<ScorecardWindow, string | null> = { '7d': null, '30d': null };
  const windowRecordCounts: Record<ScorecardWindow, number> = { '7d': 0, '30d': 0 };
  for (const record of records) {
    windowRecordCounts[record.window] += 1;
    const tsMs = Date.parse(record.ts);
    if (!Number.isFinite(tsMs)) continue;
    const prior = windowNewestMs[record.window];
    if (prior === null || tsMs > prior) {
      windowNewestMs[record.window] = tsMs;
      windowNewestTs[record.window] = record.ts;
    }
  }
  const staleWindows = WINDOWS.flatMap((window) => {
    const newestMs = windowNewestMs[window];
    // A window with records but no parseable timestamp cannot prove
    // staleness — the reader's own contract already guarantees parseable
    // ts, so this is injected-fixture territory only.
    if (windowRecordCounts[window] > 0 && newestMs === null) return [];
    const absent = windowRecordCounts[window] === 0;
    const ageMs = newestMs === null ? null : nowMs - newestMs;
    if (!absent && (ageMs === null || ageMs <= staleMs)) return [];
    return [{ window, newestMs, newestTs: windowNewestTs[window], ageMs }];
  });
  if (staleWindows.length === 0) return [];
  return [{
    kind: 'journal-stale',
    staleWindows,
    windowNewestMs,
    recordsRead: records.length,
  }];
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const NO_CHANGE_STALE = 'If no trend views were served inside the bound on a host with no resident daemon or with foundry.selfImprove off — the only remaining writer is the demand-driven fleet-history service, which idles by design when no trend views are served — or the fleet-history service and the daemon are both intentionally down for maintenance, or a fresh snapshot already landed after this read, the staleness is expected quiet rather than a defect; report no-change and name the evidence.';

const NO_CHANGE_EMPTY = 'If the read hit its own bounds before reaching valid records — a file-limit, byte-limit or row-limit stop reason on a deeply retained history can produce this shape — or the io-error or unsupported-platform stop reasons apply (this feed suppresses both), the empty read is an artifact of the bounded read rather than a damaged journal; report no-change and name the evidence.';

/** The evidence pointers every prompt shares; the files, the writer, the reader and the ops command are named so the session can verify it. */
const EVIDENCE = 'The evidence is ~/.ashlr/scorecard-history/<YYYY-MM>.jsonl — appendScorecardSnapshot writes one ScorecardSnapshotRecord per line per window and readScorecardHistory reads it newest-first through the scorecard-history worker (src/core/fleet/scorecard-history.ts); computeFleetScorecard builds each snapshot (src/core/fleet/scorecard.ts). Its readers are the Growth charts, the fleet-history API, readScorecardTrend and this fold — trend surfaces plus this backlog feed.';

function ageText(ageMs: number): string {
  const hours = ageMs / 3_600_000;
  if (hours >= 48) return `${(hours / 24).toFixed(1)} day(s)`;
  return `${hours.toFixed(1)} hour(s)`;
}

function windowText(windowNewestMs: Record<ScorecardWindow, number | null>, nowMs: number): string {
  return WINDOWS.map((window) => {
    const ms = windowNewestMs[window];
    return ms === null ? `${window}: no record inside the bounded read` : `${window}: newest ${ageText(nowMs - ms)} old`;
  }).join('; ');
}

function staleWindowsText(staleWindows: Extract<ScorecardHistoryCell, { kind: 'journal-stale' }>['staleWindows']): string {
  return staleWindows.map((entry) => {
    if (entry.newestMs === null) {
      return `the ${entry.window} window has no record inside the bounded read — the writer appends both windows in one pass, so this window has not landed a snapshot for the whole read depth`;
    }
    const iso = entry.newestTs === null ? 'unknown' : new Date(entry.newestMs).toISOString();
    return `the ${entry.window} window's newest snapshot is ${ageText(entry.ageMs ?? 0)} old (${iso})`;
  }).join('; ');
}

function readStateText(cell: Extract<ScorecardHistoryCell, { kind: 'journal-empty' }>): string {
  const bits = [
    `sourceState=${cell.sourceState}`,
    `filesRead=${cell.filesRead}`,
    `rowsScanned=${cell.rowsScanned}`,
    `invalidRows=${cell.invalidRows}`,
    `unreadableFiles=${cell.unreadableFiles}`,
  ];
  if (cell.stopReasons.length > 0) bits.push(`stopReasons=${cell.stopReasons.join(',')}`);
  return bits.join(', ');
}

function stalePrompt(cell: Extract<ScorecardHistoryCell, { kind: 'journal-stale' }>, repo: string, nowMs: number, staleMs: number, history: ScorecardHistoryReadResult): string {
  const degradedBits = [
    history.sourceState !== 'healthy' ? `sourceState=${history.sourceState}` : null,
    Array.isArray(history.stopReasons) && history.stopReasons.length > 0 ? `stopReasons=${history.stopReasons.join(',')}` : null,
    Number.isInteger(history.invalidRows) && history.invalidRows > 0 ? `${history.invalidRows} invalid row(s) skipped` : null,
    Number.isInteger(history.unreadableFiles) && history.unreadableFiles > 0 ? `${history.unreadableFiles} partition file(s) unreadable` : null,
  ].filter((bit): bit is string => bit !== null);
  return [
    `Phantom's fleet scorecard history journal (~/.ashlr/scorecard-history/<YYYY-MM>.jsonl) has gone stale for ${repo}: ${staleWindowsText(cell.staleWindows)} — past the ${ageText(staleMs)} staleness bound — while ${cell.recordsRead} valid record(s) were read inside the bounded newest-first read.`,
    '',
    `The journal is written by snapshotScorecardIfDue (src/core/fleet/scorecard.ts), which self-throttles appends to at most one pass per 24h and has two callers: the resident daemon launches it as the 'scorecard-snapshot' off-tick job on the self-improvement cadence — every 20th tick while foundry.selfImprove is on and off-tick maintenance is enabled, with each launch recorded as an off-tick phase on that tick in daemon.json — and the Verse fleet-history service calls it through runScorecardHistoryMaintenance (src/core/verse/fleet-history.ts) at most hourly and only while GET /api/verse/fleet/history trend views are being served — the web console's Growth and Command sections poll it every 60s while open. Per-window newest snapshots: ${windowText(cell.windowNewestMs, nowMs)}. Read state: ${degradedBits.length > 0 ? degradedBits.join('; ') : 'healthy, complete'}.`,
    '',
    `A stale window means the daily snapshot pipeline stopped landing records for it — and every consumer of that window's trend went dark with it: scorecardTrendBacklogItems (src/core/improve/scorecard-trend-backlog.ts) requires the window's newest snapshot inside its own 48h freshness bound before any of its regression signals can speak, and the Growth charts plus the fleet-history API read the same journal. Find which side stalled: whether the daemon is up and its self-improvement off-tick cadence is firing (daemon.json's recent ticks[].phases[] entries named 'scorecard-snapshot' — an offTick record whose lastStatus is 'ok' means the producer ran and completed, 'degraded', 'error' or 'timeout' means it failed — a refused append settles 'degraded' with lastError naming the reported state, 'append-failed' listing the window(s) whose append did not land — 'skipped' means a designed absence ('fresh' inside the 24h interval or 'unsupported' on win32), and no record inside the window means the cadence never reached it), whether trend views are still being served on a daemon-less host, whether the maintenance worker is running (fleet-history-worker.ts, with the deferred inline fallback after repeated worker failures), or whether appends are being refused — appendScorecardSnapshot returns false silently on private-directory identity checks and on helper failure, and snapshotScorecardIfDue reports the refusal as 'append-failed' on the off-tick record without saying which check refused; a window missing from the read while its sibling lands means that window's append specifically is failing. \`phm fleet scorecard --json\` computes the live window without the journal, so a healthy live scorecard beside a stale journal isolates the stall to the persistence path. Run the affected suite. ${NO_CHANGE_STALE}`,
    '',
    EVIDENCE,
  ].join('\n');
}

function emptyPrompt(cell: Extract<ScorecardHistoryCell, { kind: 'journal-empty' }>, repo: string): string {
  return [
    `Phantom's fleet scorecard history journal (~/.ashlr/scorecard-history/) is present but yielded no readable snapshot records for ${repo}: the bounded read reported ${readStateText(cell)} — zero valid ScorecardSnapshotRecords.`,
    '',
    `computeFleetScorecard snapshots are well-formed when written, so a present journal that reads empty means format drift between the writer and the reader's record validation, permission or ownership rot on the private state directory, or wholesale corruption — and every consumer of the journal (the Growth charts, the fleet-history API, readScorecardTrend and scorecardTrendBacklogItems) goes dark on zero records exactly as it does on a missing journal, for a different reason.`,
    '',
    `Check the directory itself: ~/.ashlr/scorecard-history must be a private 0700 directory owned by the current user (inspectPrivateDirectory refuses anything else), whether the <YYYY-MM>.jsonl partition files parse as JSONL by hand, and whether the record contract the worker validates in scripts/scorecard-history-worker.mjs still matches what appendScorecardSnapshot writes (src/core/fleet/scorecard-history.ts). \`phm fleet scorecard --json\` computes the live window and is unaffected — a healthy live scorecard beside an unreadable journal isolates the fault to persistence or the read path. Run the affected suite. ${NO_CHANGE_EMPTY}`,
    '',
    EVIDENCE,
  ].join('\n');
}

function historyItem(cell: ScorecardHistoryCell, repo: string, nowMs: number, staleMs: number, history: ScorecardHistoryReadResult): CloudBacklogItem {
  const id = `improve-scorecard-history-${sha(`scorecard-history:${cell.kind}`)}`;
  const title = cell.kind === 'journal-stale'
    ? 'Scorecard history journal has gone stale'
    : 'Scorecard history journal holds no readable snapshots';
  const prompt = cell.kind === 'journal-stale'
    ? stalePrompt(cell, repo, nowMs, staleMs, history)
    : emptyPrompt(cell, repo);
  return {
    id,
    title: title.slice(0, MAX_TITLE_CHARS),
    prompt: scrubSecrets(prompt),
    area: 'scorecard-history',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for the fleet scorecard history journal's own health —
 * staleness and present-but-unreadable — the coverage gap the trend
 * fold's freshness gate leaves dark. Total: a missing journal, a failed
 * read, a withheld platform, a fresh journal or any fold failure yields
 * no items rather than throwing into discovery.
 */
export async function scorecardHistoryBacklogItems(opts: ScorecardHistoryItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    const repoKey = repo.toLowerCase();
    if (repoKey !== FLEET_REPO && repoKey !== 'phantom') return [];
    const nowMs = (opts.now ?? new Date()).getTime();
    const staleMs = opts.staleMs !== undefined && Number.isFinite(opts.staleMs) && opts.staleMs > 0
      ? opts.staleMs
      : SCORECARD_HISTORY_STALE_MS;
    const history = opts.history ?? readScorecardHistory({ limit: SCORECARD_HISTORY_READ_LIMIT });
    const cells = scorecardHistoryCells(history, nowMs, staleMs);
    if (cells.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? SCORECARD_HISTORY_MAX_ITEMS, SCORECARD_HISTORY_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => historyItem(cell, repo, nowMs, staleMs, history));
  } catch {
    return [];
  }
}
