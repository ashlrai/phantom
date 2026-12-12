/** `ashlr fleet inbox` — read the coordination messages and proposals addressed to one agent. */
import { cmdFleetCoordination } from './fleet-coordination.js';

export const usage = 'Usage: ashlr fleet inbox --agent name [--from sender] [--exclude-from sender] [--id <id>] [--kind message|proposal] [--repo owner/name] [--since <when>] [--before <when>] [--contains text] [--frame <cli>] [--json]';

export async function cmdFleetInbox(args: string[]): Promise<number> {
  return cmdFleetCoordination(['inbox', ...args]);
}
