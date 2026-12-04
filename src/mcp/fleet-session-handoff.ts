/**
 * `fleet_session_handoff` MCP adapter — a re-export shim. The argument
 * parser, the server-owned journal read and the checkpoint projection
 * live in `src/core/agents/session-handoff-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_agent_bus_session_handoff`) validate identically and can never
 * disagree on an argument rule, a filter's meaning or the journal's
 * honest verdicts. See that module's header for the full contract.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and the
 * fleet tests import.
 */
import {
  SESSION_HANDOFF_NOTE, parseAgentBusSessionHandoffArgs, readAgentBusSessionHandoff,
} from '../core/agents/session-handoff-mcp.js';
import type { AgentBusSessionHandoffArgs, AgentBusSessionHandoffDeps } from '../core/agents/session-handoff-mcp.js';

export const NOTE = SESSION_HANDOFF_NOTE;
export type FleetSessionHandoffArgs = AgentBusSessionHandoffArgs;
export type FleetSessionHandoffDeps = AgentBusSessionHandoffDeps;

/** Validate MCP arguments into the shared journal read — the shared core parser. */
export function parseFleetSessionHandoffArgs(args: Record<string, unknown>): FleetSessionHandoffArgs | null {
  return parseAgentBusSessionHandoffArgs(args);
}

/**
 * One job's latest session-handoff checkpoint through the shared
 * `readSessionHandoff` journal read — the shared core read
 * `ashlr_agent_bus_session_handoff` runs identically.
 */
export function readFleetSessionHandoff(
  args: FleetSessionHandoffArgs,
  deps: FleetSessionHandoffDeps = {},
): unknown {
  return readAgentBusSessionHandoff(args, deps);
}
