import { readFile } from 'node:fs/promises';
import { mergeAge, type MergeAgeInput } from '../core/fleet/merge-age.js';

const usage = 'Usage: phm fleet merge-age --input <snapshot.json> [--json]\nRead-only queue age report. Snapshot: {repo?,prs:[{number,mergeable?,reviewDecision?,mergeStateStatus?,updatedAt?,headSha?,repo?,recutRequests?,lastRecutHead?}],queue:[{number,enteredAt?,requiredChecks?:[{name,status,at?}]}]}. Checks describe the merge group; omitted data is unknown. No merge or queue changes.';
export function validMergeAgeInput(value: unknown): value is MergeAgeInput {
  if (!value || typeof value !== 'object') return false;
  const { prs, queue, repo } = value as MergeAgeInput;
  const number = (n: unknown) => Number.isSafeInteger(n) && Number(n) > 0;
  const text = (v: unknown, max = 120) => v === undefined || (typeof v === 'string' && v.length <= max);
  const slug = (v: unknown) => v === undefined || (typeof v === 'string' && /^[\w.-]+\/[\w.-]+$/.test(v));
  return Array.isArray(prs) && Array.isArray(queue) && slug(repo)
    && prs.every(pr => pr && number(pr.number)
      && (pr.mergeable === undefined || ['MERGEABLE', 'CONFLICTING', 'UNKNOWN'].includes(pr.mergeable))
      && (pr.reviewDecision === undefined || ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'].includes(pr.reviewDecision))
      && text(pr.mergeStateStatus, 40) && text(pr.updatedAt, 40) && text(pr.headSha, 40) && slug(pr.repo)
      && text(pr.lastRecutHead, 40)
      && (pr.recutRequests === undefined || (Number.isSafeInteger(pr.recutRequests) && pr.recutRequests >= 0)))
    && queue.every(row => row && number(row.number) && (row.enteredAt === undefined || typeof row.enteredAt === 'string')
      && (row.requiredChecks === undefined || (Array.isArray(row.requiredChecks) && row.requiredChecks.every(check => check
        && typeof check.name === 'string' && check.name.trim() && ['success', 'pending', 'failure', 'missing'].includes(check.status)
        && text(check.at, 40)))));
}
export async function cmdFleetMergeAge(args: string[]): Promise<number> {
  if (args.length === 1 && ['--help', '-h'].includes(args[0]!)) { console.log(usage); return 0; }
  let path: string | undefined, json = false;
  // --json can sit after the flag that fails, so the usage refusal reads it
  // off raw argv — the same rule the unfed/lane-starve report family
  // follows. The report envelope is the one the sibling read reports emit.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.merge-age.v1', readOnly: true, error: usage.split('\n')[0] }));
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
    if (!validMergeAgeInput(input)) throw new Error('Invalid snapshot');
    console.log(JSON.stringify(mergeAge(input), null, json ? undefined : 2));
    return 0;
  } catch {
    // --json still answers with the report envelope: the same schema the
    // success path emits, readOnly and an error reason, so a script never
    // parses prose on stderr for the failure verdict — the contract the
    // queue-* family already keeps.
    if (json) console.log(JSON.stringify({ schema: 'fleet.merge-age.v1', readOnly: true, error: 'unable to read valid merge-age snapshot' }));
    console.error('error: unable to read valid merge-age snapshot; use --help for its shape');
    return 1;
  }
}
