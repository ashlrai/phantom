/** Read-only orchestration receipts; directory selection belongs to the server.
 * The schema and read contract live in `src/core/fleet/orchestration-journal.ts`
 * and the one IO projection in `src/core/fleet/orchestration-read.ts`, so
 * `ashlr fleet orchestration-read`, this tool and the improve lane's
 * orchestration backlog serve one document. */
import {
  DEFAULT_ORCHESTRATION_READ_LIMIT, MAX_ORCHESTRATION_READ_LIMIT,
  ORCHESTRATION_READ_STATUSES,
  type OrchestrationJournalReadInput, type OrchestrationReadStatus,
} from '../core/fleet/orchestration-journal.js';
import { readOrchestrationJournal } from '../core/fleet/orchestration-read.js';

export const DEFAULT_FLEET_ORCHESTRATION_LIMIT = DEFAULT_ORCHESTRATION_READ_LIMIT;
export const MAX_FLEET_ORCHESTRATION_LIMIT = MAX_ORCHESTRATION_READ_LIMIT;

export type FleetOrchestrationReadArgs = OrchestrationJournalReadInput;
const KEYS = new Set(['status', 'job', 'limit']);

/** Reject invalid arguments before directory resolution or any file read. */
export function parseFleetOrchestrationReadArgs(args: Record<string, unknown>): FleetOrchestrationReadArgs | null {
  if (Object.keys(args).some(key => !KEYS.has(key))) return null;
  const { status, job } = args;
  const limit = args['limit'] === undefined ? DEFAULT_ORCHESTRATION_READ_LIMIT : args['limit'];
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_ORCHESTRATION_READ_LIMIT) return null;
  if (status !== undefined && !ORCHESTRATION_READ_STATUSES.includes(status as OrchestrationReadStatus)) return null;
  if (job !== undefined && (typeof job !== 'string' || job.length > 64)) return null;
  return { limit, ...(status === undefined ? {} : { status: status as OrchestrationReadStatus }), ...(job === undefined ? {} : { job }) };
}

/** One bounded read through the shared `readOrchestrationJournal` projection —
 * parse and filesystem failures propagate to the server's sanitized error handler. */
export function readFleetOrchestration(input: FleetOrchestrationReadArgs) {
  return readOrchestrationJournal(input);
}
