import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameOwnerThread } from '../core/agents/bus-cli-adapters.js';
import { listThread } from '../core/vision/leader-thread.js';
import { LEADER_THREAD_CHANNELS, type LeaderThreadChannel, type LeaderThreadMessage } from '../core/vision/leader-thread-types.js';

const usage = 'Usage: ashlr fleet leader-search <terms...> [--channel CHANNEL] [--from mason|leader] [--limit 20] [--frame <cli>] [--json]';

/** One plain line per match: time, who relayed it, channel, id, then the clipped text. */
function leaderSearchLine(message: LeaderThreadMessage): string {
  return `${new Date(message.at).toLocaleString()} ${message.from}/${message.channel} ${message.id} ${message.text.replace(/\s+/g, ' ').slice(0, 160)}`;
}

export async function cmdFleetLeaderSearch(args: string[]): Promise<number> {
  const terms: string[] = [];
  let channel: LeaderThreadChannel | undefined;
  let from: 'mason' | 'leader' | undefined;
  let limit = 20;
  let frame: BusCli | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      console.log(usage);
      return 0;
    }
    if (arg === '--json') { json = true; continue; }
    if (arg === '--channel' || arg === '--from' || arg === '--limit' || arg === '--frame') {
      const value = args[++i];
      if (arg === '--channel' && value && (LEADER_THREAD_CHANNELS as readonly string[]).includes(value)) channel = value as LeaderThreadChannel;
      else if (arg === '--from' && (value === 'mason' || value === 'leader')) from = value;
      else if (arg === '--limit' && value && /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 200) limit = Number(value);
      // The same --frame rule every owner-thread read applies: one of the
      // session CLIs, once; a missing, unknown or repeated value is a usage error.
      else if (arg === '--frame' && value && (BUS_CLIS as readonly string[]).includes(value) && frame === undefined) frame = value as BusCli;
      else { console.error(`invalid ${arg}`); return 2; }
    } else if (arg.startsWith('-')) { console.error(`unknown option: ${arg}`); return 2; }
    else terms.push(arg);
  }
  if (!terms.join(' ').trim()) { console.error('search terms are required'); return 2; }
  const matches = listThread({ q: terms.join(' '), channel, from, limit });
  // --frame prints the same lines as one bounded block marked untrusted —
  // every match is channel-relayed conversation text — with --json carrying
  // it as `framed` beside the full read, the same discipline `phm leader
  // thread` applies under the shared OWNER THREAD markers. An empty result
  // frames its own state line, never an invented conversation.
  if (frame !== undefined) {
    const framed = frameOwnerThread(frame, matches.length === 0 ? ['no matches'] : matches.map(leaderSearchLine));
    console.log(json ? JSON.stringify({ matches, framed }) : framed);
    return 0;
  }
  if (json) console.log(JSON.stringify({ matches }));
  else if (!matches.length) console.log('no matches');
  else for (const message of matches) console.log(leaderSearchLine(message));
  return 0;
}
