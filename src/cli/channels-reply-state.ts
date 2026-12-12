/** `phm channels reply-state <request-id> [--frame <cli>] [--json]`: the one
 * state read every channel adapter and agent uses before replying about a
 * work item. Read-only. `--frame <cli>` prints the same read as one bounded
 * block marked untrusted under BEGIN/END UNTRUSTED CHANNEL REPLY STATE
 * markers — the verdict line interpolates agent-authored owner, claim, PR,
 * head, tests, artifact and dependency fields — with --json carrying it as
 * framed beside the full ReplyState. */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { readReplyState, type ReplyState } from '../core/comms/reply-state.js';
import { scrubSecrets } from '../core/util/scrub.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameChannelsReplyState } from '../core/agents/bus-cli-adapters.js';

const USAGE = 'usage: phm channels reply-state <request-id> [--frame <cli>] [--json]';

/** Strip the same control bytes and line/paragraph separators the reply-state
 * classifier strips from untrusted receipt text before it becomes a display
 * line. Built from char codes so the source stays plain ASCII. */
const STRIP_CONTROLS = new RegExp(`[\\x00-\\x1f\\x7f-\\x9f${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]+`, 'g');

/** The human read's lines: the state head and evidence line `state.text`
 * carries, the as-of stamp and the optional running or verification detail
 * rows — shared with the --frame read so the framed block and the plain
 * read can never disagree. */
function replyStateLines(state: ReplyState): string[] {
  const clean = (value: string) => scrubSecrets(value.replace(STRIP_CONTROLS, ' '));
  const lines = state.text.split('\n');
  lines.push(`Evidence as of: ${state.asOf}`);
  if (state.state === 'RUNNING' && state.evidence.running) {
    lines.push('Running evidence:', `Source: ${clean(state.evidence.running.source)}`, `Recorded at: ${clean(state.evidence.running.at)}`);
  }
  if (state.state === 'VERIFIED' && state.evidence.verified) {
    const proof = state.evidence.verified;
    const fields = [['PR', proof.pr], ['Head', proof.head], ['Tests', proof.tests], ['Artifact', proof.artifact]] as const;
    const details = fields.filter(([, value]) => value != null && value !== '')
      .map(([label, value]) => `${label}: ${clean(String(value))}`);
    if (details.length) lines.push('Verification details:', ...details);
  }
  return lines;
}

export async function cmdChannelsReplyState(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  const json = args.includes('--json');
  let frame: BusCli | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') continue;
    if (arg === '--frame' || arg.startsWith('--frame=')) {
      // The same --frame rule every bus and comms read applies: one of the
      // five session CLIs — a missing, flag-looking, repeated or unknown
      // value is a usage error, never a guessed cli.
      if (frame !== undefined) { console.error(USAGE); return 2; }
      const eq = arg.indexOf('=');
      const value = eq >= 0 ? arg.slice(eq + 1) : args[++i];
      if (value === undefined || !(BUS_CLIS as readonly string[]).includes(value)) { console.error(USAGE); return 2; }
      frame = value as BusCli;
      continue;
    }
    rest.push(arg);
  }
  const id = rest[0];
  if (rest.length !== 1 || !id || id.startsWith('-') || !id.trim()) { console.error(USAGE); return 2; }
  const state = readReplyState(id, { root: join(ashlrHome(), 'fleet'), now: Date.now() });
  if (frame !== undefined) {
    // The same lines the plain read prints, inside one bounded block marked
    // untrusted; --json carries it as framed beside the full ReplyState.
    const framed = frameChannelsReplyState(frame, replyStateLines(state));
    console.log(json ? JSON.stringify({ ...state, framed }, null, 2) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(state, null, 2) : replyStateLines(state).join('\n'));
  return 0;
}
