/**
 * fleet_kept — the `ashlr fleet kept` report projected for MCP: why worktrees
 * were kept, grouped by reason with the oldest job ids. Read-only; an
 * unreadable status or ledger is reported as an error body, never as zero
 * kept worktrees. The runs-root resolution, read path and classified failure
 * contract are the CLI's — the same queue/status.json and metrics/jobs.jsonl,
 * the same missing/unreadable/invalid answers naming the probed path — so an
 * agent on either surface sees the same answer.
 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  FLEET_KEPT_SCHEMA, fleetKeptFailureMessage, readFleetKeptReport,
  type FleetKeptReader, type FleetKeptReport,
} from '../cli/fleet-kept.js';

const COMMAND = 'phm fleet kept';

export interface FleetKeptErrorV1 {
  schema: typeof FLEET_KEPT_SCHEMA;
  readOnly: true;
  error: string;
}

/** Zero-argument tool: only an empty object is valid input. */
export function parseFleetKeptArgs(args: Record<string, unknown>): Record<string, never> | null {
  return Object.keys(args).length === 0 ? {} : null;
}

export async function readFleetKeptTool(
  deps: { readStatus?: FleetKeptReader; readJobs?: FleetKeptReader } = {},
): Promise<FleetKeptReport | FleetKeptErrorV1> {
  // Same runs-root resolution as the CLI: ASHLR_RUNS_DIR wins, else ~/.ashlr-runs.
  const runsDir = process.env.ASHLR_RUNS_DIR ?? join(homedir(), '.ashlr-runs');
  const statusPath = join(runsDir, 'queue', 'status.json');
  const jobsPath = join(runsDir, 'metrics', 'jobs.jsonl');
  const read = await readFleetKeptReport(
    statusPath, jobsPath,
    deps.readStatus ?? (path => readFile(path, 'utf8')),
    deps.readJobs ?? (path => readFile(path, 'utf8')),
  );
  if (!read.ok) {
    return { schema: FLEET_KEPT_SCHEMA, readOnly: true, error: fleetKeptFailureMessage(COMMAND, statusPath, jobsPath, read.failure) };
  }
  return read.report;
}
