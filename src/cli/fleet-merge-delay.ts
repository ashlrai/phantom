import { readFile } from 'node:fs/promises';
import { buildMergeDelay, type MergeDelayEvent } from '../core/fleet/merge-delay.js';

export { buildMergeDelay };
export type { MergeDelayEvent };
const usage = 'Usage: ashlr fleet merge-delay --input <events.json> [--json]';
export interface FleetMergeDelayDeps {
  readEvents?: (path: string) => Promise<readonly MergeDelayEvent[]>;
  now?: () => Date;
  output?: { log: (message: string) => void; error: (message: string) => void };
}
export async function cmdFleetMergeDelay(args: string[], deps: FleetMergeDelayDeps = {}): Promise<number> {
  const out = deps.output ?? console;
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) {
    out.log(`${usage}\nRead a JSON array of {repo, pr, event, at}. Events: published, auto_merge_enabled, merged; at is an ISO timestamp. Reports seconds; missing stages stay unknown. Enrollment stalls after 30 minutes. Duplicate events use the earliest timestamp. No network calls.`);
    return 0;
  }
  let input: string | undefined;
  let json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit.
  const usageFail = (): number => {
    if (args.includes('--json')) out.log(JSON.stringify({ schema: 'fleet.merge-delay.v1', readOnly: true, error: usage.split('\n')[0] }));
    out.error(usage);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--input' && !input && args[i + 1] && !args[i + 1]!.startsWith('-')) input = args[++i];
    else return usageFail();
  }
  if (!input) return usageFail();
  try {
    const events: unknown = await (deps.readEvents ?? (async path => JSON.parse(await readFile(path, 'utf8')) as MergeDelayEvent[]))(input);
    if (!Array.isArray(events)) throw new Error('Expected event array');
    const report = buildMergeDelay(events, (deps.now ?? (() => new Date()))());
    out.log(json ? JSON.stringify(report) : report.rows.map(r =>
      `${r.repo}#${r.pr}: ${r.status}${r.stalledEnrollment ? ' (enrollment stalled)' : ''}; publication to enrollment: ${r.publicationToEnrollmentSeconds ?? 'unknown'} s; enrollment to merge: ${r.enrollmentToMergeSeconds ?? 'unknown'} s; total: ${r.publicationToMergeSeconds ?? 'unknown'} s; enrollment wait: ${r.enrollmentWaitSeconds ?? 'unknown'} s; merge wait: ${r.mergeWaitSeconds ?? 'unknown'} s`).join('\n') || 'No PR events found.');
    return 0;
  } catch {
    // --json still answers with the report envelope: the same schema the
    // success path emits, readOnly and an error reason, so a script never
    // parses prose on stderr for the failure verdict — the contract the
    // queue-* family already keeps.
    if (json) out.log(JSON.stringify({ schema: 'fleet.merge-delay.v1', readOnly: true, error: 'unable to read a valid merge-delay event array' }));
    out.error('Cannot report merge delay: input must be a readable JSON event array with valid PRs and timestamps no later than now.');
    return 1;
  }
}
