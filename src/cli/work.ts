/** `phm work state <id> [--frame <cli>] [--json]`: the same one-state read as
 * `phm channels reply-state`, under the plain name chat replies refer to. */
import { cmdChannelsReplyState } from './channels-reply-state.js';

const USAGE = 'usage: phm work state <id> [--frame <cli>] [--json]';

export async function cmdWork(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  if (args[0] !== 'state') {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'work', readOnly: true,
      error: { code: 'usage', message: USAGE.split('\n')[0], fix: 'Run: phm work --help' } }));
    console.error(USAGE); return 2;
  }
  return cmdChannelsReplyState(args.slice(1));
}
