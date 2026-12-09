/**
 * `fleet_bot_seats` MCP adapter — a re-export shim. The parser, reader and
 * seat roster live in `src/core/agents/bus-bot-seats-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_bot_seats`) validate identically and can never
 * disagree on the argument rule, the stripped fields or the honest
 * verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  parseAgentBusBotSeatsArgs, readAgentBusBotSeats,
} from '../core/agents/bus-bot-seats-mcp.js';
import type {
  AgentBusBotSeatsArgs, AgentBusBotSeatsDeps, AgentBusBotSeatsResult, AgentBusBotSeatEntry,
} from '../core/agents/bus-bot-seats-mcp.js';

export type FleetBotSeatsArgs = AgentBusBotSeatsArgs;
export type FleetBotSeatsDeps = AgentBusBotSeatsDeps;
export type FleetBotSeatEntry = AgentBusBotSeatEntry;
export type FleetBotSeatsResult = AgentBusBotSeatsResult;

/** Validate MCP arguments into the shared roster read — the shared core parser. */
export function parseFleetBotSeatsArgs(args: Record<string, unknown>): FleetBotSeatsArgs | null {
  return parseAgentBusBotSeatsArgs(args);
}

/**
 * One fleet-wide seat roster through the shared `readBotSeats` read —
 * the shared core read `ashlr_agent_bus_bot_seats` runs identically,
 * `seat`/`key` narrowing the same rows the CLI's `--seat`/`--key`
 * flags keep.
 */
export function readFleetBotSeats(
  args: FleetBotSeatsArgs = {},
  deps: FleetBotSeatsDeps = {},
): Promise<FleetBotSeatsResult> {
  return readAgentBusBotSeats(args, deps);
}
