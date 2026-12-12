/** `ashlr fleet post` — append one advisory message to the coordination ledger. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet post --from name --to name --message "text" [--id id] [--ttl-seconds 3600] [--json]';

export async function cmdFleetPost(args: string[]): Promise<number> {
  return cmdFleetCoordination(['post', ...args]);
}
