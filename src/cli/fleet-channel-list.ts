/** Read-only agent-bus channel roster; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import { formatBusChannelList, listBusChannels, type UnifiedBusOptions } from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusChannelList } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet channel-list [--agent <agent>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-bus channel roster — the same listBusChannels projection
phm agents bus channel list [--agent <agent>] [--contains <text>] and both
channel-roster MCP tools (fleet_agent_channels, ashlr_agent_bus_channels)
serve, so the surfaces can never disagree. Every registered group: channel
name-sorted with member handles in join order, creator and creation time —
or only the channels --agent's resolved identity belongs to: a handle,
agent:<handle>, stable agt_ id or alias through the same identity-label
rule every bus read shares, an unresolvable ref answering unknown-agent,
never a guessed membership. --contains keeps only channel names carrying
the needle as a case-insensitive substring under the same bounded
busReadContains text every bus --contains applies — names are the
roster's only free text, member handles already narrowing through
--agent — and the applied needle echoes on ok so a filtered roster never
passes as the whole directory. A missing registry is a verified-empty
list (source: missing), an unreadable one unavailable and a rejected
needle invalid — never an empty list. Membership says who may post — it
is not proof of presence, attention or authority. --frame <cli>
(${BUS_CLIS.join(', ')}) prints the same lines as one bounded block marked
untrusted under BEGIN/END UNTRUSTED AGENT BUS CHANNELS markers — channel
names and member handles are registered routing labels, never execution
authority — with --json carrying it as framed beside the full page.
Read-only; no posts, no joins, no leaves, no writes.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set(['--agent', '--contains', '--root', '--frame']);

export async function cmdFleetChannelList(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan the agents bus dispatcher and every fleet read run.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  // --json answers the standard read-only command envelope on stdout —
  // {schemaVersion, command, readOnly, error:{code,message,fix}} — the same
  // refusal shape the fleet-read verbs print, read off raw argv since the
  // failing token can precede the flag; stderr keeps the prose usage and
  // exit stays 2.
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'channel-list', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet channel-list --help' } }));
    console.error(usage); return 2;
  };
  let json = false;
  const raw = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    // The roster read takes no positional operand — a bare token is a
    // usage error, never a guessed channel name.
    if (!token.startsWith('-')) return invalid();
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
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  const options: UnifiedBusOptions = root === undefined ? {} : { root };
  const result = listBusChannels(raw.get('--agent'), options, raw.get('--contains'));
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    return result.status === 'invalid' ? 2 : 1;
  }
  const lines = formatBusChannelList(result);
  const framed = frameRaw === undefined ? undefined : frameBusChannelList(frameRaw as BusCli, lines);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(lines.join('\n'));
  return 0;
}
