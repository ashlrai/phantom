/**
 * core/fleet/leader-board.ts — the Leader-as-CEO board (RQ-SWE3-LEADERLOOP-1,
 * writer recovered from PR #4070 head 370dd1728f467bd07c4e04511e6ca7ce5037844e).
 *
 * `recordLeaderBoard` writes one structured board state at
 * `<runs>/coordination/leader-board.json`; the API reader
 * (`readFleetBoard`/`fleetBoardResponse` in leader-journal.ts) serves it.
 * The board is the observability backbone for autonomous operation: what the
 * lanes look like, how deep the queue is per tier, whether merges are
 * landing, whether conflicting PRs are piling up, and what is blocked on
 * Mason.
 *
 * The leader tick records this board; reading it never changes the queue.
 *
 * LOOPBACK-SAFE AND BOUNDED. Reads fleet files and the same capacity evidence
 * as the resource planner — no gh or model calls. Nothing
 * here grants or revokes authority: the board describes, it never acts.
 * `recordLeaderBoard` never throws so a broken source can never break the
 * tick that produced it.
 *
 * CONFLICTING-PR PROXY. GitHub's mergeable flag needs a live `gh pr list`,
 * which a tick must not spend. Queuegen enqueues an
 * `RQ-REBASE-<REPO>-<pr>-<sha7>` job only for PRs GitHub reports DIRTY, so a
 * distinct-PR count over ready.tsv's rebase rows is the fleet's own honest
 * local conflict view — it drops to zero as rebase jobs launch and land.
 */
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { isQueueTier } from '../drive/queue-tier.js';
import { KNOWN_STATUSES, parseReadyTsv, readyTsvHeader } from './lane-console.js';
import { readSource, ROUTER_QUEUE_MAX_BYTES } from './runs-parked-queue.js';
import { getLaneQueueCounts } from './queue-counts.js';
import { readNeedsMason, type NeedsMasonItem } from './needs-mason-resolve.js';
import { sanitizePublicJson } from '../util/public-json.js';
import { readFleetResourcePlan } from '../usage/resource-live/fleet-plan.js';
import {
  outsidePrJournalKey,
  outsidePrOutcomeJournalPath,
  parseOutsidePrOutcomeJournal,
  type OutsidePrClosedJournalRow,
  type OutsidePrOutcomeJournalRow,
} from './outside-pr-outcome-ledger.js';
import { readLedgerTail } from '../router/outcomes.js';
import type { FleetBoardOutside, FleetBoardV1 } from './leader-journal.js';

export const LEADER_BOARD_SCHEMA = 'fleet.leader-board.v1' as const;
const LEADER_BOARD_FILE = 'leader-board.json';

const MAX_READY_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_BYTES = 256 * 1024;
/** Rolling conflict observations kept on the board (a few hours of ticks). */
const MAX_HISTORY = 96;
const MAX_NEEDS_ITEMS = 10;
/** Legacy depth bucket the ready-queue reader still counts. Not a router-queue writer tier. */
const LEGACY_DEPTH_TIERS = new Set(['low']);
/** RQ-REBASE-<REPO>-<pr number>-<head sha7> from queuegen (queuegen.rebaseId). <REPO> takes the job-id charset: letters, digits, '.', '_' and '-'. */
const REBASE_JOB_RE = /^RQ-REBASE-(?!BATCH-)([A-Za-z0-9][A-Za-z0-9._-]*)-(\d{1,7})-(?:[0-9a-f]{7,40}|u[0-9a-f]{6})$/i;
/**
 * Bound on the outside-PR outcome journal tail — the same 8 MiB the
 * community-seats fold applies. It is a cap, not a fixed read: the board
 * counts only the trailing hour, but the dedup parse needs the whole
 * retained tail so each PR's newest row stands.
 */
