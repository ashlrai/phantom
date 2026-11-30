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
import type { FleetBoardV1 } from './leader-journal.js';

export const LEADER_BOARD_SCHEMA = 'fleet.leader-board.v1' as const;
const LEADER_BOARD_FILE = 'leader-board.json';

const MAX_READY_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_BYTES = 256 * 1024;
/** Rolling conflict observations kept on the board (a few hours of ticks). */
const MAX_HISTORY = 96;
const MAX_NEEDS_ITEMS = 10;
/** Legacy depth bucket the ready-queue reader still counts. Not a router-queue writer tier. */
const LEGACY_DEPTH_TIERS = new Set(['low']);
/** RQ-REBASE-<REPO>-<pr number>-<head sha7> from queuegen (queuegen.rebaseId). */
const REBASE_JOB_RE = /^RQ-REBASE-(?!BATCH-)([A-Z0-9][A-Z0-9._-]*)-(\d{1,7})-(?:[0-9a-f]{7,40}|u[0-9a-f]{6})$/i;
/** Batch members use the same repo name syntax and end with a six-character hash. */
const REBASE_BATCH_RE = /^RQ-REBASE-BATCH-([A-Z0-9][A-Z0-9._-]*?)-((?:\d{1,7}-)*\d{1,7})-[0-9a-f]{6}$/i;
/** Numeric member list once a repo prefix has been peeled off a batch id. */
const REBASE_MEMBERS_RE = /^((?:\d{1,7}-)*\d{1,7})-[0-9a-f]{6}$/i;
/** queuegen retries a failed dirty rebase as `<base id>-retry<N>`; the suffix is attempt noise. */
const RETRY_SUFFIX_RE = /-retry\d+$/i;
const KEYED_JOB_ID = /^(?:id|job|job[._-]?id|task|name)=\s*/i;
const KEYED_STATUS = /^(?:status|state)=\s*/i;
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
export function readyRowsForDepth(text: string, routerQueue?: string): { status: string; tier?: string }[] {
  const kept = text.split('\n').filter((line) => {
    if (!line.trim() || line.trimStart().startsWith('#')) return true;
    const cells = line.split('\t');
    return !parkedCell(cells[0]) && !parkedCell(cells[2]);
  });
  const { rows, unhintedRows } = parseReadyTsv(kept.join('\n'), routerQueue, true);
  return [...rows, ...unhintedRows.map(({ tier }) => ({ status: 'READY', tier }))];
}

/**
 * Distinct PRs named by job IDs in ready.tsv. A parked rebase job still
 * counts even when the row lacks the lane required by parseReadyTsv.
 * queuegen's `<base id>-retry<N>` rebase retries count toward the base
 * job's PRs — a retry is the same conflict, not a new one.
 */
export function conflictingPrIds(readyTsvText: string): Set<string> {
  const prs = new Set<string>();
  const jobs: { id: string; repo: string | null }[] = [];
  const repos = new Set<string>();
  let idColumn: number | null = null;
  let statusColumn = -1;
  let repoColumn: number | null = null;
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
    const jobId = (id?.replace(KEYED_JOB_ID, '') ?? '').replace(RETRY_SUFFIX_RE, '').toUpperCase();
    const rawRepo = repoColumn !== null && repoColumn >= 0 ? cells[repoColumn]
      : keyed ? cells.find(cell => /^repo=/i.test(cell))?.replace(/^repo=/i, '')
      : positionalStatus ? cells[4] : cells[1];
    const repo = /^(?:[A-Za-z0-9._-]+\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rawRepo ?? '')
      ? rawRepo!.split('/').at(-1)!.toUpperCase() : null;
    jobs.push({ id: jobId, repo });
    if (repo) repos.add(repo);
    const single = REBASE_JOB_RE.exec(jobId);
    if (single) repos.add(single[1]!.toUpperCase());
  }
  // Numeric repo suffixes are ambiguous inside a batch ID. Prefer explicit
  // queue columns or repo names evidenced by singles, never prompt text.
  const knownRepos = [...repos].sort((a, b) => b.length - a.length);
  for (const { id: jobId, repo: rowRepo } of jobs) {
    const repo = [rowRepo, ...knownRepos].find(candidate => candidate !== null &&
      jobId.startsWith(`RQ-REBASE-BATCH-${candidate}-`) &&
      REBASE_MEMBERS_RE.test(jobId.slice(`RQ-REBASE-BATCH-${candidate}-`.length)));
    const batch = repo
      ? [jobId, repo, REBASE_MEMBERS_RE.exec(jobId.slice(`RQ-REBASE-BATCH-${repo}-`.length))![1]!]
      : REBASE_BATCH_RE.exec(jobId);
    if (batch) {
      const repoName = batch[1]!.toUpperCase();
      for (const pr of batch[2]!.split('-')) prs.add(`${repoName}-${pr}`);
      continue;
    }
    const match = REBASE_JOB_RE.exec(jobId);
    if (match) prs.add(`${match[1]!.toUpperCase()}-${match[2]!}`);
  }
  return prs;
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

/** The prior conflict history on disk — validated, never trusted past shape and bound. */
function previousHistory(board: LeaderBoardV1 | null, nowMs: number): LeaderBoardConflictSample[] {
  if (!board || !Array.isArray(board.conflictingPrs?.history)) return [];
  const byTime = new Map<number, LeaderBoardConflictSample>();
  for (const sample of board.conflictingPrs.history) {
    if (!sample || typeof sample.at !== 'string' || !Number.isSafeInteger(sample.count) || sample.count < 0) continue;
    const at = Date.parse(sample.at);
    if (Number.isFinite(at) && at <= nowMs) byTime.set(at, sample);
  }
  return [...byTime.entries()].sort(([a], [b]) => a - b).slice(-MAX_HISTORY).map(([, sample]) => sample);
}

// ---------------------------------------------------------------------------
// Build + write
// ---------------------------------------------------------------------------

async function buildLeaderBoard(runsDir: string, nowMs: number, previous: LeaderBoardConflictSample[],
  capacity: ReturnType<typeof readFleetResourcePlan>): Promise<LeaderBoardV1> {
  const at = new Date(nowMs);
  const [readySource, routerQueue, counts, needs, plan] = await Promise.all([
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
  ]);

  const depthRows = readySource.state === 'healthy' && routerQueue.state !== 'degraded'
    ? readyRowsForDepth(readySource.text, routerQueue.text) : null;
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
