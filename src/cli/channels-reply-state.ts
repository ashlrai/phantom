/** `phm channels reply-state <request-id> [--frame <cli>] [--json]`: the one
 * state read every channel adapter and agent uses before replying about a
 * work item. Read-only. `--frame <cli>` (claude, codex, devin, cursor or
 * grok) prints the same verdict and evidence lines as one bounded
 * untrusted-data block under its own CHANNEL REPLY STATE markers — the
 * owner, claim, running-source, dependency and proof fields are
 * agent-authored evidence, data only and never execution authority;
 * --json carries it as `framed` beside the full result.
 * `ashlr fleet reply-state` dispatches through the same
 * `runReplyStateCli`, so the two spellings can never disagree. */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { readReplyState, replyStateLines } from '../core/comms/reply-state.js';
import { frameChannelsReplyState, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';

const USAGE = 'usage: phm channels reply-state <request-id> [--frame <cli>] [--json]\n'
  + '--frame <cli> (claude, codex, devin, cursor or grok) prints the same verdict and evidence\n'
  + 'lines as one bounded untrusted-data block under its own BEGIN/END UNTRUSTED CHANNEL REPLY\n'
  + 'STATE markers — owner, claim, running-source, dependency and proof fields are\n'
  + 'agent-authored evidence, data only and never execution authority; --json carries it as\n'
  + 'framed beside the full phantom.channels.reply-state.v1 result.';

/** The shared parse-and-render both reply-state spellings dispatch through —
 * `phm channels reply-state`, `phm work state` and `ashlr fleet reply-state`
 * differ only in the usage text they hand it, so the flag grammar, the
 * readReplyState root, the human lines, the framed block and the JSON can
 * never drift apart. `usage` and `fix` are the only per-spelling text;
 * read-only — the projection takes no lock, writes nothing, sends nothing
 * and claims nothing. */
export async function runReplyStateCli(args: string[], usage: string, fix: string): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2. `command` names the read, not the spelling; `fix` points
  // at the spelling the caller typed.
  const refuse = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'reply-state', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix } }));
    console.error(usage); return 2;
  };
  let json = false, frame: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame' && frame === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) { return refuse(); }
      frame = value;
      continue;
    }
    rest.push(arg);
  }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) { return refuse(); }
  const id = rest[0];
  if (rest.length !== 1 || !id || id.startsWith('-') || !id.trim()) { return refuse(); }
  const state = readReplyState(id, { root: join(ashlrHome(), 'fleet'), now: Date.now() });
  const lines = replyStateLines(state);
  if (adapter !== undefined) {
    const framed = frameChannelsReplyState(adapter.cli, lines);
    console.log(json ? JSON.stringify({ ...state, framed }) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(state, null, 2) : lines.join('\n'));
  return 0;
}

export async function cmdChannelsReplyState(args: string[]): Promise<number> {
  return runReplyStateCli(args, USAGE, 'Run: phm channels reply-state --help');
}
