/**
 * Agent-bus seat-handoffs MCP adapter: the fleet-wide bot-seat handoff
 * plan — `readSeatHandoffsPlan`, the same filtered read `phm bots
 * handoffs` serves. `ashlr_agent_bus_bot_seats` reports only the roster
 * (seatId, participantId, state, eligible, quota, acceptsNewWork —
 * never the pending records); the work-mine digest's `seats` section —
 * the same slice `phm agents bus work mine`, `ashlr_agent_bus_work` and
 * `fleet_agent_work` serve — narrows the plan to the seats one agent
 * denotes; and the unified inbox's `seats` source keeps only eligible
 * seats still carrying pending records as ranked inbox items. This tool
 * is the whole-roster read — every configured seat's projected
 * lifecycle state, handoff eligibility and pending (not yet journaled)
 * handoff records, including seats with nothing to move — under the
 * same optional filters the CLI flags apply. The result also carries
 * `notices`, the journaled notice-debt ledger the plan read joins —
 * every handoff whose bus or owner notice never confirmed, the set the
 * next apply retries — narrowed by the same `seat`/`job`/`key`/
 * `repo`/`contains` filters plus the `since`/`before` journaled-`createdAt`
 * window while `state`/`pending`/`eligible` leave it whole,
 * with `missing`/`unavailable` reporting the ledger's own honest status.
 *
 * Served twice off this one implementation: `fleet_seat_handoffs` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-seat-handoffs.ts` shim) and
 * `ashlr_agent_bus_seat_handoffs` on the native `phm mcp` gateway
 * (`handleAgentBusSeatHandoffsTool`), so the two surfaces can never
 * disagree on an argument rule, a filter's meaning or the plan's
 * honest verdicts. Before this tool the native gateway answered only
 * the per-agent slice — `ashlr_agent_bus_work`'s `seats` section lists
 * the seats one agent denotes and `ashlr_comms_inbox` flattens eligible
 * seats with pending records into ranked items — but no native read
 * answered the fleet-wide planning question an MCP-connected agent
 * actually asks: "which seats are draining or idle with work still to
 * hand off, which seats a work handoff would accept, and what held work would
 * move" — so it had to shell out to `phm bots handoffs` or reach for
 * the isolated fleet server's `fleet_seat_handoffs`.
 *
 * `seat`, `state`, `pending`, `eligible`, `job`, `key`, `repo`,
 * `contains`, `since` and `before` are
 * the only arguments, all optional and conjunctive — the
 * `SeatHandoffsPlanFilter` fields `phm bots handoffs
 * --seat|--state|--pending|--eligible|--ineligible|--job|--key|--repo|--contains|--since|--before`
 * share (`eligible` is the JSON boolean the CLI's `--eligible`/
 * `--ineligible` pair maps onto, `since`/`before` the shared bus time
 * grammar resolved to the epoch-ms window the notice ledger's journaled
 * `createdAt` narrows under — pending seat records carry no journal time
 * and are never windowed). `job` is the filter an MCP client could
 * never reproduce client-side: a `bus-claim` record matches only when the
 * work feed proves its claim key blocks that job, and that citation join
 * runs lazily inside the shared plan read; `key` narrows records by the
 * same overlap verdict `phm bots seats --key` applies — a `bus-claim` ref
 * on `claimKeysOverlap` directly, a `node-job` ref through the feed jobs
 * the key provably blocks; `repo` narrows records to the held work whose
 * claim-key scope names that `owner/name` repo under the shared
 * `claimKeyRepoMatch` verdict every bus `--repo` read applies — a
 * `bus-claim` ref decides on its own key text and a `node-job` ref, a job
 * id proving no repo, never matches. Every seat, fleet, runs and node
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
import { BOT_ID_PATTERN } from './bot-templates.js';
import { busReadContains } from './bus-unified.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { parseClaimKey } from './bus-v2-schema.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  readSeatHandoffsPlan,
  type SeatHandoffsPlan,
  type SeatHandoffsPlanFilter,
  type SeatState,
} from '../bots/seats.js';

/** The printable-label rule `job` shares — the same bound every bus read's `--job` validates. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;
const SEAT_HANDOFFS_STATES = ['active', 'draining', 'idle'] as const;

/** The `phm bots handoffs` dry-run filters as MCP arguments — every field optional, all conjunctive. */
export interface AgentBusSeatHandoffsArgs {
  /** Keep only the roster seat with this config seat id — the `BOT_ID_PATTERN` grammar every seats.json id satisfies, the same exact match `--seat` applies. */
  seat?: string;
  /** Keep only seats in this projected lifecycle state — the `--state` grammar; a selected entry still reports its honest eligible/handoffs. */
  state?: SeatState['state'];
  /** Keep only seats still carrying pending handoff records — the `--pending` flag; false keeps only seats carrying none. */
  pending?: boolean;
  /** Keep only seats with this work-handoff eligibility verdict — true the seats a work handoff would accept, false the seats it would refuse (notice-debt retries aside); the `--eligible`/`--ineligible` pair as one JSON boolean. */
  eligible?: boolean;
  /** Keep only records whose held work is this job — a `node-job` ref equal to the id or a `bus-claim` key the work feed proves blocks it, the `--job` rule. */
  job?: string;
  /** Keep only records whose held work provably overlaps this v2 claim key — a `bus-claim` ref on the shared `claimKeysOverlap` verdict, a `node-job` ref through the feed jobs the key blocks, the `--key` rule. */
  key?: string;
  /** Keep only records whose held work provably scopes to this repo — the normalized `owner/name` key `busWorkFeedRepoKey` returns, a `bus-claim` ref matching on `claimKeyRepoMatch` and a `node-job` ref never matching, the `--repo` rule. */
  repo?: string;
  /** Keep only records whose scrubbed ref/branch/pr text carries this needle — the `--contains` rule, normalized by `busReadContains`. */
  contains?: string;
  /** Keep only owed notice records journaled at or after this cutoff — the shared 15m/2h/1d/epoch-ms/ISO grammar resolved to epoch-ms, the `--since` rule; narrows the notice ledger only, never the pending seat records. */
  since?: number;
  /** Keep only owed notice records journaled strictly before this cutoff — the exclusive upper bound composing with `since` into one `[since, before)` window, the `--before` rule. */
  before?: number;
}

