import { defaultPoolReachDeps, readPoolReach, type PoolReach, type PoolReachDeps } from '../core/fleet/pool-reach.js';

const usage = `Usage: ashlr fleet pool-reach [--json]
Shows read-only evidence of whether the pool primary and backup slots resolve to online tailnet peers.
Exit 0: both slots present and online. Exit 1: a slot missing, offline or unknown, or reasons reported. Exit 2: usage.`;

/** Confirmed reachability only: exactly the primary and backup slots, both online, and no evidence reasons. */
const confirmedReachable = (status: PoolReach): boolean =>
  status.reasons.length === 0
  && status.hosts.length === 2
  && status.hosts.every(host => host.online === true)
  && status.hosts.some(host => host.slot === 'primary')
  && status.hosts.some(host => host.slot === 'backup');

/** Print sanitized, read-only evidence of whether the pool primary and backup are reachable tailnet peers now. */
export async function cmdFleetPoolReach(args: string[], deps: PoolReachDeps = defaultPoolReachDeps()): Promise<number> {
  let json = false;
  // --json still answers with the standard command envelope — read off raw
  // argv since the failing token can precede the --json flag — so a --json
  // consumer never parses the stderr usage text for the verdict. Duplicate
  // --json and unknown flags share this refusal, so no dependency is read.
  const refuse = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'pool-reach', readOnly: true,
      error: { code: 'usage', message: usage, fix: 'Run: phm fleet pool-reach --help' } }));
    console.error(usage);
    return 2;
  };
  for (const arg of args) {
    if (arg === '--help' || arg === '-h') { console.log(usage); return 0; }
    if (arg === '--json') {
      if (json) return refuse();
      json = true;
    } else return refuse();
  }
  const status = readPoolReach(deps);
  // One shared evidence verdict drives the exit status in both output modes:
  // 0 is confirmed reachability only, 1 marks missing, offline or unknown
  // evidence, so a caller can tell a real read from an uninformative report.
  const exit = confirmedReachable(status) ? 0 : 1;
  if (json) { console.log(JSON.stringify(status, null, 2)); return exit; }
  const lines = [
    `self ${status.self} role ${status.role} as of ${status.asOf}`,
    ...status.hosts.map(host => {
      const state = host.online === true ? 'online' : host.online === false ? 'offline' : 'unknown';
      const age = typeof host.ageSeconds === 'number' ? `${host.ageSeconds}s ago` : 'unknown';
      return `${host.slot} ${host.alias} ${state} last seen ${age}${host.isSelf ? ' (this computer)' : ''}`;
    }),
    ...status.reasons.map(reason => `reason: ${reason}`),
  ];
  console.log(lines.join('\n'));
  return exit;
}
