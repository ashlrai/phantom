/** `ashlr fleet claim` — post one advisory claim on the coordination ledger, optionally bound to a thread for its notices. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet claim --repo owner/repo --task "work" --agent name [--ttl-seconds 3600] [--thread <slack:T:C:ts | T/C/ts>] [--json]';

export async function cmdFleetClaim(args: string[]): Promise<number> {
  return cmdFleetCoordination(['claim', ...args]);
}
