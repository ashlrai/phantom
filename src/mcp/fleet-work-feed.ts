/**
 * `fleet_work_feed` MCP adapter: the bus v2 work-feed projection —
 * `readBusWorkFeed` + `projectBusWorkFeedView` + `sliceBusWorkFeedView`, the
 * same read `phm fleet work-feed`, `phm agents bus work feed` and GET
 * `/api/verse/agent-bus/work-feed` serve. Every filter validates through the
 * shared `parseBusWorkFeedQuery` contract, so an MCP client can never
 * disagree with the CLI or HTTP reads about what a value means; `to`/`owner`
 * resolve through the server-owned identity registry with the same
 * exact-label fallback. Read-only: no caller root, path or cwd is accepted —
 * the store and registry roots stay server-owned — and the tool never
 * claims, dispatches, executes or writes. Claims coordinate scope only and
 * grant no authority; unknown feed or hold state stays unknown, never an
 * empty list passed off as fact.
 *
 * The argument validation, feed read and paging all live in the shared
 * `src/core/agents/bus-work-feed-mcp.ts` adapter — the same implementation
 * `ashlr_agent_bus_work_feed` serves on the native `phm mcp` gateway — so the
 * isolated fleet server and the native gateway can never disagree on an
 * argument rule, a filter's meaning or a page's honest counts. This module
 * keeps only the fleet-facing names `fleet-server.ts` imports.
 */
import {
  AGENT_BUS_WORK_FEED_LIMIT_DEFAULT, AGENT_BUS_WORK_FEED_LIMIT_MAX,
  parseAgentBusWorkFeedArgs, readAgentBusWorkFeed,
  type AgentBusWorkFeedArgs, type AgentBusWorkFeedDeps,
} from '../core/agents/bus-work-feed-mcp.js';
import type { BusWorkFeedPaged, BusWorkFeedReadResult } from '../core/agents/bus-work-feed-read.js';

/** Largest `limit` the tool accepts — the shared feed page bound the CLI and HTTP reads use too. */
export const FLEET_WORK_FEED_LIMIT_MAX = AGENT_BUS_WORK_FEED_LIMIT_MAX;
export const FLEET_WORK_FEED_LIMIT_DEFAULT = AGENT_BUS_WORK_FEED_LIMIT_DEFAULT;

export type FleetWorkFeedArgs = AgentBusWorkFeedArgs;
export type FleetWorkFeedDeps = AgentBusWorkFeedDeps;

/** Validate MCP arguments into the shared feed query — the shared core parser. */
export function parseFleetWorkFeedArgs(args: Record<string, unknown>): FleetWorkFeedArgs | null {
  return parseAgentBusWorkFeedArgs(args);
}

/**
 * The filtered feed view sliced to `limit` newest jobs through the shared
 * `sliceBusWorkFeedView` — the shared core read `ashlr_agent_bus_work_feed`
 * runs identically.
 */
export function readFleetWorkFeed(
  args: FleetWorkFeedArgs,
  deps: FleetWorkFeedDeps = {},
): Promise<BusWorkFeedReadResult | BusWorkFeedPaged> {
  return readAgentBusWorkFeed(args, deps);
}