const OUTSIDE_PR_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
/** Trailing window for the board's outside merge/close counts — the same hour mergesLastHour covers. */
const OUTSIDE_PR_WINDOW_MS = 3_600_000;
/** Future-skew tolerance on journaled event stamps — matches the community-seat fold. */
const OUTSIDE_PR_FUTURE_SKEW_MS = 60_000;
/**
 * Unanchored batch fallback for rows that carry no repo cell. Batch members
 * share a repo and end with a six-character hash; the repo anchor is greedy
 * over the full job-id charset and members require at least two numbers —
 * the same grammar merge-plan's titleOrigins uses. Because the repo group may
 * itself end in digit segments the match is ambiguous for batches of three or
 * more members: `…-BATCH-PHANTOM-1-2-3-<hash>` reads as repo PHANTOM-1 members
 * 2,3 — under-counting rather than inventing PRs. Rows that carry a repo cell
 * never reach this pattern; the anchored parse in rebaseBatchMembers counts
 * them exactly.
 */
const REBASE_BATCH_RE = /^RQ-REBASE-BATCH-([A-Za-z0-9][A-Za-z0-9._-]*)-((?:\d{1,7}-)+\d{1,7})-[0-9a-f]{6}$/i;
/** Degenerate one-member batch ids still name their PR. */
const REBASE_BATCH_ONE_RE = /^RQ-REBASE-BATCH-([A-Za-z0-9][A-Za-z0-9._-]*)-(\d{1,7})-[0-9a-f]{6}$/i;
/** queuegen retries a failed dirty rebase as `<base id>-retry<N>`; the suffix is attempt noise. */
const RETRY_SUFFIX_RE = /-retry\d+$/i;
const KEYED_JOB_ID = /^(?:id|job|job[._-]?id|task|name)=\s*/i;
const KEYED_STATUS = /^(?:status|state)=\s*/i;
const KEYED_REPO = /^(?:repo|repository|project)=\s*/i;
const escapeRe = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Queued conflict rows. In-flight and historical statuses stay out; a row
 * with no status cell is still a queued export. Parked rows always count. */
const QUEUED_CONFLICT_STATUSES = new Set(['READY', 'QUEUED', 'WAITING', 'BLOCKED', 'HOLD', 'HELD']);

export interface LeaderBoardLane {
  lane: string;
  ready: number | null;
  parked: number | null;
  running: number | null;
  mergesLastHour: number | null;
  oldestWaitSeconds: number | null;
}

export interface LeaderBoardConflictSample {
  at: string;
  count: number;
}

export type LeaderBoardConflictTrend = 'rising' | 'falling' | 'flat' | 'unknown';

export interface LeaderBoardV1 {
  schema: typeof LEADER_BOARD_SCHEMA;
  generatedAt: string;
  lanes: LeaderBoardLane[];
  resourcePlan?: FleetBoardV1['resourcePlan'];
  /** READY jobs by queue tier. 'unknown' covers missing or invalid tiers. Null when queue evidence is unreadable. */
  queueDepthByTier: Record<string, number> | null;
  /** Unique merged jobs/PRs in the trailing hour across lanes; null without a healthy merge ledger. */
  mergesLastHour: number | null;
  conflictingPrs: {
    /** Distinct PRs covered by queued rebase singles or batches; null when ready.tsv was unreadable. */
    count: number | null;
    /** count minus the previous recorded sample; null without one. */
    delta: number | null;
    trend: LeaderBoardConflictTrend;
    history: LeaderBoardConflictSample[];
  };
  needsMason: {
    status: 'available' | 'missing' | 'unavailable';
    count: number;
    items: NeedsMasonItem[];
  };
  /**
   * Outside community PRs the improve sync journaled — the contribution
   * channel fleet lanes never see, so mergesLastHour alone undercounts
   * what actually landed. Counts cover the same trailing hour; absent on
   * boards recorded before the field existed.
   */
  outside?: FleetBoardOutside;
  sources: {
    readyTsv: 'healthy' | 'missing' | 'degraded';
    queueCounts: 'ok' | 'unavailable';
    needsMason: 'available' | 'missing' | 'unavailable';
  };
}

