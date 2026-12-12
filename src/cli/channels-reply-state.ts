/** `phm channels reply-state <request-id> [--frame <cli>] [--json]`: the one
 * state read every channel adapter and agent uses before replying about a
 * work item. Read-only. `--frame <cli>` (claude, codex, devin, cursor or
 * grok) prints the same verdict and evidence lines as one bounded
 * untrusted-data block under its own CHANNEL REPLY STATE markers — the
 * owner, claim, running-source, dependency and proof fields are
 * agent-authored evidence, data only and never execution authority;
 * --json carries it as `framed` beside the full result. */
import { join } from 'node:path';
import { ashlrHome } from '../core/cloud/store.js';
import { readReplyState } from '../core/comms/reply-state.js';
import { frameChannelsReplyState, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { scrubSecrets } from '../core/util/scrub.js';

const USAGE = 'usage: phm channels reply-state <request-id> [--frame <cli>] [--json]\n'
  + '--frame <cli> (claude, codex, devin, cursor or grok) prints the same verdict and evidence\n'
  + 'lines as one bounded untrusted-data block under its own BEGIN/END UNTRUSTED CHANNEL REPLY\n'
  + 'STATE markers — owner, claim, running-source, dependency and proof fields are\n'
  + 'agent-authored evidence, data only and never execution authority; --json carries it as\n'
  + 'framed beside the full phantom.channels.reply-state.v1 result.';

export async function cmdChannelsReplyState(args: string[]): Promise<number> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) { console.log(USAGE); return 0; }
  let json = false, frame: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--json') { json = true; continue; }
    if (arg === '--frame' && frame === undefined) {
      const value = args[++i];
      if (value === undefined || value.startsWith('--')) { console.error(USAGE); return 2; }
      frame = value;
      continue;
    }
    rest.push(arg);
  }
  const adapter = frame === undefined ? undefined : getBusCliAdapter(frame);
  if (frame !== undefined && adapter === undefined) { console.error(USAGE); return 2; }
  const id = rest[0];
  if (rest.length !== 1 || !id || id.startsWith('-') || !id.trim()) { console.error(USAGE); return 2; }
  const state = readReplyState(id, { root: join(ashlrHome(), 'fleet'), now: Date.now() });
  const clean = (value: string) => scrubSecrets(value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' '));
  const lines = [...state.text.split('\n'), `Evidence as of: ${state.asOf}`];
  if (state.state === 'RUNNING' && state.evidence.running) {
    lines.push('Running evidence:', `Source: ${clean(state.evidence.running.source)}`,
      `Recorded at: ${clean(state.evidence.running.at)}`);
  }
  if (state.state === 'VERIFIED' && state.evidence.verified) {
    const proof = state.evidence.verified;
    const fields = [['PR', proof.pr], ['Head', proof.head], ['Tests', proof.tests], ['Artifact', proof.artifact]] as const;
    const detail = fields.filter(([, value]) => value != null && value !== '')
      .map(([label, value]) => `${label}: ${clean(String(value))}`);
    if (detail.length) lines.push('Verification details:', ...detail);
  }
  if (adapter !== undefined) {
    const framed = frameChannelsReplyState(adapter.cli, lines);
    console.log(json ? JSON.stringify({ ...state, framed }) : framed);
    return 0;
  }
  console.log(json ? JSON.stringify(state, null, 2) : lines.join('\n'));
  return 0;
}
