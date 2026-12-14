/** Read-only fleet health check: one ok/warn/red line per existing fleet reader (leader, heartbeat, stuck-prs, slow-prs, waste, kept, worktrees, guardian, lanes, repos). This is the same report phantom_fleet_doctor and the Verse fleet-doctor API serve; `phm fleet doctor` is the separate worker-engine readiness probe. */
import { runFleetDoctor, type FleetDoctorOptions } from './fleet-doctor.js';

const USAGE = 'Usage: phm fleet health [--json]\nRead-only fleet health check: one line per check (leader, heartbeat, stuck-prs, slow-prs, waste, kept, worktrees, guardian, lanes, repos) as ok, warn or red, with the reason. Checks run together with a 2.5 second deadline each. For worker-engine readiness use `phm fleet doctor`. Exits 1 when any check is red, 2 on bad usage.';

export async function cmdFleetHealth(args: string[], opts: FleetDoctorOptions = {}): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(USAGE); return 0; }
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the fleet report family follows.
  if (args.length > 1 || (args.length === 1 && args[0] !== '--json')) {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.health.v1', readOnly: true, error: USAGE.split('\n')[0] }));
    console.error(USAGE); return 2;
  }
  const report = await runFleetDoctor(opts);
  if (args[0] === '--json') console.log(JSON.stringify(report));
  else for (const c of report.checks) console.log(`${c.level} ${c.name}: ${c.reason}${c.nextStep ? ` Next: ${c.nextStep}` : ''}`);
  return report.level === 'red' ? 1 : 0;
}
