/**
 * `fleet_bus_inbox` MCP adapter — a re-export shim. The parser, reader and
 * durable bus page live in `src/core/agents/bus-page-mcp.ts` so the isolated
 * fleet server and the native `phm mcp` gateway (`ashlr_agent_bus_page`)
 * validate identically and can never disagree on an argument rule, a
 * filter's meaning or a page's honest coverage. See that module's header
 * for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  AGENT_BUS_PAGE_READ_DEFAULT, AGENT_BUS_PAGE_READ_MAX,
  parseAgentBusPageArgs, readAgentBusPage,
} from '../core/agents/bus-page-mcp.js';
import type {
  AgentBusPageArgs, AgentBusPageDeps, AgentBusPageFilters, AgentBusPageResult,
} from '../core/agents/bus-page-mcp.js';

export const MAX_FLEET_BUS_INBOX_READ = AGENT_BUS_PAGE_READ_MAX;
export const DEFAULT_FLEET_BUS_INBOX_READ = AGENT_BUS_PAGE_READ_DEFAULT;

export type FleetBusInboxFilters = AgentBusPageFilters;
export type FleetBusInboxArgs = AgentBusPageArgs;
export type FleetBusInboxDeps = AgentBusPageDeps;
export type FleetBusInboxResult = AgentBusPageResult;

/** Validate MCP arguments into the shared durable bus page — the shared core parser. */
export function parseFleetBusInboxArgs(args: Record<string, unknown>): FleetBusInboxArgs | null {
  return parseAgentBusPageArgs(args);
}

/**
 * One durable bus page through the shared `scanBusInboxPage` read — the
 * identical page `phm comms bus read|watch`, `comms bus next` and the verse
 * raw page serve, so filters, cursors and honest counts can never diverge
 * between the surfaces.
 */
export const readFleetBusInbox = readAgentBusPage;
