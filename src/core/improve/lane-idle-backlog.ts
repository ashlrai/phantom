/**
 * Fleet lane idle-samples journal → self-improvement backlog items.
 *
 * The fleet-ledger sampler (fleet_ledger.py, driven by the
 * ai.ashlr.fleet-ledger launchd job on the Mac and the same machinery on
 * fleet nodes) appends one JSON object per pass to
 * <runs>/metrics/fleet-ledger-idle-samples.jsonl:
 *
 *   {"observedAt": "<ISO-8601 with offset>", "source": "<status.json path>",
 *    "lanes": [{"lane": "<name>", "running": <n|null>, "target": <n|null>,
 *               "held": <bool>}, ...]}
 *
 * Each row is one occupancy snapshot of queue/status.json: per lane the
 * running count, the slot target the dispatcher wants filled, and the
 * held flag. The sampler's own brief folds the same rows into a
 * per-lane idle_rate — the share of samples where target > 0 and
 * running == 0 — but that rate only ever reached the ledger report
 * someone had to open. Until now nothing in this repository read the
 * journal at all, so a lane that kept a positive target while running
 * nothing — a broken launch path, a routing gap, or an advertisement
 * the market never selects — looked like ordinary rows in a file
 * nobody opened. laneIdleBacklogItems carries the recorded snapshots
 * into discoverBacklog under the same definition the sampler publishes
 * (target > 0 with a numeric running count is an eligible sample;
 * running == 0 inside it is idle; held is recorded but, exactly as the
 * sampler's fold treats it, does not exclude a sample).
 *
 * Honesty rules, same as every other backlog source:
 *  - Read-only. The journal is read once through readLedgerTail's
 *    bounded no-follow tail; nothing is written and no network is
 *    touched. A missing, unreadable or oversized-tail-miss yields no
 *    items.
 *  - Rows count only under the writer's contract: a parseable
 *    observedAt inside the window, a lanes array, and lane entries
 *    whose lane name, target and running fields validate. Malformed
 *    lines, non-object rows and lanes failing the name shape are
 *    skipped, never guessed. running: null or non-numeric is UNKNOWN,
 *    never zero — such a sample is not eligible and cannot read idle.
 *  - The 'source' field names an absolute host path; it is never
 *    copied into items — prompts carry only the journal's runs-dir
 *    relative name.
 *  - Recurring means recorded across days: a lane emits only when its
 *    eligible samples reach the count bar, its idle share reaches the
 *    rate bar, and the evidence spans enough distinct UTC days — a
 *    single quiet stretch or a lane newly given a target never queues
 *    a session.
 *  - Truncation is stated, never hidden: when the bounded tail cuts
 *    older rows, every prompt says the counts are a lower bound.
 *  - Fleet machinery only: the journal describes this install's lanes
 *    and dispatcher, so items emit only when the backlog target's
 *    repository name is 'phantom' — the same last-segment rule the
 *    sibling fleet-evidence sources apply. Dedup is downstream: the
 *    item id hashes the lane identity — never counts, rates or
 *    timestamps — so a refresh re-derives the same id while the lane
 *    stays starved and a recovered lane simply stops re-adding.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CLOUD_REPO_PATTERN } from '../cloud/store.js';
import type { CloudBacklogItem } from '../cloud/types.js';
import { readLedgerTail } from '../router/outcomes.js';

/** Items one call may emit; the lane vocabulary is a dozen names at most. */
export const LANE_IDLE_BACKLOG_MAX_ITEMS = 8;
const LANE_IDLE_BACKLOG_ITEM_HARD_MAX = 25;
/** Evidence window: the sibling fleet-evidence convention. */
export const LANE_IDLE_WINDOW_HOURS = 168;
/**
 * Bounded tail of the append-only journal. At the observed ~10-minute
 * cadence a week of samples is about a megabyte; this covers many
 * times that, and prompts state any truncation as a lower bound.
 */
const LANE_IDLE_TAIL_BYTES = 8 * 1024 * 1024;
/**
 * Eligible samples (target > 0 with a numeric running count) a lane
 * needs inside the window before its idle share means anything —
 * roughly eight hours at the observed cadence.
 */