export type LeaderBoardRead =
  | { status: 'ok'; board: LeaderBoardV1 }
  | { status: 'missing' | 'unavailable'; board: null };

export type LeaderBoardRecordResult =
  | { wrote: true; path: string; board: LeaderBoardV1 }
  | { wrote: false; path: string; reason: string };

export function leaderBoardPath(runsDir: string): string {
  return join(runsDir, 'coordination', LEADER_BOARD_FILE);
}

/**
 * Age past which a recorded board reads stale. `recordLeaderBoard` runs on
 * every `leaderTick`, and the scheduled LaunchAgent fires every 1800 s — so
 * an hour without a rewrite means several scheduled ticks were missed and
 * the Leader is not ticking. The board's own metrics are trailing-hour
 * windows, so beyond this bound even the freshest field describes closed
 * history rather than current fleet state.
 */
export const LEADER_BOARD_STALE_SECONDS = 3600;

/**
 * Freshness verdict over a board's age in whole seconds. A null age — no
 * board, or a `generatedAt` that does not parse — can never prove freshness,
 * so it reads stale: the same cannot-prove-fresh rule the fleet replica's
 * `stale` flag applies to its own age.
 */
export function leaderBoardStale(ageSeconds: number | null): boolean {
  return ageSeconds === null || ageSeconds > LEADER_BOARD_STALE_SECONDS;
}

function defaultRunsDir(): string {
  return process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/** Same parked marker runs-parked-queue recognizes, in either queue encoding's cell. */
const PARKED_CELL = /^PARKED-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9][A-Za-z0-9._@-]{0,63})?$/i;

function parkedCell(cell: string | undefined): boolean {
  return PARKED_CELL.test((cell ?? '').replace(/^[A-Za-z][A-Za-z0-9._-]{0,31}=/, ''));
}

/** READY depth per tier. Unknown/invalid/missing tiers fold into 'unknown'. */
export function queueDepthByTier(rows: readonly { status: string; tier?: string }[]): Record<string, number> {
  const byTier: Record<string, number> = {};
  for (const row of rows) {
    if (row.status !== 'READY') continue;
    const raw = (row.tier ?? '').trim().toLowerCase();
    const tier = isQueueTier(raw) || LEGACY_DEPTH_TIERS.has(raw) ? raw : 'unknown';
    byTier[tier] = (byTier[tier] ?? 0) + 1;
  }
  return byTier;
}

/**
 * Parse ready.tsv for the tier projection with parked lines removed first.
 * Status-first PARKED-<reason>.<lane> and dispatcher 5-column rows
 * (job \t repo \t PARKED-<reason>.<lane> \t tier \t prompt) are holds, not
 * depth — left in, a PARKED cell lands in the positional id or pool slot and
 * would inflate the READY count.
 */
export function readyRowsForDepthReport(text: string, routerQueue?: string): { rows: { status: string; tier?: string }[]; truncated: boolean } {
  const kept = text.split('\n').filter((line) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return true;
    const cells = line.split('\t');
    return !parkedCell(cells[0]) && !parkedCell(cells[2]);
  });
  const parsed = parseReadyTsv(kept.join('\n'), routerQueue, true);
  return { rows: [...parsed.rows, ...parsed.unhintedRows.map(({ tier }) => ({ status: 'READY', tier }))], truncated: parsed.truncated };
}

export function readyRowsForDepth(text: string, routerQueue?: string): { status: string; tier?: string }[] {
  return readyRowsForDepthReport(text, routerQueue).rows;
}

