import { loadConfig } from '../core/config.js';
import { devinWeeklyLine, publishDevinWeeklyCapacity } from '../core/devin/weekly-capacity.js';
import { createDaemonCapacityPublisher, defaultDaemonCapacityPublisherDeps } from '../core/daemon/capacity-publisher.js';

const HELP = 'Usage: phm capacity publish [--json]';

/** --json answers every failure with the standard command envelope on stdout —
 *  the same {schemaVersion, command, error:{code,message,fix}} shape the node,
 *  org and fleet verbs print — so a script never parses ad-hoc stderr text.
 *  Exit codes are unchanged: 2 for usage and operational failure alike. */
function capacityError(json: boolean, code: 'usage' | 'error', message: string, fix: string): number {
  if (json) {
    console.log(JSON.stringify({ schemaVersion: 1, command: 'capacity', error: { code, message, fix } }));
    return 2;
  }
  console.error(message);
  return 2;
}

export async function cmdCapacity(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(HELP);
    return 0;
  }
  const json = args.includes('--json');
  if (args[0] !== 'publish' || args.slice(1).some(a => a !== '--json') || args.length > 2) {
    return capacityError(json, 'usage', HELP, 'Run: phm capacity --help');
  }
  try {
    const publisher = createDaemonCapacityPublisher(loadConfig(), {
      ...defaultDaemonCapacityPublisherDeps(), log: () => {},
    });
    try {
      const status = await publisher.cycle();
      const devin = await publishDevinWeeklyCapacity();
      console.log(json ? JSON.stringify({ ...status, devin }) : `${status.state}: ${status.reason}\n${devinWeeklyLine(devin)}`);
      return ['published', 'published-shared', 'fresh', 'dormant'].includes(status.state) ? 0 : 1;
    } finally {
      publisher.stop();
    }
  } catch {
    return capacityError(json, 'error',
      'Capacity publish failed; check local Phantom configuration and directory access, then retry phm capacity publish.',
      'Retry: phm capacity publish --json');
  }
}
