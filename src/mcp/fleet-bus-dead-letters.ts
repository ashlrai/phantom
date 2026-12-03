/**
 * `fleet_bus_dead_letters` MCP adapter — a re-export shim. The parser,
 * reader and dead-letter page live in
 * `src/core/agents/bus-dead-letters-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_agent_bus_dead_letters`) validate
 * identically and can never disagree on the argument rule, a filter's
 * meaning or a page's honest counts. See that module's header for the full
 * contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  AGENT_BUS_DEAD_LETTERS_LIMIT_DEFAULT, AGENT_BUS_DEAD_LETTERS_LIMIT_MAX,
  parseAgentBusDeadLettersArgs, readAgentBusDeadLetters,
} from '../core/agents/bus-dead-letters-mcp.js';
import type {
  AgentBusDeadLettersArgs, AgentBusDeadLettersDeps, AgentBusDeadLettersFilters, AgentBusDeadLettersResult,
} from '../core/agents/bus-dead-letters-mcp.js';

/** Largest `limit` the tool accepts — the same bound `phm agents bus dead-letters --limit` keeps. */
export const FLEET_BUS_DEAD_LETTERS_LIMIT_MAX = AGENT_BUS_DEAD_LETTERS_LIMIT_MAX;
export const FLEET_BUS_DEAD_LETTERS_LIMIT_DEFAULT = AGENT_BUS_DEAD_LETTERS_LIMIT_DEFAULT;

export type FleetBusDeadLettersFilters = AgentBusDeadLettersFilters;
export type FleetBusDeadLettersArgs = AgentBusDeadLettersArgs;
export type FleetBusDeadLettersDeps = AgentBusDeadLettersDeps;
export type FleetBusDeadLettersResult = AgentBusDeadLettersResult;

/** Validate MCP arguments into the shared dead-letter page — the shared core parser. */
export function parseFleetBusDeadLettersArgs(args: Record<string, unknown>): FleetBusDeadLettersArgs | null {
  return parseAgentBusDeadLettersArgs(args);
}

/**
 * One dead-letter page through the shared `readBusDeadLetters` projection —
 * the shared core read `ashlr_agent_bus_dead_letters` runs identically.
 */
export function readFleetBusDeadLetters(
  args: FleetBusDeadLettersArgs,
  deps: FleetBusDeadLettersDeps = {},
): Promise<FleetBusDeadLettersResult> {
  return readAgentBusDeadLetters(args, deps);
}
