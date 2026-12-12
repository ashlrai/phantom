/** `ashlr fleet handoff` — move one advisory claim to another agent under its lease. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet handoff <claim-id> --agent name --lease <lease> --to name [--ttl-seconds 3600] [--json]';

export async function cmdFleetHandoff(args: string[]): Promise<number> {
  return cmdFleetCoordination(['handoff', ...args]);
}
