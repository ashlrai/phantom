/**
 * `fleet_seat_handoffs` MCP adapter: the fleet-wide bot-seat handoff plan —
 * `readSeatHandoffsPlan`, the same filtered read `phm bots handoffs`
 * serves, where the unified inbox's `seats` source and
 * `phm agents bus work mine`'s `seats` section share the unfiltered
 * `planSeatHandoffs` projection and `fleet_agent_work` narrows it to one
 * agent's seats while `fleet_comms_inbox`'s seats source keeps only
 * eligible seats still carrying pending records as ranked inbox items;
 * this tool is the whole-roster read — every configured seat's projected
 * lifecycle state, handoff eligibility and pending (not yet journaled)
 * handoff records, including seats with nothing to move — under the same
 * optional filters the CLI flags apply.
 *
 * `seat`, `state`, `pending`, `job` and `contains` are the only
 * arguments, all optional and conjunctive — the `SeatHandoffsPlanFilter`
 * fields `phm bots handoffs --seat|--state|--pending|--job|--contains`
 * share. `job` is the filter an MCP client could never reproduce
 * client-side: a `bus-claim` record matches only when the work feed
 * proves its claim key blocks that job, and that citation join runs
 * lazily inside the shared plan read. Every seat, fleet, runs and node
 * root stays server-owned, so unknown keys, caller roots, paths and
 * working directories are refused before the plan runs. Read-only: the
 * plan takes no writer lock and writes nothing — unlike `phm bots
 * seats`, whose roster read persists lifecycle transitions, this
 * projection never mutates seat state, releases claims or sends
 * notices, and `apply: false` stays on every ok result. A throwing plan
 * read — an unreadable or invalid roster, coordination table, node
 * store or work feed — reports `unavailable`, never an invented empty
 * roster. Seat ids and participant ids are routing labels, never
 * authenticated identities; the plan grants no claim, release, dispatch
 * or execution authority.
 */
import { BOT_ID_PATTERN } from '../core/agents/bot-templates.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import {
  readSeatHandoffsPlan,
  type SeatHandoffsPlan,
  type SeatHandoffsPlanFilter,
  type SeatState,
} from '../core/bots/seats.js';

/** The printable-label rule `job` shares — the same bound every bus read's `--job` validates. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;
const SEAT_HANDOFFS_STATES = ['active', 'draining', 'idle'] as const;

/** The `phm bots handoffs` dry-run filters as MCP arguments — every field optional, all conjunctive. */
export interface FleetSeatHandoffsArgs {
  /** Keep only the roster seat with this config seat id — the `BOT_ID_PATTERN` grammar every seats.json id satisfies, the same exact match `--seat` applies. */
  seat?: string;
  /** Keep only seats in this projected lifecycle state — the `--state` grammar; a selected entry still reports its honest eligible/handoffs. */
  state?: SeatState['state'];
  /** Keep only seats still carrying pending handoff records — the `--pending` flag; false is the same as absent. */
  pending?: boolean;
  /** Keep only records whose held work is this job — a `node-job` ref equal to the id or a `bus-claim` key the work feed proves blocks it, the `--job` rule. */
  job?: string;
  /** Keep only records whose scrubbed ref/branch/pr text carries this needle — the `--contains` rule, normalized by `busReadContains`. */
  contains?: string;
}

const SEAT_HANDOFFS_KEYS = new Set(['seat', 'state', 'pending', 'job', 'contains']);

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional; unknown keys — caller roots, paths, working
 * directories and every other tool's arguments — are refused before the
 * store is touched. `seat` takes the seat-id grammar the roster schema
 * enforces, `state` one of the three projected lifecycle states,
 * `pending` a JSON boolean (`false` narrows nothing, the same as
 * absent), `job` the printable routing-label bound every bus `--job`
 * read validates and `contains` the bounded free-text needle
 * `busReadContains` normalizes.
 */
export function parseFleetSeatHandoffsArgs(args: Record<string, unknown>): FleetSeatHandoffsArgs | null {
  if (Object.keys(args).some(key => !SEAT_HANDOFFS_KEYS.has(key))) return null;
  const parsed: FleetSeatHandoffsArgs = {};
  const seat = args.seat;
  if (seat !== undefined) {
    if (typeof seat !== 'string' || !BOT_ID_PATTERN.test(seat)) return null;
    parsed.seat = seat;
  }
  const state = args.state;
  if (state !== undefined) {
    if (typeof state !== 'string' || !(SEAT_HANDOFFS_STATES as readonly string[]).includes(state)) return null;
    parsed.state = state as SeatState['state'];
  }
  const pending = args.pending;
  if (pending !== undefined) {
    if (typeof pending !== 'boolean') return null;
    parsed.pending = pending;
  }
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !BUS_LABEL.test(job)) return null;
    parsed.job = job;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  return parsed;
}

export interface FleetSeatHandoffsDeps {
  plan?: (filter: SeatHandoffsPlanFilter) => Promise<SeatHandoffsPlan>;
}

interface FleetSeatHandoffsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared plan union with the MCP envelope metadata on every member. */
export type FleetSeatHandoffsResult = FleetSeatHandoffsMeta & (
  | SeatHandoffsPlan
  | { status: 'unavailable'; reason: 'seat-handoff-plan-unreadable' }
);

/**
 * One fleet-wide seat-handoff plan through the shared
 * `readSeatHandoffsPlan` read — the identical filtered projection
 * `phm bots handoffs` runs, so per-seat states, eligibility verdicts,
 * deterministic handoff ids, pending record contents and the `job`
 * filter's work-feed citation join can never diverge between the CLI
 * and this tool. A throwing plan read reports `unavailable` with its
 * own reason — the same honesty `work mine`'s seats section applies —
 * never an empty roster passed off as fact.
 */
export async function readFleetSeatHandoffs(
  args: FleetSeatHandoffsArgs = {},
  deps: FleetSeatHandoffsDeps = {},
): Promise<FleetSeatHandoffsResult> {
  const plan = deps.plan ?? readSeatHandoffsPlan;
  const meta: FleetSeatHandoffsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await plan(args)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'seat-handoff-plan-unreadable' as const };
  }
}
