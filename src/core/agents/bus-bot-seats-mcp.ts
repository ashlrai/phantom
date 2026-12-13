/**
 * Agent-bus bot-seat roster MCP adapter: the fleet-wide seat view —
 * `readBotSeats`, the same seat-view projection `phm bots seats --json`
 * serves minus its persist-on-read lifecycle write, where
 * `fleet_seat_handoffs`/`ashlr_agent_bus_seat_handoffs` report only the
 * handoff plan (seatId, participantId, state, eligible, pending records)
 * and `ashlr_agent_bus_identities` joins only the seat participant labels
 * (participantId, provider, displayName, capabilities, wake, status), so
 * no native bus read answers "which seats can accept new work right now"
 * — per-seat quota evidence, projected lifecycle state, `acceptsNewWork`
 * and open claims/jobs — in one call. An MCP-connected agent planning a
 * handoff, checking whether a seat is drained or deciding where work
 * routes had to shell out to `phm` or reach for the isolated fleet
 * server.
 *
 * Served twice off this one implementation: `fleet_bot_seats` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bot-seats.ts`
 * shim) and `ashlr_agent_bus_bot_seats` on the native `phm mcp` gateway
 * (`handleAgentBusBotSeatsTool`), so the two surfaces can never disagree
 * on the argument rule, the stripped fields or the honest verdicts.
 *
 * `seat`, `key`, `state` and `acceptsNewWork` are the only arguments,
 * all optional and conjunctive — the same `phm bots seats
 * --seat|--key|--state|--accepts-new-work|--not-accepting-new-work` read
 * filters: `seat` keeps the roster rows whose seat id or bus
 * participantId exactly equals the ref, `key` keeps only seats holding
 * at least one live claim whose key overlaps the validated v2 claim key
 * under the shared `claimKeysOverlap` verdict, `state` keeps only rows
 * whose projected lifecycle state equals the value — the same
 * `SeatState['state']` vocabulary `phm bots handoffs --state` and
 * `fleet_seat_handoffs`' `state` apply — and `acceptsNewWork` keeps only
 * rows whose new-work admission verdict equals the boolean, the JSON
 * form of the CLI's `--accepts-new-work`/`--not-accepting-new-work`
 * pair (`true` the seats `seatMayClaim` would admit, `false` the seats
 * it would refuse — draining, idle or unmeasured-quota rows alike, each
 * still reporting its honest state and quota evidence). All narrow,
 * never fabricate: a ref, key, state or verdict matching nothing
 * returns the view with an empty `seats` list and the same
 * `handoffsSkipped` the unfiltered read reports.
 * Every other key — caller roots, paths, working directories and every
 * other tool's arguments — is refused before the roster read runs; the
 * seat store (`~/.phantom/bots`), the fleet coordination root, the runs
 * dir and the node store all stay server-owned. Read-only:
 * `readBotSeats` takes no writer lock and writes nothing — unlike
 * `listSeats`, which persists projected lifecycle transitions back to
 * seat-state.json, this projection never mutates seat state, releases
 * claims or sends notices. Seat `secretHandle` names and adapter
 * internals stay out of the result: handles are routing metadata,
 * never values the fleet surface echoes. A throwing roster read — an
 * unreadable or invalid roster, coordination table or node store —
 * reports `unavailable`, never an invented empty roster.
 * `handoffsSkipped` carries the shared read's verified damaged-journal
 * row count so a per-seat `handoffs` list covering only verified
 * records never passes as complete coverage. Seat ids, participant ids,
 * claim keys and owners are routing labels, never authenticated
 * identities; quota evidence is measured or unknown-with-reason, never
 * an invented zero, and the roster grants no claim, release, dispatch
 * or execution authority.
 */
import { parseClaimKey } from './bus-v2-schema.js';
import {
  filterBotSeatsRoster, filterBotSeatsRosterByAcceptsNewWork, filterBotSeatsRosterByClaimKey,
  filterBotSeatsRosterByState,
  readBotSeats, type BotSeatsRoster, type SeatState,
} from '../bots/seats.js';

