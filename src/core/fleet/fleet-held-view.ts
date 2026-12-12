/**
 * `phm fleet held` item filters — the same narrowing vocabulary the
 * coordination board, inbox and returns reads apply, so an agent that
 * found a `fleet-held` item in the unified inbox can read exactly that
 * row's fold instead of the whole not-running list. Every dimension is a
 * stored row field — never a derived guess — and the dimensions AND
 * together; an empty or absent filter set is an unfiltered read.
 *
 * `--job` keeps only the three job kinds (`held_launch`,
 * `launched_no_finish`, `finished_no_publish`) whose `job_or_lane` strictly
 * equals the id — the same citation rule the unified inbox's fleet-held
 * source applies, where an idle lane names a lane, never a job, and cites
 * none. `--lane` is the mirror: only `idle_lane` rows whose `job_or_lane`
 * strictly equals the lane name. `--kind` keeps one of the four fold
 * kinds. `--contains` is the normalized case-insensitive needle every
 * sibling read's `--contains` produces, matched against the row's
 * `job_or_lane`, `kind`, `reason` and `unblock` — the fields the read
 * prints; the `since` stamp stays structured. `--since`/`--before` read
 * one [since, before) window on the row's `since` stamp — a row whose
 * start the fold kept none (null) or an unparseable one for never
 * matches a bounded read, the same positive-filter-requires-the-field
 * rule every other fleet read applies.
 */
import { parseSince } from './agent-messages.js';
import { LANE_ID_RE } from './runs-lane-targets.js';
import type { NotRunningKind, NotRunningRow } from './fleet-held.js';

const KINDS = new Set<NotRunningKind>(['held_launch', 'idle_lane', 'launched_no_finish', 'finished_no_publish']);
/** The job-id grammar `isFleetJobId` applies — `job_or_lane` carries it on the three job kinds. */
const JOB = /^[A-Za-z0-9][A-Za-z0-9._-]{2,79}$/;
const CONTAINS_MAX = 512;
/** The kinds whose `job_or_lane` names a job — `idle_lane` names a lane instead. */
const JOB_KINDS = new Set<NotRunningKind>(['held_launch', 'launched_no_finish', 'finished_no_publish']);

/** The resolved filter set `projectFleetHeld` applies to the fold's rows. */
export interface FleetHeldFilters {
  kind?: NotRunningKind;
  /** Exact job id; only the three job kinds can match. */
  job?: string;
  /** Exact lane name; only `idle_lane` rows can match. */
  lane?: string;
  /** Normalized case-insensitive needle over the row's printed text fields. */
  contains?: string;
  /** Inclusive lower bound on the row's `since` stamp, epoch ms. */
  since?: number;
  /** Exclusive upper bound on the row's `since` stamp, epoch ms. */
  before?: number;
}

/** The stringly flags the CLI hands the parser — the same names `FleetHeldFilters` resolves to. */
export interface FleetHeldFilterInput {
  kind?: string;
  job?: string;
  lane?: string;
  contains?: string;
  /** `15m`, `2h`, `1d`, epoch ms or an ISO time — the shared parseSince grammar. */
  since?: string;
  before?: string;
}

export type FleetHeldQuery = { ok: true; filters: FleetHeldFilters } | { ok: false };

function containsNeedle(value: string | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  if (value.trim() === '' || value.length > CONTAINS_MAX) return null;
  return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Shared validation for the `fleet held` flags; `now` anchors the relative
 * grammar once per read — the same rules `parseCoordinationReturnsFilters`
 * applies to the sibling returns read. `--since`/`--before` compose one
 * [since, before) window on each row's `since` stamp — a row stamped
 * exactly at `before` never matches, the same exclusive upper bound the
 * bus reads apply.
 */
export function parseFleetHeldFilters(input: FleetHeldFilterInput, now = Date.now()): FleetHeldQuery {
  const filters: FleetHeldFilters = {};
  if (input.kind !== undefined) {
    if (!KINDS.has(input.kind as NotRunningKind)) return { ok: false };
    filters.kind = input.kind as NotRunningKind;
  }
  if (input.job !== undefined) {
    if (!JOB.test(input.job)) return { ok: false };
    filters.job = input.job;
  }
  if (input.lane !== undefined) {
    if (!LANE_ID_RE.test(input.lane)) return { ok: false };
    filters.lane = input.lane;
  }
  if (input.since !== undefined) {
    const since = parseSince(input.since, now);
    if (since === null) return { ok: false };
    filters.since = since;
  }
  if (input.before !== undefined) {
    const before = parseSince(input.before, now);
    if (before === null) return { ok: false };
    filters.before = before;
  }
  const needle = containsNeedle(input.contains);
  if (needle === null) return { ok: false };
  if (needle !== undefined) filters.contains = needle;
  return { ok: true, filters };
}

const fold = (text: string): string => text.toLowerCase().replace(/\s+/g, ' ');

/**
 * One fold row against the resolved filters — the same slice rule the
 * coordination projections apply: exact structured matches on kind/job/
 * lane, the [since, before) window on the row's `since` stamp (a null or
 * unparseable stamp never satisfies a bounded read), and the needle as a
 * case-insensitive substring over the row's `job_or_lane`, `kind`,
 * `reason` and `unblock` — the fields the read prints.
 */
export function fleetHeldRowMatches(row: NotRunningRow, filters: FleetHeldFilters): boolean {
  if (filters.kind !== undefined && row.kind !== filters.kind) return false;
  if (filters.job !== undefined && !(JOB_KINDS.has(row.kind) && row.job_or_lane === filters.job)) return false;
  if (filters.lane !== undefined && !(row.kind === 'idle_lane' && row.job_or_lane === filters.lane)) return false;
  if (filters.since !== undefined || filters.before !== undefined) {
    const at = row.since === null ? NaN : Date.parse(row.since);
    if (!Number.isFinite(at)) return false;
    if (filters.since !== undefined && at < filters.since) return false;
    if (filters.before !== undefined && at >= filters.before) return false;
  }
  if (filters.contains !== undefined &&
      !fold(`${row.job_or_lane} ${row.kind} ${row.reason} ${row.unblock}`).includes(filters.contains)) return false;
  return true;
}

/** The fold's rows narrowed by the parsed filters, in the fold's own order. */
export function projectFleetHeld(rows: readonly NotRunningRow[], filters?: FleetHeldFilters): NotRunningRow[] {
  if (filters === undefined) return [...rows];
  return rows.filter(row => fleetHeldRowMatches(row, filters));
}
