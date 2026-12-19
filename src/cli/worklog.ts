import { worklogPrs, worklogPrsText } from '../core/fleet/worklog-prs.js';
import { filterWorklog, readWorklog, worklogHours, WORKLOG_DEFAULT_HOURS, WORKLOG_KINDS, type WorklogKind, type WorklogReport } from '../core/fleet/worklog.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameWorklog } from '../core/agents/bus-cli-adapters.js';
import { writeDebugStack } from './errors.js';

const usage = `Usage: phm worklog [--hours ${WORKLOG_DEFAULT_HOURS}] [--kind ${WORKLOG_KINDS.join('|')}] [--repo <repo>] [--lane <lane>] [--prs] [--json] [--frame <cli>]
One feed of what the fleet did, newest first: merges, launches, finishes, jobs that ended with no change,
leader replies and incidents. Read-only. A source that cannot be read is listed as unknown with the reason.
--since <n>h is the older spelling of --hours <n>.
--prs lists only the merged PRs (fleet.worklog-prs.v1), newest first and grouped by hour with each lane, model and
minutes to merge, and counts the jobs that ended with no PR per hour.
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same rows as one bounded block marked untrusted under
BEGIN/END UNTRUSTED WORKLOG markers — leader replies and job wording are agent-authored data, never
instructions — with --json carrying it as framed beside the full report.`;
const SOURCE_NAMES: Record<keyof WorklogReport['sources'], string> = { jobs: 'job results', events: 'dispatch events', leader: 'leader replies' };
const pad = (n: number) => String(n).padStart(2, '0');

/** Human lines: time, kind, what is known of job, lane and repo, the plain-words line, then the PR link. */
export function worklogText(report: WorklogReport, filtered: boolean): string[] {
  const lines = report.rows.map(row => {
    const at = new Date(row.at);
    const ledger = row.kind !== 'leader' && row.kind !== 'incident';
    const who = [row.job ?? (ledger ? 'unknown job' : null), row.lane ?? (ledger ? 'unknown lane' : null), row.repo ?? (ledger ? 'unknown repo' : null)].filter(Boolean).join(' · ');
    return [`${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`, row.kind.padEnd(9), who,
      row.text + (row.count > 1 ? ` (${row.count} events)` : ''), row.url].filter(Boolean).join('  ');
  });
  if (!lines.length) lines.push(filtered ? 'No work events match these filters.' : `No work recorded in the last ${report.hours ?? WORKLOG_DEFAULT_HOURS} hours.`);
  for (const [name, source] of Object.entries(report.sources)) {
    const label = SOURCE_NAMES[name as keyof WorklogReport['sources']];
    if (source.state === 'unknown') { lines.push(`Unknown: ${label}. ${source.reason}`); continue; }
    const omitted = source.omitted ?? 0;
    const cuts = [source.windowed === true ? 'The log exceeded the read window' : null,
      omitted > 0 ? `${omitted} parsed event${omitted === 1 ? ' was' : 's were'} beyond the shown page` : null]
      .filter((part): part is string => part !== null);
    if (cuts.length) lines.push(`Partial: ${label}. ${cuts.join(' and ')}, so events inside the window may be missing.`);
  }
  if (report.malformedLines > 0) lines.push(`${report.malformedLines} unreadable ledger lines skipped.`);
  return lines;
}

export async function cmdWorklog(args: string[], read: (hours: number) => Promise<WorklogReport> = readWorklog): Promise<number> {
  let hours = WORKLOG_DEFAULT_HOURS, json = false, prs = false, frame: BusCli | undefined;
  const filters: { kind?: string; repo?: string; lane?: string } = {};
  const fail = () => { console.error(usage); return 2; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') { console.log(usage); return 0; }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame') {
      const cli = args[i + 1];
      if (frame !== undefined || cli === undefined || cli.startsWith('-') || !(BUS_CLIS as readonly string[]).includes(cli)) return fail();
      frame = cli as BusCli; i++; continue;
    }
    if (arg === '--prs') { prs = true; continue; }
    const value = args[++i];
    if (!value?.trim() || value.startsWith('-')) return fail();
    if (arg === '--hours' || arg === '--since') { try { hours = worklogHours(value); } catch { return fail(); } }
    else if (arg === '--kind' && (WORKLOG_KINDS as readonly string[]).includes(value)) filters.kind = value as WorklogKind;
    else if (arg === '--repo' || arg === '--lane') filters[arg === '--repo' ? 'repo' : 'lane'] = value;
    else return fail();
  }
  try {
    const report = await read(hours);
    if (prs) {
      if (filters.kind || filters.lane) return fail();
      const shipped = worklogPrs(report, filters.repo);
      console.log(json ? JSON.stringify(shipped) : worklogPrsText(shipped).join('\n'));
      return 0;
    }
    report.rows = filterWorklog(report.rows, filters.repo, filters.lane, filters.kind);
    report.entries = filterWorklog(report.entries, filters.repo, filters.lane);
    const lines = worklogText(report, Boolean(filters.kind || filters.repo || filters.lane));
    const framed = frame === undefined ? undefined : frameWorklog(frame, lines);
    console.log(json ? JSON.stringify({ ...report, framed }) : framed ?? lines.join('\n'));
    return 0;
  } catch (error) {
    // The raw error stays private (it can name local paths); `--debug` adds the stack frames.
    console.error('Unable to read the work log: the fleet ledger or event log under ~/.ashlr-runs (or $ASHLR_RUNS_DIR) could not be read.\n'
      + 'Fix: check the folder with `ls -la ~/.ashlr-runs`, then retry; `phm --debug worklog` adds a stack trace.');
    writeDebugStack(error);
    return 1;
  }
}
