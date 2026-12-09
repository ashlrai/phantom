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
 * `seat` and `key` are the only arguments, both optional and
 * conjunctive — the `phm bots seats --seat|--key` read filters
 * `filterBotSeatsRoster`/`filterBotSeatsRosterByClaimKey` apply:
 * `seat` keeps only rows whose config seat id or bus participantId
 * exactly equals the ref (the roster filter matches both spellings, so
 * the arg takes the printable routing-label bound every bus read's ref
 * arguments share rather than the narrower seat-id grammar the
 * handoff plan's `seat` filter enforces), and `key` keeps only seats
 * holding at least one live claim whose key overlaps that v2 claim key
 * under the shared `claimKeysOverlap` verdict — a `team:`/`board:`-shaped
 * key the grammar cannot parse is refused up front, and a key no seat's
 * claims touch answers an honest empty `seats` list, never a fabricated
 * row. Every seat, fleet, runs and node root stays server-owned, so
 * unknown keys, caller roots, paths and working
 * directories are refused before the roster read runs. Read-only:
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
 * records never passes as complete coverage — the filters narrow,
 * never fabricate, so the count stays the unfiltered read's verified
 * total. Seat ids, participant ids,
 * claim keys and owners are routing labels, never authenticated
 * identities; quota evidence is measured or unknown-with-reason, never
 * an invented zero, and the roster grants no claim, release, dispatch
 * or execution authority.
 */
import { filterBotSeatsRoster, filterBotSeatsRosterByClaimKey, readBotSeats, type BotSeatsRoster } from '../bots/seats.js';
import { parseClaimKey } from './bus-v2-schema.js';

/** The printable-label bound every bus read's ref arguments share — `seat` may name a config seat id or a bus participantId, both printable routing labels. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const BOT_SEATS_KEYS = new Set(['seat', 'key']);

/** The `phm bots seats --seat|--key` read filters as MCP arguments — both optional and conjunctive. */
export interface AgentBusBotSeatsArgs {
  /** Keep only roster rows whose seat id or bus participantId exactly equals this ref — the `filterBotSeatsRoster` match `phm bots seats --seat` applies; a ref matching nothing returns an honest empty seats list. */
  seat?: string;
  /** Keep only seats holding at least one live claim whose key overlaps this v2 claim key — the `claimKeysOverlap` verdict `phm bots seats --key` applies; a value `parseClaimKey` rejects is refused. */
  key?: string;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `seat`
 * and `key` are the only keys — every other argument, caller roots
 * included, is refused before the roster read runs. `seat` takes the
 * printable routing-label bound (it may name a participantId, wider
 * than the seat-id grammar), `key` a v2 claim key `parseClaimKey`
 * accepts — the same grammar `phm bots seats --key` enforces.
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

/**
 * One fleet-wide seat roster through the shared `readBotSeats` read —
 * the identical seat views `phm bots seats` computes, minus the
 * lifecycle persist that makes the CLI roster read a write — narrowed
 * by the same `filterBotSeatsRoster`/`filterBotSeatsRosterByClaimKey`
 * post-filters the CLI's `--seat`/`--key` flags apply, in the same
 * order, so a filtered roster here names exactly the rows
 * `phm bots seats --seat <ref> --key <key>` prints. A filter selects
 * seats, never narrows a seat's own claims, in-flight jobs, handoffs,
 * quota evidence or lifecycle state, and `handoffsSkipped` stays the
 * unfiltered read's verified count either way.
 * `persisted: false` stays on every ok result as the explicit contract
 * that this surface never mutates seat state. Non-ok results pass
 * through untouched: a throwing roster read answers `unavailable`
 * rather than an invented empty roster.
 */
export async function readAgentBusBotSeats(
  args: AgentBusBotSeatsArgs = {},
  deps: AgentBusBotSeatsDeps = {},
): Promise<AgentBusBotSeatsResult> {
  const seats = deps.seats ?? (() => readBotSeats());
  const meta: AgentBusBotSeatsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    let roster = await seats();
    if (args.seat !== undefined) roster = filterBotSeatsRoster(roster, args.seat);
    if (args.key !== undefined) roster = filterBotSeatsRosterByClaimKey(roster, args.key);
    return {
      ...meta, schema: 'phantom-bot-seats.v1' as const, persisted: false as const,
      seats: roster.seats.map(({ secretHandle: _handle, adapter: _adapter, ...entry }) => entry),
      handoffsSkipped: roster.handoffsSkipped,
    };
  } catch {
    return { ...meta, status: 'unavailable' as const, reason: 'bot-seat-roster-unreadable' as const };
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