const SEAT_HANDOFFS_KEYS = new Set(['seat', 'state', 'pending', 'eligible', 'job', 'key', 'repo', 'contains', 'since', 'before']);

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional; unknown keys — caller roots, paths, working
 * directories and every other tool's arguments — are refused before the
 * store is touched. `seat` takes the seat-id grammar the roster schema
 * enforces, `state` one of the three projected lifecycle states,
 * `pending` and `eligible` JSON booleans (`pending` false keeps only
 * seats carrying no records, `eligible` the `--eligible`/`--ineligible`
 * verdict), `job` the printable routing-label bound every bus `--job`
 * read validates, `key` a v2 claim key `parseClaimKey` accepts — the
 * same grammar `phm bots handoffs --key` and `phm bots seats --key`
 * enforce — `repo` the `owner/name` slug `busWorkFeedRepoKey` accepts,
 * normalized to the lowercase key every bus `--repo` read shares, and
 * `contains` the bounded free-text needle
 * `busReadContains` normalizes.
 */
export function parseAgentBusSeatHandoffsArgs(args: Record<string, unknown>): AgentBusSeatHandoffsArgs | null {
  if (Object.keys(args).some(key => !SEAT_HANDOFFS_KEYS.has(key))) return null;
  const parsed: AgentBusSeatHandoffsArgs = {};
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
  const eligible = args.eligible;
  if (eligible !== undefined) {
    if (typeof eligible !== 'boolean') return null;
    parsed.eligible = eligible;
  }
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !BUS_LABEL.test(job)) return null;
    parsed.job = job;
  }
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    parsed.repo = normalized;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed[key] = resolved;
  }
  return parsed;
}

export interface AgentBusSeatHandoffsDeps {
  plan?: (filter: SeatHandoffsPlanFilter) => Promise<SeatHandoffsPlan>;
}

interface AgentBusSeatHandoffsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared plan union with the MCP envelope metadata on every member. */
export type AgentBusSeatHandoffsResult = AgentBusSeatHandoffsMeta & (
  | SeatHandoffsPlan
  | { status: 'unavailable'; reason: 'seat-handoff-plan-unreadable' }
);

/**
 * One fleet-wide seat-handoff plan through the shared
 * `readSeatHandoffsPlan` read — the identical filtered projection
 * `phm bots handoffs` runs, so per-seat states, eligibility verdicts,
 * deterministic handoff ids, pending record contents and the `job`
 * filter's work-feed citation join can never diverge between the CLI,
 * the fleet tool and this one. A throwing plan read reports
 * `unavailable` with its own reason — the same honesty `work mine`'s
 * seats section applies — never an empty roster passed off as fact.
 */
export async function readAgentBusSeatHandoffs(
  args: AgentBusSeatHandoffsArgs = {},
  deps: AgentBusSeatHandoffsDeps = {},
): Promise<AgentBusSeatHandoffsResult> {
  const plan = deps.plan ?? readSeatHandoffsPlan;
  const meta: AgentBusSeatHandoffsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    return { ...meta, ...(await plan(args)) };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'seat-handoff-plan-unreadable' as const };
  }
}

/**
 * Execute one `ashlr_agent_bus_seat_handoffs` call on the native
 * gateway. Malformed arguments come back as an `{ error }` refusal
 * payload (the native pipeline flags it `isError`); a well-formed call
 * returns the handoff plan verbatim — `apply: false` stays on every ok
 * result and a throwing plan read keeps its own `unavailable` verdict
 * rather than an invented empty roster.
 */
export async function handleAgentBusSeatHandoffsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusSeatHandoffsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusSeatHandoffs(parsed);
}
