/**
 * `fleet_session_handoffs` MCP adapter — a re-export shim. The argument
 * parser, the server-owned index read and the projection live in
 * `src/core/agents/session-handoff-mcp.ts` so the isolated fleet server
 * and the native `phm mcp` gateway
 * (`ashlr_agent_bus_session_handoffs`) validate identically and can never
 * disagree on an argument rule, a filter's meaning or the journal's
 * honest verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  SESSION_HANDOFFS_NOTE, parseAgentBusSessionHandoffsArgs, readAgentBusSessionHandoffs,
} from '../core/agents/session-handoff-mcp.js';
import type { AgentBusSessionHandoffsArgs, AgentBusSessionHandoffsDeps } from '../core/agents/session-handoff-mcp.js';

export const NOTE = SESSION_HANDOFFS_NOTE;
export type FleetSessionHandoffsArgs = AgentBusSessionHandoffsArgs;
export type FleetSessionHandoffsDeps = AgentBusSessionHandoffsDeps;

/** Validate MCP arguments into the shared index read — the shared core parser. */
export function parseFleetSessionHandoffsArgs(args: Record<string, unknown>): FleetSessionHandoffsArgs | null {
  return parseAgentBusSessionHandoffsArgs(args);
}

/**
 * The fleet-wide session-handoff index through the shared
 * `listSessionHandoffs` read — the shared core read
 * `ashlr_agent_bus_session_handoffs` runs identically.
 */
export function readFleetSessionHandoffs(
  args: FleetSessionHandoffsArgs,
  deps: FleetSessionHandoffsDeps = {},
): unknown {
  return readAgentBusSessionHandoffs(args, deps);
}