/**
 * Member PRs of one batch job id. `RQ-REBASE-BATCH-<repo>-<n>-<n>-…-<hash6>`
 * embeds the repo short name and every member number, but the repo and the
 * member run are ambiguous without the row's repo cell: the same id string
 * admits `…-BATCH-PHANTOM-1-2-3-<hash>` as repo PHANTOM members 1,2,3 or repo
 * PHANTOM-1 members 2,3 — and even a non-digit repo leaves the last member
 * absorbable (`…-BATCH-PHANTOM-SECRETS-7-8-9-<hash>` reads as repo
 * PHANTOM-SECRETS-7 members 8,9). Each repo hint anchors the parse the same
 * repo-anchored grammar merge-plan's titleOrigins and rebase-plan's
 * batchJobPrs use, so every member counts under the right repo (an
 * `owner/name` cell resolves to its short name, matching `ctx.repo`). A hint
 * can only match when it IS the embedded repo, so several candidate cells per
 * row are safe to try. Rows with no matching hint keep the greedy unanchored
 * read — under-counting a larger batch rather than inventing PRs.
 */
function rebaseBatchMembers(jobId: string, repoHints: readonly (string | null | undefined)[]): { repo: string; members: string[] } | null {
  if (!/^RQ-REBASE-BATCH-/i.test(jobId)) return null;
  for (const hint of repoHints) {
    const repo = hint?.split('/').pop()?.trim();
    if (!repo) continue;
    const anchored = new RegExp(`^RQ-REBASE-BATCH-${escapeRe(repo)}-(\\d{1,7}(?:-\\d{1,7})*)-[0-9a-f]{6}$`, 'i').exec(jobId);
    if (anchored !== null) return { repo: repo.toUpperCase(), members: anchored[1]!.split('-') };
  }
  const batch = REBASE_BATCH_RE.exec(jobId) ?? REBASE_BATCH_ONE_RE.exec(jobId);
  return batch === null ? null : { repo: batch[1]!.toUpperCase(), members: batch[2]!.split('-') };
}

/**
 * Distinct PRs named by job IDs in ready.tsv. A parked rebase job still
 * counts even when the row lacks the lane required by parseReadyTsv.
 * queuegen's `<base id>-retry<N>` rebase retries count toward the base
 * job's PRs — a retry is the same conflict, not a new one.
 */
export function conflictingPrIds(readyTsvText: string): Set<string> {
  const prs = new Set<string>();
  let idColumn: number | null = null;
  let statusColumn = -1;
  let repoColumn = -1;
  for (const raw of readyTsvText.split('\n')) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const cells = raw.trimEnd().split('\t').map(cell => cell.trim());
    const header = readyTsvHeader(cells);
    if (header !== null) {
      idColumn = header.indexOf('id');
      statusColumn = header.indexOf('status');
      repoColumn = header.indexOf('repo');
      continue;
    }
    const first = cells[0] ?? '';
    const positionalStatus = KNOWN_STATUSES.has(first.toUpperCase()) || parkedCell(first);
    const keyed = first.includes('=');
    const status = idColumn !== null ? (statusColumn >= 0 ? cells[statusColumn] : undefined)
      : keyed ? cells.find(cell => KEYED_STATUS.test(cell))?.replace(KEYED_STATUS, '')
      : positionalStatus ? first : undefined;
    // A later draft counted only READY. That drops waiting, blocked and held
    // rows an earlier draft still requires, so those queued statuses stay.
    if (status && !QUEUED_CONFLICT_STATUSES.has(status.toUpperCase()) && !parkedCell(status)) continue;
    const id = idColumn !== null ? cells[idColumn]
      : keyed ? cells.find(cell => KEYED_JOB_ID.test(cell))
      : positionalStatus ? cells[1]
      : first;
    // The row's repo evidence, in each dialect's own slots: the header's repo
    // column; a keyed repo/repository/project cell (also honored alongside a
    // positional row); the positional repo field — index 4 after a leading
    // status (generic export and the dispatcher's status-first parked shape
    // agree), index 1 on job-first dispatcher rows (`job repo lane tier
    // prompt`) with index 3 covering the generic `id pool tier repo title`
    // export. A hint anchors only when it is the id's embedded repo, so the
    // extra candidates are safe; rows with none keep the greedy read.
    const keyedRepo = cells.find(cell => KEYED_REPO.test(cell))?.replace(KEYED_REPO, '');
    const repoHints: (string | undefined)[] = idColumn !== null
      ? [repoColumn >= 0 ? cells[repoColumn] : undefined, keyedRepo]
      : keyed
        ? [keyedRepo]
        : positionalStatus
          ? [cells.length >= 5 ? cells[4] : undefined, keyedRepo]
          : [cells.length >= 5 ? cells[1] : undefined, cells.length >= 4 ? cells[3] : undefined, keyedRepo];
    const jobId = (id?.replace(KEYED_JOB_ID, '') ?? '').replace(RETRY_SUFFIX_RE, '');
    const batch = rebaseBatchMembers(jobId, repoHints);
    if (batch !== null) {
      for (const pr of batch.members) prs.add(`${batch.repo}-${pr}`);
      continue;
    }
    const match = REBASE_JOB_RE.exec(jobId);
    if (match) prs.add(`${match[1]!.toUpperCase()}-${match[2]!}`);
  }
  return prs;
}

