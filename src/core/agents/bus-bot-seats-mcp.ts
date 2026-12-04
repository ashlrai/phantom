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
 * No arguments: the seat store (`~/.phantom/bots`), the fleet
 * coordination root, the runs dir and the node store all stay
 * server-owned, so unknown keys, caller roots, paths and working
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
 * records never passes as complete coverage. Seat ids, participant ids,
 * claim keys and owners are routing labels, never authenticated
 * identities; quota evidence is measured or unknown-with-reason, never
 * an invented zero, and the roster grants no claim, release, dispatch
 * or execution authority.
 */
import { readBotSeats, type BotSeatsRoster } from '../bots/seats.js';

/** The roster takes no caller input — every seat, fleet, runs and node root stays server-owned. */
export type AgentBusBotSeatsArgs = Record<string, never>;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Any key —
 * caller roots, filters, limits — is refused before the roster read runs.
 */
export function parseAgentBusBotSeatsArgs(args: Record<string, unknown>): AgentBusBotSeatsArgs | null {
  return Object.keys(args).length === 0 ? {} : null;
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
 * lifecycle persist that makes the CLI roster read a write.
 * `persisted: false` stays on every ok result as the explicit contract
 * that this surface never mutates seat state. Non-ok results pass
 * through untouched: a throwing roster read answers `unavailable`
 * rather than an invented empty roster.
 */
export async function readAgentBusBotSeats(
  deps: AgentBusBotSeatsDeps = {},
): Promise<AgentBusBotSeatsResult> {
  const seats = deps.seats ?? (() => readBotSeats());
  const meta: AgentBusBotSeatsMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  try {
    const roster = await seats();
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
  return readAgentBusBotSeats();
}
