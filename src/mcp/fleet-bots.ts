/**
 * `fleet_bots`/`fleet_bot` MCP adapter — a re-export shim. The parsers,
 * readers and PhantomBot projections live in
 * `src/core/agents/phantom-bot-mcp.ts` so the isolated fleet server and
 * the native `phm mcp` gateway (`ashlr_agent_bus_bots`/
 * `ashlr_agent_bus_bot`) validate identically and can never disagree on
 * the argument rule, the stripped fields or the honest verdicts. See
 * that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseAgentBusBotsArgs, parseAgentBusBotArgs,
  readAgentBusBots, readAgentBusBot,
} from '../core/agents/phantom-bot-mcp.js';
import type {
  AgentBusBotsArgs, AgentBusBotArgs, AgentBusBotsDeps, AgentBusBotsResult, AgentBusBotResult,
} from '../core/agents/phantom-bot-mcp.js';

export type FleetBotsArgs = AgentBusBotsArgs;
export type FleetBotArgs = AgentBusBotArgs;
export type FleetBotsDeps = AgentBusBotsDeps;
export type FleetBotsResult = AgentBusBotsResult;
export type FleetBotResult = AgentBusBotResult;

/** Validate MCP arguments into the shared roster read — the shared core parser. */
export function parseFleetBotsArgs(args: Record<string, unknown>): FleetBotsArgs | null {
  return parseAgentBusBotsArgs(args);
}

/** Validate MCP arguments into the shared detail read — the shared core parser. */
export function parseFleetBotArgs(args: Record<string, unknown>): FleetBotArgs | null {
  return parseAgentBusBotArgs(args);
}

/**
 * One fleet-wide PhantomBot roster through the shared `listPhantomBots`
 * read — the shared core read `ashlr_agent_bus_bots` runs identically.
 */
export function readFleetBots(
  args: FleetBotsArgs = {},
  deps: FleetBotsDeps = {},
): Promise<FleetBotsResult> {
  return readAgentBusBots(args, deps);
}

/**
 * One PhantomBot definition through the shared `readPhantomBot`/
 * `explainPhantomBot` reads — the shared core read
 * `ashlr_agent_bus_bot` runs identically.
 */
export function readFleetBot(
  args: FleetBotArgs,
  deps: FleetBotsDeps = {},
): Promise<FleetBotResult> {
  return readAgentBusBot(args, deps);
}
