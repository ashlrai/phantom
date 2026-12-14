import { readFile } from 'node:fs/promises';
import { mergeQueueAge, type MergeQueueAgeInput } from '../core/fleet/merge-queue-age.js';
import { validMergeAgeInput } from './fleet-merge-age.js';

export { mergeQueueAge };
export type { MergeQueueAgeInput };
const usage = 'Usage: phm fleet merge-queue-age --input <snapshot.json> [--json]\nRead queued PR age and blockers, oldest first. Snapshot: {repo?,prs:[{number,state?,mergeable?,reviewDecision?,mergeStateStatus?,updatedAt?,headSha?,repo?,recutRequests?,lastRecutHead?}],queue:[{number,enteredAt?,requiredChecks?:[{name,status,at?}]}]}. State: OPEN, MERGED or CLOSED. Check status: success, pending, failure or missing. Each blocker carries the earliest evidence time; a stale branch is mergeStateStatus BEHIND. Conflicts may include a head-keyed recut recommendation; this report does not enqueue it. Merged and closed PRs are excluded; missing evidence stays unknown. Read-only; required checks stay in place.\nFor revision-pinned triage, see preparations, revision and checksRevision in docs/FLEET-API.md.';

export function validMergeQueueAgeInput(input: unknown): input is MergeQueueAgeInput {
  return validMergeAgeInput(input) && input.prs.every(pr => {
    const state = (pr as MergeQueueAgeInput['prs'][number]).state;
    return state === undefined || ['OPEN', 'MERGED', 'CLOSED'].includes(state);
  });
}

export async function cmdFleetMergeQueueAge(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let path: string | undefined, json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.merge-queue-age.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--input' && !path && args[i + 1] && !args[i + 1]!.startsWith('-')) path = args[++i];
    else return usageFail();
  }
  if (!path) return usageFail();
  try {
    const input: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!validMergeQueueAgeInput(input)) throw new Error('Invalid snapshot');
    const report = mergeQueueAge(input);
    if (json) console.log(JSON.stringify(report));
    else if (!report.entries.length) console.log('No queued PRs.');
    else {
      for (const row of report.entries) {
        const reason = [...row.causes.map(cause => cause.action), ...row.missingData.map(field => `Unknown ${field}.`)];
        console.log(`#${row.number}\t${row.ageSeconds === null ? 'unknown age' : `${row.ageSeconds}s queued`}\t${reason.join(' ') || 'Waiting in merge queue.'}`);
      }
      if (report.retryable_conflicts.length) {
        console.log(`Conflicts the recut loop can retry: ${report.retryable_conflicts.map(row => `#${row.number} (${row.recut.key})`).join(', ')}`);
      }
      for (const row of report.blocked_conflicts) console.log(`Needs a person: #${row.number} (${row.reason})`);
    }
    return 0;
  } catch {
    // --json still answers with the report envelope: the same schema the
    // success path emits, readOnly and an error reason, so a script never
    // parses prose on stderr for the failure verdict — the contract the
    // queue-* family already keeps.
    if (json) console.log(JSON.stringify({ schema: 'fleet.merge-queue-age.v1', readOnly: true, error: 'unable to read valid merge queue snapshot' }));
    console.error('error: unable to read valid merge queue snapshot; use --help for its shape');
    return 1;
  }
}
