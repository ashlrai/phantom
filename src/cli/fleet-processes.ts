/** Group this host's processes by owner and list the proven orphan job roots --apply can reap. Thin: sampling lives in core/fleet/process-vitals. */
import { readProcessVitals, type ProcessVitalsIo } from '../core/fleet/process-vitals.js';
import { defaultRunsDir } from '../core/fleet/landed-closes-read.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const USAGE = 'Usage: phm fleet processes [--runs-dir <directory>] [--json] [--apply <plan>]';
const HELP = `${USAGE}
Reads this host's process table once and groups it by owner: desktop apps, the
fleet daemon and main guardian, live jobs (job:<id>), proven orphan job roots
(orphan:<id>) and anything unattributed (unknown). CPU is ps percent of one core;
RSS is summed per owner and may count shared pages more than once.

Orphan reaper: a process counts as a proven orphan root only when it is parented
to init, owned by this user, running a known tool, its job id maps to a finished
fleet job (merged/closed/done-noop) whose terminal outcome is over a minute old,
and its resource-session claim matches this boot. Those roots are listed as
reapable candidates with a plan digest. Nothing is signalled on a preview.

--apply <plan> re-sends SIGTERM to each candidate only while its fresh evidence
still matches the previewed plan; a changed census refuses the whole apply.
Exit 0 with a report, 1 when the census is unknown or the plan is stale, 2 on
bad usage.`;

export interface FleetProcessesDeps {
  io?: ProcessVitalsIo;
  runsDir?: string;
  output?: { log: (text: string) => void; error: (text: string) => void };
}

interface OwnerRow { owner: string; processes: number; cpuPercentOneCore: number; rssBytes: number }
interface ProcessesReport {
  asOf: string; state: 'known' | 'partial' | 'unknown';
  cpuBasis: string; sharedRssMayBeCountedMultipleTimes: boolean; perProcessSwapBytes: null;
  topCpu: OwnerRow[] | null; topMemory: OwnerRow[] | null;
  reaper: { plan: string; candidates: Array<{ pid: number; job: string }>; signalled: number[]; skipped: number[] };
}

const mib = (bytes: number): string => bytes >= 1024 * 1024 * 1024
  ? `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB` : `${Math.round(bytes / (1024 * 1024))} MB`;

function ownerLines(title: string, rows: OwnerRow[] | null): string[] {
  if (rows === null) return [`${title}: unknown`];
  if (!rows.length) return [`${title}: none`];
  return [title, ...rows.map(r => `  ${r.owner.slice(0, 30).padEnd(30)} ${r.cpuPercentOneCore.toFixed(1).padStart(6)}% cpu  ${mib(r.rssBytes).padStart(8)}  ${r.processes} proc`)];
}

function formatReport(report: ProcessesReport, applied: boolean): string {
  const lines = [
    `Process census ${report.state} as of ${report.asOf} (${report.cpuBasis}; shared RSS may be counted more than once).`,
    ...ownerLines('Top CPU (percent of one core):', report.topCpu),
    ...ownerLines('Top memory:', report.topMemory),
  ];
  const { plan, candidates, signalled, skipped } = report.reaper;
  if (applied) {
    lines.push(`Orphan reaper: signalled ${signalled.length} [${signalled.join(', ')}], skipped ${skipped.length} [${skipped.join(', ')}].`);
  } else if (candidates.length) {
    lines.push(`Orphan reaper: ${candidates.length} proven orphan job root(s) eligible: ${candidates.map(c => `${c.job} (pid ${c.pid})`).join(', ')}.`);
    lines.push(`  Plan ${plan}. Preview only; rerun with --apply ${plan} to signal them.`);
  } else {
    lines.push('Orphan reaper: no proven orphan job roots.');
  }
  return lines.join('\n');
}

/** `phm fleet processes` — census plus the proven orphan-job reaper. */
export async function cmdFleetProcesses(args: string[], deps: FleetProcessesDeps = {}): Promise<number> {
  const out = deps.output ?? { log: console.log, error: console.error };
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { out.log(HELP); return 0; }
  let json = false, apply: string | undefined, runsDir = deps.runsDir ?? defaultRunsDir();
  const usageFail = (): number => {
    // --apply can signal, so the refusal claims read-only only when no apply was asked for.
    if (args.includes('--json')) out.log(JSON.stringify({ schema: 'fleet.processes.v1', readOnly: !args.includes('--apply'), error: USAGE.split('\n')[0] }));
    out.error(USAGE);
    return 2;
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (seen.has(arg) || !['--json', '--runs-dir', '--apply'].includes(arg)) return usageFail();
    seen.add(arg);
    if (arg === '--json') json = true;
    else if (arg === '--runs-dir' && args[i + 1] && !args[i + 1]!.startsWith('-')) runsDir = args[++i]!;
    else if (arg === '--apply' && args[i + 1] && !args[i + 1]!.startsWith('-')) apply = args[++i]!;
    else return usageFail();
  }
  let raw: ProcessesReport;
  try {
    raw = (deps.io !== undefined
      ? await readProcessVitals(runsDir, apply, deps.io)
      : await readProcessVitals(runsDir, apply)) as ProcessesReport;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'process census failed';
    if (json) out.log(JSON.stringify({ schema: 'fleet.processes.v1', readOnly: apply === undefined, error: message }));
    else out.error(`fleet processes: ${message}`);
    return 1;
  }
  const report = sanitizePublicJson(raw) as ProcessesReport;
  const envelope = { schema: 'fleet.processes.v1', readOnly: apply === undefined, ...report };
  if (json) out.log(JSON.stringify(envelope));
  else out.log(formatReport(report, apply !== undefined));
  return report.state === 'unknown' ? 1 : 0;
}
