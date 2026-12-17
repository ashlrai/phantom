/** Compatibility alias for `phm fleet imessage-tasks`, including its safe receipts and cancellation. */
import { cmdFleetImessageTasks, type FleetImessageTasksDeps } from './fleet-imessage-tasks.js';
import { loadConfigReadOnlyStrict } from '../core/config.js';
import { enqueueTeammateTask, listTeammateTasks, runTeammateTasks, teammateTaskPeers } from '../core/comms/imessage-teammate-tasks.js';

export interface FleetTeammateTasksDeps extends FleetImessageTasksDeps {
  enqueue?: typeof enqueueTeammateTask;
  list?: typeof listTeammateTasks;
  dispatch?: typeof runTeammateTasks;
  peers?: typeof teammateTaskPeers;
  config?: typeof loadConfigReadOnlyStrict;
  output?: (text: string) => void;
}

const usage = 'Usage: phm fleet teammate-tasks <subcommand> (alias of phm fleet imessage-tasks)';

export async function cmdFleetTeammateTasks(args: string[], deps: FleetTeammateTasksDeps = {}): Promise<number> {
  if (args[0] === '--help' || args[0] === '-h') (deps.output ?? console.log)(usage);
  return cmdFleetImessageTasks(args, deps);
}
