/**
 * `fleet_bus_stream` MCP adapter — a re-export shim. The parser, reader
 * and bounded watch live in `src/core/agents/bus-stream-mcp.ts` so the
 * isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_stream`) validate identically and can never disagree
 * on an argument rule, a filter's meaning or a watch's honest coverage.
 * See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  AGENT_BUS_STREAM_MAX_MS, AGENT_BUS_STREAM_MAX_RECORDS,
  parseAgentBusStreamArgs, readAgentBusStream,
} from '../core/agents/bus-stream-mcp.js';
import type {
  AgentBusStreamArgs, AgentBusStreamDeps, AgentBusStreamOutcome,
  AgentBusStreamRecord, AgentBusStreamReport,
} from '../core/agents/bus-stream-mcp.js';

export const MAX_FLEET_BUS_STREAM_MS = AGENT_BUS_STREAM_MAX_MS;
export const MAX_FLEET_BUS_STREAM_RECORDS = AGENT_BUS_STREAM_MAX_RECORDS;

export type FleetBusStreamArgs = AgentBusStreamArgs;
export type FleetBusStreamDeps = AgentBusStreamDeps;
export type FleetBusStreamOutcome = AgentBusStreamOutcome;
export type FleetBusStreamRecord = AgentBusStreamRecord;
export type FleetBusStreamResult = AgentBusStreamReport;

/** Validate MCP arguments into the shared bounded watch — the shared core parser. */
export function parseFleetBusStreamArgs(args: Record<string, unknown>): FleetBusStreamArgs | null {
  return parseAgentBusStreamArgs(args);
}

/**
 * One bounded raw-stream follow at the configured default root — the
 * identical watch `phm fleet bus-follow` streams, `phm comms bus watch`
 * pages and `ashlr_agent_bus_stream` serves, so filters, cursors and
 * honest coverage can never diverge between the surfaces. The fleet
 * signature keeps `signal` second and `deps` third exactly as the server
 * has always called its bounded readers.
 */
export function readFleetBusStream(
  args: FleetBusStreamArgs,
  signal?: AbortSignal,
  deps: FleetBusStreamDeps = {},
): Promise<FleetBusStreamResult> {
  return readAgentBusStream(args, deps, signal);
}