export const LANE_IDLE_MIN_ELIGIBLE = 48;
/** Idle share of eligible samples at which allocated capacity reads as lost, not bursty. */
export const LANE_IDLE_MIN_RATE = 0.5;
/** Distinct UTC days the eligible evidence must span — the recurring bar every sibling feed applies. */
export const LANE_IDLE_MIN_DAYS = 2;
/** Journal path under the runs dir, mirroring ROUTER_MARKET_LEDGER_RELATIVE's convention. */
export const LANE_IDLE_LEDGER_RELATIVE = join('metrics', 'fleet-ledger-idle-samples.jsonl');
/** The fleet's own repository label: lane evidence is this install's machinery, never another target's. */
const FLEET_REPO_NAME = 'phantom';
/** Lane identifiers the sampler writes (dispatchd lane names). */
const LANE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Backlog title cap mirrored from validBacklogItem; composed titles are truncated to it. */
const MAX_TITLE_CHARS = 200;
/** Distinct UTC days quoted inside one prompt before the rest is summarized. */
const MAX_PROMPT_DAYS = 4;

export interface LaneIdleItemsOptions {
  /** Backlog target in owner/name form; items emit only for the fleet's own repository. */
  repo: string;
  /** Runs dir holding metrics/fleet-ledger-idle-samples.jsonl; $ASHLR_RUNS_DIR wins when absolute, else ~/.ashlr-runs. */
  runsDir?: string;
  /** Home for the default runs dir (default: os.homedir()). */
  homeDir?: string;
  /** Evidence window in hours (default LANE_IDLE_WINDOW_HOURS). */
  windowHours?: number;
  /** Journal override (default: <runsDir>/metrics/fleet-ledger-idle-samples.jsonl). */
  journalPath?: string;
  /** Most items one call emits (default LANE_IDLE_BACKLOG_MAX_ITEMS, hard-capped). */
  limit?: number;
  /** Clock anchoring the window (default: now). */
  now?: Date;
}

/** The repository name the fleet machinery records: the last path segment, lowercased. */
function fleetRepoName(repo: string): string {
  return (repo.split('/').pop() ?? repo).trim().toLowerCase();
}

const sha = (value: string): string => createHash('sha256').update(value).digest('hex').slice(0, 16);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const dayOfMs = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Fold — one pass over the journal tail
// ---------------------------------------------------------------------------

/** Per-lane occupancy evidence accumulated inside the window. */
export interface LaneIdleCell {
  lane: string;
  /** Samples where the lane row carried a valid name, finite target and finite non-negative running. */
  seen: number;
  /** Seen samples with target > 0 — the sampler's eligibility rule. */
  eligible: number;
  /** Eligible samples with running === 0 — the sampler's idle rule. */
  idle: number;
  /** Seen samples flagged held — context only; held never gates eligibility, matching the sampler's fold. */
  held: number;
  /** Distinct UTC days the eligible samples landed on. */
  days: Set<string>;
  firstMs: number | null;
  lastMs: number | null;
}

export interface LaneIdleFold {
  lanes: Map<string, LaneIdleCell>;
}

const finiteCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * Pure: fold one journal tail into per-lane occupancy cells. Lines that
 * are not JSON objects, rows whose observedAt is missing/unparseable or
 * outside [nowMs - windowHours, nowMs], and lane entries failing the
 * writer's field contract are skipped; other shapes never reach the
 * fold. A lane row counts as seen only with a valid lane name, a finite
 * target and a finite non-negative running — running: null is unknown,
 * never zero, and cannot read idle.
 */
export function foldLaneIdleSamples(text: string, nowMs: number, windowHours: number): LaneIdleFold {
  const fold: LaneIdleFold = { lanes: new Map() };
  const since = nowMs - windowHours * 3_600_000;
  const until = nowMs;
  for (const line of text.split('\n')) {
    if (!line.includes('"lanes"')) continue;
    let row: unknown;
    try { row = JSON.parse(line); } catch { continue; }
    if (!isRecord(row) || !Array.isArray(row['lanes'])) continue;
    const observedAt = row['observedAt'];
    if (typeof observedAt !== 'string') continue;
    const atMs = Date.parse(observedAt);
    if (!Number.isFinite(atMs) || atMs < since || atMs > until) continue;
    const day = dayOfMs(atMs);
    for (const entry of row['lanes']) {
      if (!isRecord(entry)) continue;
      const lane = entry['lane'];
      if (typeof lane !== 'string' || !LANE.test(lane)) continue;
      const target = finiteCount(entry['target']);
      const running = finiteCount(entry['running']);
      if (target === null || running === null) continue;
      let cell = fold.lanes.get(lane);
      if (cell === undefined) {
        cell = { lane, seen: 0, eligible: 0, idle: 0, held: 0, days: new Set(), firstMs: null, lastMs: null };
        fold.lanes.set(lane, cell);
      }
      cell.seen += 1;
      cell.held += entry['held'] === true ? 1 : 0;
      cell.firstMs = cell.firstMs === null ? atMs : Math.min(cell.firstMs, atMs);
      cell.lastMs = cell.lastMs === null ? atMs : Math.max(cell.lastMs, atMs);
      if (target <= 0) continue;
      cell.eligible += 1;
      cell.days.add(day);
      if (running === 0) cell.idle += 1;
    }
  }
  return fold;
}

