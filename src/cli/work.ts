/** `phm work state <id> [--json]`: the same one-state read as
 * `phm channels reply-state`, under the plain name chat replies refer to. */
import { cmdChannelsReplyState } from './channels-reply-state.js';

const USAGE = 'usage: phm work state <id> [--json]';

export async function cmdWork(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  // --json can sit after the failing token, so the usage refusal reads it off
  // raw argv — the same rule the comms read verbs follow: a --json consumer
  // gets the standard command envelope on stdout while stderr keeps usage.
  if (args[0] !== 'state') {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work', readOnly: true,
      error: { code: 'usage', message: USAGE, fix: 'Run: phm work --help' } }));
    console.error(USAGE);
    return 2;
  }
  return cmdChannelsReplyState(args.slice(1));
}
