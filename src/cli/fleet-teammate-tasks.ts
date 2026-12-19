/** Compatibility alias for `phm fleet imessage-tasks`, including its safe receipts and cancellation. */
import { cmdFleetImessageTasks, type FleetImessageTasksDeps } from './fleet-imessage-tasks.js';

export type FleetTeammateTasksDeps = FleetImessageTasksDeps;

// The fleet verb catalog (and so docs/CLI-REFERENCE.md) reads the first line of
// this constant as the registered usage, so it stays a plain command line.
const usage = `Usage: phm fleet teammate-tasks <enqueue|cancel|dispatch|list|peers> [flags]
Alias of phm fleet imessage-tasks; its usage follows.`;

export async function cmdFleetTeammateTasks(args: string[], deps: FleetTeammateTasksDeps = {}): Promise<number> {
  // Text help names the alias once, then the delegate prints the one full usage.
  // JSON help stays a single parseable document from the delegate.
  const help = args.includes('--help') || args.includes('-h');
  if (help && !args.includes('--json')) (deps.output ?? console.log)(usage);
  return cmdFleetImessageTasks(args, deps);
}