/** The printable-label bound `seat` shares — the same bound every bus read's routing-label argument validates; it covers the whole match domain, seat ids and participantIds alike. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

/** The `phm bots seats --seat|--key|--state|--accepts-new-work|--not-accepting-new-work` read filters as MCP arguments — every field optional, all conjunctive. */
export interface AgentBusBotSeatsArgs {
  /** Keep only the roster seat this ref exactly names — a config seat id or bus participantId, the same exact match `phm bots seats --seat` applies. */
  seat?: string;
  /** Keep only seats holding at least one live claim whose key overlaps this v2 claim key — the `claimKeysOverlap` verdict `phm bots seats --key` applies. */
  key?: string;
  /** Keep only roster rows in this projected lifecycle state — the `--state` grammar `phm bots seats --state` and `phm bots handoffs --state` share. */
  state?: SeatState['state'];
  /** Keep only roster rows whose `acceptsNewWork` verdict equals this boolean — the JSON form of the CLI's `--accepts-new-work`/`--not-accepting-new-work` pair: true the seats `seatMayClaim` admits, false the seats it refuses. */
  acceptsNewWork?: boolean;
}

const BOT_SEATS_KEYS = new Set(['seat', 'key', 'state', 'acceptsNewWork']);
/** The three projected lifecycle states a `state` argument may name — the same vocabulary `fleet_seat_handoffs`' `state` validates. */
const BOT_SEATS_STATES = ['active', 'draining', 'idle'] as const;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional; unknown keys — caller roots, paths, working
 * directories and every other tool's arguments — are refused before the
 * roster read runs. `seat` takes the printable routing-label bound — a
 * superset of both grammars the exact match covers (the seat-id
 * `BOT_ID_PATTERN` and the participantId wake-target grammar), so a
 * configured participantId is never refused for its punctuation —
 * `key` a v2 claim key `parseClaimKey` accepts, the same grammar
 * `phm bots seats --key` enforces, `state` one of the three projected
 * lifecycle states and `acceptsNewWork` a JSON boolean.
 */
export function parseAgentBusBotSeatsArgs(args: Record<string, unknown>): AgentBusBotSeatsArgs | null {
  if (Object.keys(args).some(key => !BOT_SEATS_KEYS.has(key))) return null;
  const parsed: AgentBusBotSeatsArgs = {};
  const seat = args.seat;
  if (seat !== undefined) {
    if (typeof seat !== 'string' || !BUS_LABEL.test(seat)) return null;
    parsed.seat = seat;
  }
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
  }
  const state = args.state;
  if (state !== undefined) {
    if (typeof state !== 'string' || !(BOT_SEATS_STATES as readonly string[]).includes(state)) return null;
    parsed.state = state as SeatState['state'];
  }
  const acceptsNewWork = args.acceptsNewWork;
  if (acceptsNewWork !== undefined) {
    if (typeof acceptsNewWork !== 'boolean') return null;
    parsed.acceptsNewWork = acceptsNewWork;
  }
  return parsed;
}

export interface AgentBusBotSeatsDeps {
  seats?: () => Promise<BotSeatsRoster>;
}

interface AgentBusBotSeatsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** One roster seat minus the fields the bus surface never echoes: the
 * configured secret handle name and the adapter's internal status record. */
export type AgentBusBotSeatEntry = Omit<BotSeatsRoster['seats'][number], 'secretHandle' | 'adapter'>;

/** The shared roster union with the MCP envelope metadata on every member.
 * `handoffsSkipped` is the journal coverage count the shared read verifies:
 * damaged `handoffs.jsonl` rows the tolerant parse dropped, so the per-seat
 * `handoffs` lists cover only the records it verified — 0 on a clean or
 * absent journal, never an estimate. */
export type AgentBusBotSeatsResult = AgentBusBotSeatsMeta & (
  | { schema: 'phantom-bot-seats.v1'; persisted: false; seats: AgentBusBotSeatEntry[]; handoffsSkipped: number }
  | { status: 'unavailable'; reason: 'bot-seat-roster-unreadable' }
);

/** The ok member of `AgentBusBotSeatsResult` — envelope metadata plus the
 * stripped roster (`persisted: false` stays the explicit no-write contract). */
export type AgentBusBotSeatsOk = Extract<AgentBusBotSeatsResult, { schema: 'phantom-bot-seats.v1' }>;
/** The unavailable member of `AgentBusBotSeatsResult`. */
export type AgentBusBotSeatsUnavailable = Extract<AgentBusBotSeatsResult, { status: 'unavailable' }>;

