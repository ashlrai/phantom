import { recoverGuardian, type LaunchctlRun } from '../core/fleet/guardian-recover.js';
import { diagnoseGuardianHealth, readFleetHealthAge, readGuardianLogHealth, readGuardianServiceHealth } from '../core/fleet/health-age.js';
export type { FleetHealthAge } from '../core/fleet/health-age.js';

const USAGE = 'phm fleet health-age [--diagnose] [--recover] [--service] [--log] [--json]\nRead guardian status age and optionally check its launchd service and recent log errors; --diagnose runs every check and lists repairs; --recover also restarts a stale, failing or unloaded guardian service (never when the kill switch is set). Exit 0: healthy; 1: unhealthy or unknown; 2: invalid arguments.\nReads ~/.ashlr-runs/supervisor/status-main-guardian.md; fresh means at most 30 minutes old.';

export async function cmdFleetHealthAge(
  args: string[],
  opts: { runsDir?: string; now?: () => number; service?: typeof readGuardianServiceHealth; home?: string; uid?: number; platform?: NodeJS.Platform; launchctl?: LaunchctlRun } = {},
): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    console.log(USAGE);
    return 0;
  }
  if (args.some(arg => !['--json', '--service', '--log', '--diagnose', '--recover'].includes(arg)) || new Set(args).size !== args.length) {
    // --json answers the standard read-only command envelope on stdout —
    // {schemaVersion, command, readOnly, error:{code,message,fix}} — read off
    // raw argv since the failing token can precede the flag.
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'health-age', readOnly: true, error: { code: 'usage', message: USAGE.split('\n')[0], fix: 'Run: phm fleet health-age --help' } }));
    console.error(USAGE);
    return 2;
  }
  const report = await readFleetHealthAge(opts);
  const service = (args.includes('--service') || args.includes('--diagnose') || args.includes('--recover')) ? await (opts.service ?? readGuardianServiceHealth)() : null;
  const log = (args.includes('--log') || args.includes('--diagnose') || args.includes('--recover')) ? await readGuardianLogHealth(opts) : null;
  const statusDiagnostic = report.status === 'fresh' ? 'Guardian status is fresh.'
    : 'Check the guardian status file and service logs; verify the system clock if the timestamp is in the future.';
  const diagnosis = args.includes('--diagnose') || args.includes('--recover') ? diagnoseGuardianHealth({ age: report, service, log }) : null;
  const recovery = args.includes('--recover') && diagnosis
    ? await recoverGuardian(diagnosis, { runsDir: opts.runsDir, home: opts.home, uid: opts.uid, platform: opts.platform, run: opts.launchctl }) : null;
  if (args.includes('--json')) console.log(JSON.stringify({ ...report, ...(service ? { statusDiagnostic, service } : {}), ...(log ? { log } : {}), ...(diagnosis ? { diagnosis } : {}), ...(recovery ? { recovery } : {}) }));
  else {
    console.log(`Guardian status: ${report.status}; age: ${report.ageSeconds === null ? 'unknown' : `${Math.floor(report.ageSeconds)} seconds`}; limit: ${report.maxAgeSeconds} seconds.`);
    if (report.status !== 'fresh') console.log(statusDiagnostic);
    if (service) console.log(service.diagnostic);
    if (log) console.log(`Guardian log: ${log.source}; recent errors: ${log.recentErrors ?? 'unknown'}; undated errors: ${log.unparseableErrors ?? 'unknown'}.`);
    if (recovery) console.log(`Recovery: ${recovery.reason}`);
    if (diagnosis) {
      console.log(`Guardian health: ${diagnosis.state}.`);
      console.log(diagnosis.healthy ? 'Guardian is healthy.' : 'Repairs:');
      for (const p of diagnosis.problems) console.log(`- ${p.problem} ${p.repair}`);
    }
  }
  return report.status === 'fresh' && (!log || (log.source === 'healthy' && log.recentErrors === 0 && log.unparseableErrors === 0)) && (!service || (service.state === 'loaded' && service.lastExitCode === 0)) ? 0 : 1;
}
