/** `phm jobs lost`: thin handler. The logic lives in core/fleet/lost-launches.ts. */
import { parseArgs } from 'node:util';
import { lostLaunchesLines, LOST_LAUNCHES_SCHEMA, readLostLaunches, requeueHint, type LostLaunchesReport } from '../core/fleet/lost-launches.js';

const usage = 'Usage: phm jobs lost [--since 24h] [--requeue-hint] [--json]';
const help = `${usage}
Jobs that launched and vanished: no finish or publish within 30 minutes of the launch event in metrics/jobs.jsonl, or a <ID>.launch file that starts with "error:" (for example a git ref lock race between two launches).
--requeue-hint prints the queue/ready.tsv line (id, repo, lane) to re-add for each; it never writes ready.tsv. --json prints jobs.lost.v1.
Exit 0 report, 1 job metrics unreadable, 2 bad usage. Reads only.`;

export async function cmdJobsLost(args: string[], read: (hours: number) => Promise<LostLaunchesReport> = hours => readLostLaunches(hours)): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(help); return 0; }
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the fleet read reports follow. The envelope
  // is the verb's own report schema with readOnly and an error reason, so a
  // --json consumer never parses the stderr usage text for the verdict.
  const usageFail = (stderrText = usage): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: LOST_LAUNCHES_SCHEMA, readOnly: true, error: usage }));
    console.error(stderrText);
    return 2;
  };
  let values;
  try { ({ values } = parseArgs({ args, options: { since: { type: 'string' }, 'requeue-hint': { type: 'boolean' }, json: { type: 'boolean' } }, allowPositionals: false })); }
  catch { return usageFail(); }
  let hours = 24;
  if (values.since !== undefined) {
    const m = /^(\d+(?:\.\d+)?)([hd])$/.exec(values.since);
    hours = m ? Number(m[1]) * (m[2] === 'd' ? 24 : 1) : NaN;
    if (!(hours > 0 && hours <= 8760)) return usageFail(`${usage}\n--since takes a number and h or d, like 24h.`);
  }
  const report = await read(hours);
  const hint = values['requeue-hint'] === true;
  if (values.json) console.log(JSON.stringify(hint ? { ...report, requeue_hints: report.lost.map(requeueHint) } : report));
  else for (const line of lostLaunchesLines(report, hint)) (report.known ? console.log : console.error)(line);
  return report.known ? 0 : 1;
}
