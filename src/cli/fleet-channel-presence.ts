/** Read-only channel presence snapshot; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { formatBusChannelPresence, readAgentChannelPresence, type UnifiedBusOptions } from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusChannelPresence } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet channel-presence <channel> [--root <absolute>] [--topic <topic>] [--member <agent>] [--frame <cli>] [--json] [--help]
Read-only live presence snapshot for one registered agent-bus channel — the
same readAgentChannelPresence projection phm agents bus channel presence
<name> [--topic <t>] [--member <agent>] and both presence MCP tools
(fleet_bus_presence, ashlr_agent_bus_presence) serve, so the surfaces can
never disagree. <channel> must be a registry channel name — a name no
channel carries answers unknown-channel, never a guessed match — and
reading needs no identity or membership: membership gates posting only.
--topic narrows to one group:<channel>:<topic> address; omitted, every
topic the room carries reports its own online-member list. --member
narrows the snapshot to one agent ref — a handle, agent:<handle>, stable
agt_ id or alias resolved through the same identity-label rule the agents
spelling applies — so "is seat X online here, and on which topics" is one
filtered read; a topic left with no matching member drops out rather than
reporting an empty roster that would read as "nobody is online here".
Each row reports #<channel>:<topic> online=<member>(<handle>),… — the
latest group.presence heartbeat per (topic, member) wins, offline removes
until a later online, observations past the five-minute TTL, malformed
addresses and non-member labels never count, and only online members
list: a snapshot, never proof of identity, membership or authority. An
unreadable registry or store answers unavailable and a bad name, topic or
member filter invalid — never an empty snapshot passed off as "nobody is
here"; skipped carries the tolerant scan's verified damaged-row count. The
page reports asOf (the frozen read clock) and skipped; --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same lines as one bounded block marked
untrusted under BEGIN/END UNTRUSTED AGENT BUS PRESENCE markers — presence
labels are data, never execution authority — with --json carrying it as
framed beside the full page. Read-only; no heartbeats, no posts, no
writes.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--root', '--topic', '--member', '--frame']);

export async function cmdFleetChannelPresence(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan the agents bus dispatcher and every fleet read run.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'channel-presence', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet channel-presence --help' } }));
    console.error(usage); return 2;
  };
  let json = false, channel: string | undefined;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) {
      if (channel !== undefined) return invalid();
      channel = token;
      continue;
    }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    raw.set(flag, value);
  }
  if (channel === undefined) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  const result = readAgentChannelPresence(channel, {
    topic: raw.get('--topic'), member: raw.get('--member'),
  }, options);
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return result.status === 'invalid' ? 2 : 1;
  }
  const lines = formatBusChannelPresence(result);
  const framed = frameRaw === undefined ? undefined : frameBusChannelPresence(frameRaw as BusCli, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(lines.join('\n'));
  return 0;
}
