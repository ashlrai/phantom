import { readFile } from 'node:fs/promises';
import { queueAge, validQueueAgeEvents } from '../core/fleet/queue-age.js';
export { queueAge };
export type { QueueAgeEvent } from '../core/fleet/queue-age.js';

const usage = 'Usage: phm fleet queue-age --events <events.json> [--json]\nRead-only PR delays, longest first. JSON array: [{"pr":"owner/repo#1","event":"created","ts":"2026-01-01T00:00:00Z"}]. Events: created, queue_entered, merged. Repeated distinct boundaries are ambiguous; missing or reversed times stay unmeasured.';
const labels = { creation_to_queue: 'creation to queue', queue_to_merge: 'queue to merge', creation_to_merge: 'creation to merge' };

export async function cmdFleetQueueAge(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // A refused invocation or unreadable events file answers --json with the
  // report's own schema'd error envelope, never bare text a parser cannot read.
  const usageFail = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schema: 'fleet.queue-age.v1', readOnly: true, error: usage.split('\n')[0] }));
    console.error(usage);
    return 2;
  };
  let path: string | undefined, json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json' && !json) json = true;
    else if (args[i] === '--events' && !path && args[i + 1] && !args[i + 1]!.startsWith('-')) path = args[++i];
    else return usageFail();
  }
  if (!path) return usageFail();
  try {
    const input: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!validQueueAgeEvents(input)) throw new Error('Invalid events');
    const report = queueAge(input);
    if (json) console.log(JSON.stringify(report));
    else {
      if (!report.prs) console.log('No PR events.');
      for (const delay of report.oldest_delays) console.log(`${delay.pr}: ${labels[delay.phase]} took ${delay.seconds}s`);
      for (const row of report.entries) for (const delay of row.delays) {
        if (delay.reason) console.log(`${row.pr}: ${labels[delay.phase]} unmeasured (${delay.reason} times)`);
      }
    }
    return 0;
  } catch {
    if (json) console.log(JSON.stringify({ schema: 'fleet.queue-age.v1', readOnly: true, error: 'unable to read valid PR events; use --help for the format' }));
    else console.error('error: unable to read valid PR events; use --help for the format');
    // --json still answers with the report envelope: the same schema the
    // success path emits, readOnly and an error reason, so a script never
    // parses prose on stderr for the failure verdict — the contract the
    // unfed/skip-reasons family already keeps.
    if (json) console.log(JSON.stringify({ schema: 'fleet.queue-age.v1', readOnly: true, error: 'unable to read valid PR events' }));
    console.error('error: unable to read valid PR events; use --help for the format');
    return 1;
  }
}