// ---------------------------------------------------------------------------
// Cells — recurring evidence only
// ---------------------------------------------------------------------------

/**
 * Pure: lanes whose idle share of eligible samples reaches the bar,
 * with enough eligible samples across enough distinct UTC days.
 * Sorted by idle share descending — the most starved allocation first —
 * then absolute idle count, then lane name.
 */
export function laneIdleCells(fold: LaneIdleFold): LaneIdleCell[] {
  return [...fold.lanes.values()]
    .filter((cell) =>
      cell.eligible >= LANE_IDLE_MIN_ELIGIBLE &&
      cell.days.size >= LANE_IDLE_MIN_DAYS &&
      cell.idle / cell.eligible >= LANE_IDLE_MIN_RATE)
    .sort((a, b) =>
      b.idle / b.eligible - a.idle / a.eligible ||
      b.idle - a.idle ||
      a.lane.localeCompare(b.lane));
}

// ---------------------------------------------------------------------------
// Item builders
// ---------------------------------------------------------------------------

const EVIDENCE = 'The evidence is metrics/fleet-ledger-idle-samples.jsonl under the fleet runs directory (~/.ashlr-runs or $ASHLR_RUNS_DIR): the fleet-ledger sampler (fleet_ledger.py on the ops side, the ai.ashlr.fleet-ledger launchd job on the Mac) appends one JSON object per pass — {"observedAt", "source", "lanes": [{"lane", "running", "target", "held"}]} — snapshotting queue/status.json\'s per-lane running count, slot target and held flag. The sampler\'s own brief folds the same rows into a per-lane idle_rate (the share of samples where target > 0 and running == 0) for the fleet ledger report; `phm fleet lane-slots --json` reads the live Fleet screen projection, `phm lanes health --json` reports per-lane call health over 12 h, and `phm fleet unfed --json` folds the work market\'s unfed_capacity rows — jobs waiting while lanes had free slots, the demand-side sibling of this occupancy history. Until this feed the journal had no reader in this repository at all.';

const NO_CHANGE = 'If the window has rolled forward, the lane was deliberately unstaffed or held for the whole stretch (a quota window that reset, a budget or credential hold, a lane retired from the fleet), the idle samples trace to a quiet queue rather than a broken lane, this checkout is not the fleet repository the journal describes, or the cause is owner-side — report no-change and name the evidence.';

const boundNote = (lowerBound: boolean): string =>
  lowerBound ? ' The journal tail was truncated at the bounded read, so these counts cover only the retained window — a lower bound, not the full window.' : '';

const daysText = (days: readonly string[]): string => {
  const shown = days.slice(0, MAX_PROMPT_DAYS).join(', ');
  return days.length > MAX_PROMPT_DAYS ? `${shown} (+${days.length - MAX_PROMPT_DAYS} more)` : shown;
};

const isoOrNull = (ms: number | null): string | null => ms === null ? null : new Date(ms).toISOString();

const pctText = (cell: LaneIdleCell): string => `${Math.round((cell.idle / cell.eligible) * 100)}%`;