/**
 * Count the journal's deduped outcome and closure rows inside the trailing
 * hour. An outcome row is itself a recorded merge, so in-window rows count
 * distinct merged PRs; a closure superseded by a same-key in-window merge
 * (mergedAt at or after closedAt — a close→reopen→merge lifecycle) never
 * counts, the same rule the community-seat and improve folds apply. Stamps
 * that do not parse or sit past the skew cannot prove they are in-window
 * and are skipped.
 */
export function outsidePrHourlyCounts(
  outcomes: readonly OutsidePrOutcomeJournalRow[],
  closures: readonly OutsidePrClosedJournalRow[],
  nowMs: number,
): { merges: number; closed: number } {
  const sinceMs = nowMs - OUTSIDE_PR_WINDOW_MS;
  const untilMs = nowMs + OUTSIDE_PR_FUTURE_SKEW_MS;
  const inWindow = (ms: number) => Number.isFinite(ms) && ms >= sinceMs && ms <= untilMs;
  const mergedAtByKey = new Map<string, number>();
  let merges = 0;
  for (const row of outcomes) {
    const ms = Date.parse(row.mergedAt);
    if (!inWindow(ms)) continue;
    merges += 1;
    mergedAtByKey.set(outsidePrJournalKey(row.repo, row.number), ms);
  }
  let closed = 0;
  for (const row of closures) {
    const ms = Date.parse(row.closedAt);
    if (!inWindow(ms)) continue;
    const mergeMs = mergedAtByKey.get(outsidePrJournalKey(row.repo, row.number));
    if (mergeMs !== undefined && mergeMs >= ms) continue;
    closed += 1;
  }
  return { merges, closed };
}

/**
 * Read the outside-PR outcome journal's bounded tail and count the trailing
 * hour's community merges and unmerged closures. Never throws: a missing or
 * unreadable journal is a state, not an exception — and an unmeasured one
 * reports null counts, never a guessed zero.
 */
async function readOutsidePrBoard(runsDir: string, nowMs: number): Promise<FleetBoardOutside> {
  const unmeasured = { mergesLastHour: null, closedLastHour: null, truncated: false };
  const read = await readLedgerTail(outsidePrOutcomeJournalPath(runsDir), OUTSIDE_PR_JOURNAL_MAX_BYTES);
  if (read.state === 'missing') return { state: 'missing', ...unmeasured };
  if (read.state !== 'read') return { state: 'unavailable', ...unmeasured };
  const parsed = parseOutsidePrOutcomeJournal(read.text, nowMs);
  const { merges, closed } = outsidePrHourlyCounts(parsed.outcomes, parsed.closures, nowMs);
  return { state: 'ok', mergesLastHour: merges, closedLastHour: closed, truncated: read.truncated };
}

