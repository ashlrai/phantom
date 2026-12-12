/** `ashlr fleet assign` — propose one advisory assignment on the coordination ledger; it never spawns an agent. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet assign --repo owner/repo --task "work" --to name [--ttl-seconds 3600] [--json]';

export async function cmdFleetAssign(args: string[]): Promise<number> {
  return cmdFleetCoordination(['assign', ...args]);
}