function laneIdlePrompt(cell: LaneIdleCell, lowerBound: boolean): string {
  const days = [...cell.days].sort();
  const firstSeen = isoOrNull(cell.firstMs);
  const lastSeen = isoOrNull(cell.lastMs);
  const seenText = firstSeen === null || lastSeen === null ? ''
    : firstSeen === lastSeen ? ` Recorded ${firstSeen}.` : ` Recorded ${firstSeen} through ${lastSeen}.`;
  const heldNote = cell.held > 0 ? ` ${cell.held} of the lane's observed samples were flagged held.` : '';
  return [
    `Phantom's fleet lane '${cell.lane}' has run nothing in ${cell.idle} of ${cell.eligible} target-allocated samples (${pctText(cell)} idle) across ${days.length} UTC day(s) (${daysText(days)}) inside the last ${LANE_IDLE_WINDOW_HOURS} hours — the self-improvement work this backlog exists for.`,
    '',
    `Each sample row records the lane's running count, its slot target and its held flag; eligible means target > 0 with a numeric running count, and idle means running == 0 inside it — the same definition the fleet-ledger sampler publishes as idle_rate. ${cell.seen} samples carried the lane with known counts.${heldNote}${seenText}${boundNote(lowerBound)}`,
    '',
    EVIDENCE,
    '',
    `Find which side owns the starvation before changing anything: a lane whose target stays positive while running stays zero is either deliberately unstaffed — check queue/slots.json, models.json, budget-overrides.json and adaptive.json under the runs dir for held flags, retired lanes and zero targets, plus the HOLD markers — or its launch path is broken or never selected: cross-check \`phm fleet unfed --json\` for the rejection reason codes the market records against this lane (missing_capability, tier_unavailable, repo_unserved, quota_exhausted, auth_failed_or_zero_quota, provider_backoff), \`phm route explain --json\` for how route decisions treat it, and the lane advertisement readers in this repository's src/. A target the dispatcher keeps allocating to a lane that can never launch is itself the defect — fix what lives here (the spec producers, the advertisement readers and folds in src/) rather than the pinned sampler or dispatcher copies.`,
    '',
    `If the idle stretch traces to deliberate holds, a retired lane, a quiet queue or owner-side state, report no-change and name the evidence. ${NO_CHANGE}`,
  ].join('\n');
}

function laneIdleItem(cell: LaneIdleCell, repo: string, truncated: boolean): CloudBacklogItem {
  return {
    id: `fleet-lane-idle-${sha(`lane-idle:${cell.lane}`)}`,
    title: `Fleet lane ${cell.lane} idle in ${pctText(cell)} of target-allocated samples`.slice(0, MAX_TITLE_CHARS),
    prompt: laneIdlePrompt(cell, truncated),
    area: 'lane-idle',
    priority: 3,
    ...(CLOUD_REPO_PATTERN.test(repo) ? { repo } : {}),
  };
}

/**
 * Backlog items for lanes whose recorded occupancy keeps a positive
 * target while running nothing. Total: any read or fold failure yields
 * no items rather than throwing into discovery.
 */
export async function laneIdleBacklogItems(opts: LaneIdleItemsOptions): Promise<CloudBacklogItem[]> {
  try {
    const repo = opts.repo.trim();
    if (repo === '' || fleetRepoName(repo) !== FLEET_REPO_NAME) return [];
    const home = opts.homeDir ?? homedir();
    // Same precedence the sibling fleet-evidence feeds apply: explicit dir,
    // then an absolute ASHLR_RUNS_DIR, then ~/.ashlr-runs — a relative or
    // empty env value is never the process cwd.
    const envRuns = process.env['ASHLR_RUNS_DIR'];
    const runsDir = opts.runsDir ?? (envRuns !== undefined && envRuns.startsWith('/') ? envRuns : join(home, '.ashlr-runs'));
    const nowMs = (opts.now ?? new Date()).getTime();
    const windowHours = opts.windowHours ?? LANE_IDLE_WINDOW_HOURS;
    const path = opts.journalPath ?? join(runsDir, LANE_IDLE_LEDGER_RELATIVE);
    const tail = await readLedgerTail(path, LANE_IDLE_TAIL_BYTES);
    if (tail.state !== 'read') return [];
    const fold = foldLaneIdleSamples(tail.text, nowMs, windowHours);
    if (fold.lanes.size === 0) return [];
    const truncated = tail.truncated;
    const cells = laneIdleCells(fold);
    const limit = Math.max(1, Math.min(opts.limit ?? LANE_IDLE_BACKLOG_MAX_ITEMS, LANE_IDLE_BACKLOG_ITEM_HARD_MAX));
    return cells.slice(0, limit).map((cell) => laneIdleItem(cell, repo, truncated));
  } catch {
    return [];
  }
}
