/**
 * `fleet_agent_follow` MCP adapter — a re-export shim. The parser, reader
 * and bounded watch live in `src/core/agents/bus-follow-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_follow`) validate identically and can never disagree
 * on an argument rule, a filter's meaning or a watch's honest coverage.
 * See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  AGENT_BUS_FOLLOW_MAX_MS, AGENT_BUS_FOLLOW_MAX_RECORDS,
  parseAgentBusFollowArgs, readAgentBusFollow,
} from '../core/agents/bus-follow-mcp.js';
import type {
  AgentBusFollowArgs, AgentBusFollowDeps, AgentBusFollowOutcome, AgentBusFollowReport,
} from '../core/agents/bus-follow-mcp.js';

export const MAX_FLEET_AGENT_FOLLOW_MS = AGENT_BUS_FOLLOW_MAX_MS;
export const MAX_FLEET_AGENT_FOLLOW_RECORDS = AGENT_BUS_FOLLOW_MAX_RECORDS;

export type FleetAgentFollowArgs = AgentBusFollowArgs;
export type FleetAgentFollowDeps = AgentBusFollowDeps;
export type FleetAgentFollowOutcome = AgentBusFollowOutcome;
export type FleetAgentFollowResult = AgentBusFollowReport;

/** Validate MCP arguments into the shared bounded follow — the shared core parser. */
export function parseFleetAgentFollowArgs(args: Record<string, unknown>): FleetAgentFollowArgs | null {
  return parseAgentBusFollowArgs(args);
}

/**
 * One bounded follow through the shared `followAgentBus` projection — the
 * identical watch `phm agents bus follow` streams and
 * `ashlr_agent_bus_follow` serves, so filters, cursors and honest
 * coverage can never diverge between the surfaces. The fleet signature
 * keeps `signal` second and `deps` third exactly as the server has
 * always called it.
 */
export function readFleetAgentFollow(
  args: FleetAgentFollowArgs,
  signal?: AbortSignal,
  deps: FleetAgentFollowDeps = {},
): Promise<FleetAgentFollowResult> {
  return readAgentBusFollow(args, deps, signal);
}
