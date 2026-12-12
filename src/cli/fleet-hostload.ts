/** Show the top eight process families by CPU, including each job's children; arguments stay private. */
import { ioWaitLine, readHostFamilies } from '../core/fleet/host-families.js';

const USAGE = 'Usage: phm fleet hostload [--json]';

export async function cmdFleetHostload(args: string[], ps?: () => Promise<string | null>): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(`${USAGE}\nTop process families by CPU; children count with their parent. Read-only.`); return 0;
  }
  if (args.length > 1 || args.some(a => a !== '--json')) {
    // --json still answers with the standard command envelope — read off raw
    // argv since the failing token can precede the --json flag — so a --json
    // consumer never parses the stderr usage text for the verdict.
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'hostload', readOnly: true,
      error: { code: 'usage', message: USAGE, fix: 'Run: phm fleet hostload --help' } }));
    console.error(USAGE); return 2;
  }
  const report = await readHostFamilies(ps);
  const lines = [report.blame, ioWaitLine(report), ...report.families.map(r => `${r.family}${r.job ? ` ${r.job}` : ''}: ${r.processes} processes, ${r.cpuPercent}% CPU, ${r.rssMb} MB RSS`)];
  if (report.unknownCommands.length) lines.push(`Unknown commands: ${report.unknownCommands.map(r => `${r.name} (${r.processes} processes, ${r.cpuPercent}% CPU, ${r.rssMb} MB RSS)`).join('; ')}`);
  console.log(args.includes('--json') ? JSON.stringify(report) : lines.join('\n'));
  return report.state === 'known' ? 0 : 1;
}