function conflictTrend(history: readonly LeaderBoardConflictSample[]): { delta: number | null; trend: LeaderBoardConflictTrend } {
  const samples = history.filter((s) => Number.isSafeInteger(s.count));
  const latest = samples.at(-1);
  if (!latest || samples.length < 2) return { delta: null, trend: 'unknown' };
  const previous = samples.at(-2)!;
  const delta = latest.count - previous.count;
  const first = samples[0]!.count;
  return { delta, trend: latest.count > first ? 'rising' : latest.count < first ? 'falling' : 'flat' };
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

function parseBoard(text: string): LeaderBoardV1 | null {
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    if (raw['schema'] !== LEADER_BOARD_SCHEMA || typeof raw['generatedAt'] !== 'string') return null;
    return raw as unknown as LeaderBoardV1;
  } catch {
    return null;
  }
}

/** Bounded, symlink-refusing read of the board file. */
export async function readLeaderBoard(opts: { runsDir?: string } = {}): Promise<LeaderBoardRead> {
  const path = leaderBoardPath(opts.runsDir ?? defaultRunsDir());
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_BOARD_BYTES) return { status: 'unavailable', board: null };
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return { status: 'unavailable', board: null };
      offset += bytesRead;
    }
    const board = parseBoard(bytes.toString('utf8'));
    return board === null ? { status: 'unavailable', board: null } : { status: 'ok', board };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable', board: null };
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** Recover distinct prior observations that strictly precede this tick. */
function previousHistory(board: LeaderBoardV1 | null, nowMs: number): LeaderBoardConflictSample[] {
  if (!board || !Array.isArray(board.conflictingPrs?.history)) return [];
  const byTime = new Map<number, LeaderBoardConflictSample>();
  for (const sample of board.conflictingPrs.history) {
    if (sample === null || typeof sample !== 'object' || typeof sample.at !== 'string'
      || !Number.isSafeInteger(sample.count) || sample.count < 0) continue;
    const timestamp = Date.parse(sample.at);
    if (Number.isFinite(timestamp) && timestamp < nowMs) byTime.set(timestamp, sample);
  }
  return [...byTime.entries()].sort(([a], [b]) => a - b).map(([, sample]) => sample)
    .slice(-MAX_HISTORY);
}

// ---------------------------------------------------------------------------
// Build + write
// ---------------------------------------------------------------------------

