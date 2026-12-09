/**
 * `fleet_subagent` MCP adapter — a re-export shim. The argument parser,
 * the op-discriminated list/result read, the envelope metadata and the
 * unavailable-on-throw honesty live in `src/core/subagent/subagent-mcp.ts`
 * so the isolated fleet server and the native `phm mcp` gateway
 * (`ashlr_subagent`) validate identically and can never disagree on an
 * argument rule, a record's fields or the honest verdicts. See that
 * module's header for the full contract — the result is the
 * `subagent.list.v1`/`subagent.result.v1` projection `phm subagent
 * list|result` serves plus MCP metadata.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts` and
 * the fleet tests import.
 */
import {
  parseSubagentArgs, readSubagentRecordTool,
} from '../core/subagent/subagent-mcp.js';
import type {
  SubagentArgs, SubagentDeps, SubagentResult,
} from '../core/subagent/subagent-mcp.js';

export { SUBAGENT_OPS as FLEET_SUBAGENT_OPS } from '../core/subagent/subagent-mcp.js';
export type FleetSubagentArgs = SubagentArgs;
export type FleetSubagentDeps = SubagentDeps;
export type FleetSubagentResult = SubagentResult;

/** The full read verdict — a well-formed call's projection, or the honest unavailable marker a throwing read reports. */
export type FleetSubagentRead =
  | SubagentResult
  | { status: 'unavailable'; op: SubagentArgs['op'] };

/** Validate MCP arguments into the shared op/parent/id window — the shared core parser. */
export function parseFleetSubagentArgs(args: Record<string, unknown>): FleetSubagentArgs | null {
  return parseSubagentArgs(args);
}

/**
 * One subagent record read through the shared op-discriminated
 * projection — the identical read `phm subagent list|result` and
 * `ashlr_subagent` run on the native gateway.
 */
export function readFleetSubagent(
  args: FleetSubagentArgs,
  deps: FleetSubagentDeps = {},
): Promise<FleetSubagentRead> {
  return readSubagentRecordTool(args, deps);
}