/**
 * The filtered roster view every bot-seats surface shares: one
 * `readBotSeats` snapshot narrowed by the same `filterBotSeatsRoster`/
 * `filterBotSeatsRosterByClaimKey`/`filterBotSeatsRosterByState`/
 * `filterBotSeatsRosterByAcceptsNewWork` filters `phm bots seats
 * --seat|--key|--state|--accepts-new-work|--not-accepting-new-work`
 * applies, in the same conjunctive order, so a filtered read here names
 * the same rows the CLI would. The view keeps the unstripped seat rows —
 * `secretHandle` and `adapter` included — because the `--frame` block
 * renders the adapter status line; JSON surfaces strip them through
 * `agentBusBotSeatsResult`. Throws whatever the roster read throws so
 * each caller keeps its own honest verdict.
 */
export async function readAgentBusBotSeatsView(
  args: AgentBusBotSeatsArgs = {},
  deps: AgentBusBotSeatsDeps = {},
): Promise<BotSeatsRoster> {
  const seats = deps.seats ?? (() => readBotSeats());
  let view = await seats();
  if (args.seat !== undefined) view = filterBotSeatsRoster(view, args.seat);
  if (args.key !== undefined) view = filterBotSeatsRosterByClaimKey(view, args.key);
  if (args.state !== undefined) view = filterBotSeatsRosterByState(view, args.state);
  if (args.acceptsNewWork !== undefined) view = filterBotSeatsRosterByAcceptsNewWork(view, args.acceptsNewWork);
  return view;
}

/**
 * One filtered roster view as the shared bot-seats result: the MCP
 * envelope metadata, `persisted: false` and the seat rows minus
 * `secretHandle`/`adapter` — the identical strip `readAgentBusBotSeats`
 * applies, factored out so the fleet CLI's `--json` and both MCP tools
 * can never disagree on which fields the bus surface echoes.
 */
export function agentBusBotSeatsResult(view: BotSeatsRoster, generatedAt = new Date().toISOString()): AgentBusBotSeatsOk {
  return {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none', generatedAt,
    schema: 'phantom-bot-seats.v1' as const, persisted: false as const,
    seats: view.seats.map(({ secretHandle: _handle, adapter: _adapter, ...entry }) => entry),
    handoffsSkipped: view.handoffsSkipped,
  };
}

/** The shared unavailable verdict — a throwing roster read answers this on
 * every surface, never an invented empty roster. */
export function agentBusBotSeatsUnavailable(generatedAt = new Date().toISOString()): AgentBusBotSeatsUnavailable {
  return {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none', generatedAt,
    status: 'unavailable' as const, reason: 'bot-seat-roster-unreadable' as const,
  };
}

/**
 * One fleet-wide seat roster through the shared `readBotSeats` read —
 * the identical seat views `phm bots seats` computes, minus the
 * lifecycle persist that makes the CLI roster read a write — narrowed
 * by the same `filterBotSeatsRoster`/`filterBotSeatsRosterByClaimKey`/
 * `filterBotSeatsRosterByState`/`filterBotSeatsRosterByAcceptsNewWork`
 * filters the CLI's `--seat`/`--key`/`--state`/`--accepts-new-work`/
 * `--not-accepting-new-work` flags apply, so a filtered roster
 * here names the same rows the CLI would. `persisted: false` stays on
 * every ok result as the explicit contract that this surface never
 * mutates seat state. Non-ok results pass through untouched: a throwing
 * roster read answers `unavailable` rather than an invented empty
 * roster.
 */
export async function readAgentBusBotSeats(
  args: AgentBusBotSeatsArgs = {},
  deps: AgentBusBotSeatsDeps = {},
): Promise<AgentBusBotSeatsResult> {
  try {
    return agentBusBotSeatsResult(await readAgentBusBotSeatsView(args, deps));
  } catch {
    return agentBusBotSeatsUnavailable();
  }
}

/**
 * Execute one `ashlr_agent_bus_bot_seats` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * roster verbatim — `persisted: false` stays the explicit contract and
 * a throwing roster read keeps its own `unavailable` verdict rather
 * than an invented empty list.
 */
export async function handleAgentBusBotSeatsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusBotSeatsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusBotSeats(parsed);
}