async function buildLeaderBoard(runsDir: string, nowMs: number, previous: LeaderBoardConflictSample[],
  capacity: ReturnType<typeof readFleetResourcePlan>): Promise<LeaderBoardV1> {
  const at = new Date(nowMs);
  const [readySource, routerQueue, counts, needs, plan, outside] = await Promise.all([
    readSource(join(runsDir, 'queue', 'ready.tsv'), MAX_READY_BYTES, false),
    readSource(join(runsDir, 'queue', 'router-queue.md'), ROUTER_QUEUE_MAX_BYTES, false),
    getLaneQueueCounts({ runsDir, now: () => at }).then(
      (report) => ({ state: 'ok' as const, report }),
      () => ({ state: 'unavailable' as const, report: null }),
    ),
    Promise.resolve().then(() => {
      try { return readNeedsMason({ runsDir }); } catch { return { status: 'unavailable' as const, items: [] }; }
    }),
    capacity.catch(() => null),
    readOutsidePrBoard(runsDir, nowMs).catch(() => ({ state: 'unavailable' as const, mergesLastHour: null, closedLastHour: null, truncated: false })),
  ]);

  const depthRead = readySource.state === 'healthy' && routerQueue.state !== 'degraded'
    ? readyRowsForDepthReport(readySource.text, routerQueue.text) : null;
  // A truncated parse counts only a prefix — the tier tally reports unknown.
  const depthRows = depthRead !== null && !depthRead.truncated ? depthRead.rows : null;
  const lanes: LeaderBoardLane[] = (counts.report?.lanes ?? []).map((row) => ({
    lane: row.lane,
    ready: row.ready,
    parked: row.parked,
    running: row.running,
    mergesLastHour: row.merges,
    oldestWaitSeconds: row.oldestWaitSeconds,
  }));
  for (const row of plan?.lanes ?? []) {
    const lane = lanes.find(lane => lane.lane === row.lane);
    if (lane) lane.running = row.running ?? lane.running;
    else if (row.running !== null) lanes.push({ lane: row.lane, ready: null, parked: null, running: row.running, mergesLastHour: null, oldestWaitSeconds: null });
  }

  const conflictCount = readySource.state === 'healthy' ? conflictingPrIds(readySource.text).size : null;
  const history = conflictCount === null ? previous : [
    ...previous.filter(sample => Date.parse(sample.at) < nowMs),
    { at: at.toISOString(), count: conflictCount },
  ].slice(-MAX_HISTORY);
  // An unmeasured count reports unknown — never a trend computed on stale samples.
  const { delta, trend } = conflictCount === null ? { delta: null, trend: 'unknown' as const } : conflictTrend(history);

  return sanitizePublicJson({
    schema: LEADER_BOARD_SCHEMA,
    generatedAt: at.toISOString(),
    lanes,
    resourcePlan: plan && {
      lanes: plan.lanes.map(({ lane, running, target_concurrency }) => ({ lane, running, target_concurrency })),
      deadlines: [
        ...plan.allowances.flatMap(({ id, label, lane, unit, deadline_at, projected_waste_at_deadline }) =>
          deadline_at === null ? [] : [{ id, label, lane, unit, deadline_at, projected_waste_at_deadline }]),
        ...(plan.reset_bank_deadlines ?? []).map(({ count, kind, expires_at }, index) => ({
          id: `codex-reset-bank-${index}`, label: `Codex reset bank · ${count} × ${kind}`, lane: 'codex-personal',
          unit: 'resets', deadline_at: expires_at, projected_waste_at_deadline: null,
        })),
      ].sort((a, b) => Date.parse(a.deadline_at) - Date.parse(b.deadline_at)),
    },
    queueDepthByTier: depthRows === null ? null : queueDepthByTier(depthRows),
    mergesLastHour: counts.report?.totals.merges ?? null,
    conflictingPrs: { count: conflictCount, delta, trend, history },
    needsMason: { status: needs.status, count: needs.items.length, items: needs.items.slice(0, MAX_NEEDS_ITEMS) },
    outside,
    sources: {
      readyTsv: readySource.state,
      queueCounts: counts.state,
      needsMason: needs.status,
    },
  }) as LeaderBoardV1;
}

/**
 * Record this tick's board. Reads the previous board first (for the conflict
 * trend), builds, then writes atomically (0600 temp + rename into a 0700
 * coordination dir). Never throws: a failure degrades this sample only.
 */
export async function recordLeaderBoard(opts: { runsDir?: string; nowMs?: number; readCapacity?: typeof readFleetResourcePlan } = {}): Promise<LeaderBoardRecordResult> {
  const runsDir = opts.runsDir ?? defaultRunsDir();
  const path = leaderBoardPath(runsDir);
  try {
    if (!isAbsolute(runsDir)) return { wrote: false, path, reason: 'runs dir is not absolute' };
    const nowMs = opts.nowMs ?? Date.now();
    const previous = previousHistory((await readLeaderBoard({ runsDir })).board, nowMs);
    const board = await buildLeaderBoard(runsDir, nowMs, previous, (opts.readCapacity ?? readFleetResourcePlan)(runsDir, nowMs));
    const dir = join(runsDir, 'coordination');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, `${JSON.stringify(board, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      await rename(temp, path);
    } finally {
      await unlink(temp).catch(() => undefined);
    }
    return { wrote: true, path, board };
  } catch (error) {
    return { wrote: false, path, reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown' };
  }
}
