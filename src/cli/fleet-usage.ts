import { addFleetUsage, fleetUsageReport, readFleetUsage } from '../core/fleet/usage-pacing.js';

const usage = 'Usage: phm fleet usage [--json] | usage add <pool> <pct> --at <timestamp> [--json]';

/** --json answers every failure with the standard command envelope on stdout —
 *  the same {schemaVersion, command, error:{code,message,fix}} shape the node,
 *  org, fleet and capacity verbs print — so a script never parses ad-hoc
 *  stderr text. Exit codes are unchanged: 2 for usage and operational failure
 *  alike. */
function fleetUsageFail(json: boolean, code: 'usage' | 'error', message: string, fix: string): number {
  if (json) {
    console.log(JSON.stringify({ schemaVersion: 1, command: 'usage', error: { code, message, fix } }));
    return 2;
  }
  console.error(code === 'error' ? `${message}\nFix: ${fix}` : message);
  return 2;
}

export async function cmdFleetUsage(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const json = args.includes('--json');
  const addArgs = args.filter(arg => arg !== '--json');
  const isAdd = addArgs[0] === 'add';
  try {
    if (args.length === 0 || (args.length === 1 && args[0] === '--json')) {
      const report = fleetUsageReport(readFleetUsage());
      if (json) console.log(JSON.stringify(report));
      else {
        const pools = Object.entries(report.pools);
        // An empty pool map is a first-run state, not a silent success: name
        // the hand-configured store the doc describes so the blank answer
        // still teaches where pools come from.
        if (pools.length === 0) console.log('No usage pools configured — declare one in ~/.ashlr/fleet.json (docs/FLEET-USAGE-PACING.md).');
        for (const [id, pool] of pools) {
          console.log(`${id}: ${pool.pointsPerHour?.toFixed(2) ?? 'unknown'} points/h; 12h ${pool.pointsPerHour12h?.toFixed(2) ?? 'unknown'}; needed ${pool.paceNeeded?.toFixed(2) ?? 'unknown'}; run-out ${pool.projectedRunOutAt ?? 'unknown'}; throttle ${pool.throttle}; status ${pool.status}`);
        }
      }
      return 0;
    }
    if (args.length - addArgs.length > 1 || addArgs.length !== 5 || !isAdd || addArgs[3] !== '--at' || !addArgs[1] || addArgs[1].startsWith('-') || !addArgs[2].trim() || addArgs[2].startsWith('--') || !addArgs[4] || addArgs[4].startsWith('-')) {
      return fleetUsageFail(json, 'usage', usage, 'Run: phm fleet usage --help');
    }
    const pct = Number(addArgs[2]);
    addFleetUsage(addArgs[1], pct, addArgs[4]);
    if (json) console.log(JSON.stringify({ schemaVersion: 1, command: 'usage', action: 'add', recorded: true, pct, at: new Date(addArgs[4]).toISOString() }));
    return 0;
  } catch (error) {
    return fleetUsageFail(json, 'error', isAdd ? 'Failed to record fleet usage' : error instanceof Error ? error.message : 'Fleet usage failed',
      'Check the usage pools in ~/.ashlr/fleet.json — docs/FLEET-USAGE-PACING.md has the format.');
  }
}
