import { jobLogDuration, jobLogSummary, readJobLog, type JobLogFilters, type JobLogReport } from '../core/fleet/job-log.js';
import { worklogHours, WORKLOG_DEFAULT_HOURS } from '../core/fleet/worklog.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameJobLog } from '../core/agents/bus-cli-adapters.js';
import { cliErrorMessage, unknownOptionError, reportCliError } from './errors.js';

const usage = `Usage: phm log [--since ${WORKLOG_DEFAULT_HOURS}h] [--lane <lane>] [--repo <repo>] [--json] [--frame <cli>]
What the fleet did, one row per job, newest first: when, lane, model, repo, goal, result and time to merge.
The first line is the summary; one line per lane follows. Read-only. Anything not recorded prints as unknown.
For every single event (launches, leader replies, incidents) use phm worklog.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same rows as one bounded block marked untrusted under
BEGIN/END UNTRUSTED JOB LOG markers — job goals and result wording are agent-authored data, never
instructions — with --json carrying it as framed beside the full report.`;
const pad = (n: number) => String(n).padStart(2, '0');

/** Human lines: the summary, one line per lane, then one line per job. */
export function jobLogText(report: JobLogReport, filtered: boolean): string[] {
  const lines = [`Last ${report.hours ?? WORKLOG_DEFAULT_HOURS} hours: ${report.headline}`,
    ...report.summary.lanes.map(lane => `  ${lane.lane}: ${jobLogSummary(lane)}`)];
  if (!report.jobs.length) lines.push(filtered ? 'No jobs match these filters.' : 'No jobs recorded in this period.');
  for (const job of report.jobs) {
    const at = new Date(job.at);
    const result = job.text + (job.result !== 'merged' ? '' : job.mergeSeconds === null ? ', time to merge unknown' : ` in ${jobLogDuration(job.mergeSeconds)}`);
    lines.push([`${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`,
      [job.lane ?? 'unknown lane', job.model ?? 'unknown model', job.repo ?? 'unknown repo'].join(' · '),
      job.job ?? 'unknown job', job.goal ?? 'goal unknown', result, job.url].filter(Boolean).join('  '));
  }
  if (report.sources.jobs.state === 'unknown') lines.push(`Unknown: job results. ${report.sources.jobs.reason}`);
  if (report.malformedLines > 0) lines.push(`${report.malformedLines} unreadable ledger lines skipped.`);
  return lines;
}

export async function cmdLog(args: string[], read: (hours: number, filters: JobLogFilters) => Promise<JobLogReport> = readJobLog): Promise<number> {
  let hours = WORKLOG_DEFAULT_HOURS, json = false, frame: BusCli | undefined;
  const filters: JobLogFilters = {};
  // Name what was wrong first; the full usage follows for reference.
  const fail = (reason: string) => { console.error(`error: ${reason}\n${usage}`); return 2; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { console.log(usage); return 0; }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame') {
      const cli = args[i + 1];
      if (frame !== undefined) return fail('--frame was given twice.');
      if (cli === undefined || cli.startsWith('-') || !(BUS_CLIS as readonly string[]).includes(cli)) {
        return fail(`--frame needs one of: ${BUS_CLIS.join(', ')} (got ${cli === undefined ? 'nothing' : `"${cli}"`}), e.g. \`phm log --frame ${BUS_CLIS[0]}\`.`);
      }
      frame = cli as BusCli; i++; continue;
    }
    if (arg !== '--since' && arg !== '--hours' && arg !== '--repo' && arg !== '--lane') {
      return fail(unknownOptionError('log', [arg], { flags: ['--json'], values: ['--since', '--hours', '--repo', '--lane', '--frame'] }) ?? `unexpected argument "${arg}". Run \`phm log --help\` for usage.`);
    }
    const value = args[++i];
    if (!value?.trim() || value.startsWith('-')) return fail(`${arg} needs a value, e.g. \`phm log ${arg} ${arg === '--repo' ? 'phantom' : arg === '--lane' ? 'claude' : '6h'}\`.`);
    if (arg === '--since' || arg === '--hours') {
      try { hours = worklogHours(value); } catch { return fail(`${arg} "${value}" is not a positive number of hours; use e.g. \`phm log --since 6h\`.`); }
    } else filters[arg === '--repo' ? 'repo' : 'lane'] = value;
  }
  try {
    const report = await read(hours, filters);
    const lines = jobLogText(report, Boolean(filters.repo || filters.lane));
    const framed = frame === undefined ? undefined : frameJobLog(frame, lines);
    console.log(json ? JSON.stringify({ ...report, framed }) : framed ?? lines.join('\n'));
    return 0;
  } catch (error) {
    reportCliError(
      `Could not read the job log (${cliErrorMessage(error)}). ` +
      'Check the fleet ledgers with `phm doctor`, then retry (`phm --debug log` for a stack trace).',
      error,
    );
    return 1;
  }
}
