/** `ashlr fleet release` — release one advisory claim under its lease. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet release <claim-id> --agent name --lease <lease> [--json]';

export async function cmdFleetRelease(args: string[]): Promise<number> {
  return cmdFleetCoordination(['release', ...args]);
}
