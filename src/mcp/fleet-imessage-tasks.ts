/**
 * `fleet_imessage_tasks` MCP adapter: re-export shim. The argument parser,
 * the ledger read, the queue-binding join, the whitelist row projection,
 * the fixed-code report envelope and the unavailable-on-throw honesty
 * live in `src/core/comms/imessage-tasks-mcp.ts` so the isolated fleet
 * server and the native `phm mcp` gateway
 * (`ashlr_comms_imessage_tasks`) validate identically and can never
 * disagree on the selector rule, the coverage markers or the honest
 * verdicts. See that module's header for the full contract — each row is
 * projected to job identity, peer/resource, state, claimKey, timestamps,
 * the sanitized transport receipt and the peer-reported result; the
 * envelope token, scope, format, result summary, handles, message bodies
 * and filesystem paths never leave, ledger presence is reported
 * separately, and a DONE result stays peer-reported and unverified.
 *
 * This module keeps only the fleet-facing names `fleet-server.ts`, the
 * Verse teammate-tasks API seam and the fleet tests import.
 */
import {
  DEFAULT_COMMS_IMESSAGE_TASKS, MAX_COMMS_IMESSAGE_TASKS,
  parseCommsImessageTasksArgs, readCommsImessageTasks,
} from '../core/comms/imessage-tasks-mcp.js';
import type { CommsImessageSourceState } from '../core/comms/imessage-evidence-mcp.js';
import type {
  CommsImessageLedgerState, CommsImessageTaskReceipt, CommsImessageTasksArgs,
  CommsImessageTasksDeps, CommsImessageTasksReport,
} from '../core/comms/imessage-tasks-mcp.js';

export const MAX_FLEET_IMESSAGE_TASKS = MAX_COMMS_IMESSAGE_TASKS;
export const DEFAULT_FLEET_IMESSAGE_TASKS = DEFAULT_COMMS_IMESSAGE_TASKS;

export type FleetImessageSourceState = CommsImessageSourceState;
export type FleetImessageLedgerState = CommsImessageLedgerState;
export type FleetImessageTasksArgs = CommsImessageTasksArgs;
export type FleetImessageTaskReceipt = CommsImessageTaskReceipt;
export type FleetImessageTasksReport = CommsImessageTasksReport;
export type FleetImessageTasksDeps = CommsImessageTasksDeps;

/**
 * Runtime argument validation identical to the native gateway's: only
 * `jobId` (an exact envelope-shaped id), the bounded `peer`/`state`/`kind`
 * selectors and `limit` are accepted; any other key — including caller
 * dir, root, cwd, path, config, send, enqueue, poll or claim options — is
 * an argument error rejected before any filesystem read.
 */
export function parseFleetImessageTasksArgs(args: Record<string, unknown>): FleetImessageTasksArgs | null {
  return parseCommsImessageTasksArgs(args);
}

/**
 * One teammate-task ledger read through the shared
 * `readCommsImessageTasks` projection — the identical report
 * `ashlr fleet imessage-tasks`, `phm fleet imessage-tasks list` and
 * `ashlr_comms_imessage_tasks` serve.
 */
export function readFleetImessageTasks(
  input: FleetImessageTasksArgs,
  deps: FleetImessageTasksDeps = {},
): Promise<FleetImessageTasksReport> {
  return readCommsImessageTasks(input, deps);
}
