/**
 * fleet_trim — the `ashlr fleet trim` report projected for MCP: lanes that are
 * starved or waste slots, with SLOTS suggestions. Advisory and read-only:
 * nothing is applied, and an unreadable or invalid status is reported as an
 * error body, never as a clean fleet. The status path and failure contract
 * are the CLI's: the same queue/status.json, classified the same way, so an
 * agent on either surface sees the same answer — including the freshness
 * verdict (`statusAsOf`/`statusFresh`), so a dead dispatcher's last snapshot
 * is flagged, never hidden, on both surfaces.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { queueStatusFailureMessage, readQueueStatusReport } from '../core/fleet/queue-status-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';
import { FLEET_TRIM_SCHEMA, trimFleet, type FleetTrimReader, type FleetTrimReport } from '../cli/fleet-trim.js';

const COMMAND = 'phm fleet trim';

export interface FleetTrimErrorV1 {
  schema: typeof FLEET_TRIM_SCHEMA;
  readOnly: true;
  error: string;
}

/** Zero-argument tool: only an empty object is valid input. */
export function parseFleetTrimArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export async function readFleetTrimTool(
  deps: { readStatus?: FleetTrimReader; now?: () => number } = {},
): Promise<FleetTrimReport | FleetTrimErrorV1> {
  // Same runs-root resolution as the CLI: ASHLR_RUNS_DIR wins, else ~/.ashlr-runs.
  const statusPath = join(process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs'), 'queue', 'status.json');
  const result = await readQueueStatusReport(statusPath, deps.readStatus ?? (path => readFile(path, 'utf8')), status =>
    sanitizePublicJson(trimFleet(status, (deps.now ?? Date.now)())) as FleetTrimReport);
  if (!result.ok) {
    return { schema: FLEET_TRIM_SCHEMA, readOnly: true, error: queueStatusFailureMessage(COMMAND, statusPath, result.failure) };
  }
  return result.report;
}
