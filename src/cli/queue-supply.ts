/** `phm queue supply [--json]`: thin argv layer over core/fleet/queue-supply.ts. Read-only. */
import { queueFail } from './queue-envelope.js';

const QUEUE_SUPPLY_USAGE = `Usage: phm queue supply [--json]
One line per pool: usage left, hours to reset, jobs queued for it, its recent starts per hour and the hours of
work queued (hinted ready jobs plus lane-open rows the pool may take / starts per hour — local pools take hinted
rows only), with a plain verdict ("Claude: 0 jobs queued, 16% left, about 3 hours of
usage idle"). Pools that need work come first. A closing "Unpooled" line names ready jobs whose lane hint matches
no pool row — work no pool can claim. JSON (queue.supply.v1) with --json. Unknown stays unknown.`;

export async function cmdQueueSupply(args: string[]): Promise<number> {
  if (args.some(a => a === '--help' || a === '-h')) { console.log(QUEUE_SUPPLY_USAGE); return 0; }
  const json = args.includes('--json');
  if (args.some(a => a !== '--json')) {
    return queueFail(json, { command: 'supply', code: 'usage', message: QUEUE_SUPPLY_USAGE, readOnly: true });
  }
  try {
    const { readQueueSupply, formatQueueSupplyText } = await import('../core/fleet/queue-supply.js');
    const data = await readQueueSupply();
    console.log(json ? JSON.stringify(data, null, 2) : formatQueueSupplyText(data));
    return 0;
  } catch {
    // --json used to answer this failure on stderr only — no JSON on stdout.
    return queueFail(json, { command: 'supply', code: 'error', message: 'Queue supply unavailable.', readOnly: true });
  }
}
