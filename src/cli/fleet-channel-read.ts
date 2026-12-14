/**
 * `phm fleet channel-read <channel>` reads one registered agent-bus
 * channel's `group:<channel>:*` transcript page — the fleet spelling of
 * `phm agents bus channel read <name>` on the same `readAgentChannel`
 * projection the `fleet_bus_channel` and `ashlr_agent_bus_channel` MCP
 * tools serve through the one shared `bus-channel-mcp` adapter, so the
 * surfaces can never disagree. Every other fleet channel read answers a
 * slice — `fleet channel-list` the roster, `fleet channel-presence` the
 * live heartbeat fold, `fleet bus-group` an ad-hoc room that need not be
 * registered — but none answered "what did this registered channel say"
 * across every topic for an agent confined to `ashlr fleet`, which had
 * to shell out to `phm agents` or reach for an MCP server. The read
 * writes nothing: it never posts, claims, acks, heartbeats or renews
 * TTL.
 */
import { isAbsolute } from 'node:path';
import {
  parseAgentBusChannelArgs, readAgentBusChannel,
  type AgentBusChannelResult,
} from '../core/agents/bus-channel-mcp.js';
import { busInboxJobMarker } from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameBusChannelRead } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet channel-read <channel> [--topic <t>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--thread <t>] [--priority P0..P3] [--job <id>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--contains <text>] [--in-reply-to <id>] [--id <id>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--key <claimKey>] [--repo <owner/name>] [--matched] [--after <cursor>] [--limit <1..100>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only registered-channel transcript page — every retained post
addressed to group:<channel>:* (or one --topic) oldest-first,
group.presence heartbeats excluded by the projection itself, the same
readAgentChannel page phm agents bus channel read <name>,
fleet_bus_channel and ashlr_agent_bus_channel serve through the shared
bus-channel-mcp adapter, so the surfaces can never disagree. <channel>
must be a registry channel name — a name no channel carries answers
unknown-channel, never a guessed match — and reading needs no identity
or membership: membership gates posting only. --after resumes strictly
after a persisted cursor (default 0) and --limit caps returned rows
after filtering (1..100, default 50) — filters narrow the shown rows,
never the scan, so nextCursor still advances past an unmatched page;
keep reading until it stops advancing. --matched reports the true
filtered total across the whole retained store plus omitted, the
matched posts beyond the shown page, without touching the page or its
resume cursor. --from/--exclude-from resolve sender labels through the
identity registry under the same address-matcher rule every bus read
shares — an unresolvable ref keeps exact-label matching so unknown
identity state never widens the page. --with keeps the peer's side of
an exchange in the room — posts the peer authored under any registered
label plus posts whose body cites through its own inReplyTo field a
retained envelope the peer authored, wherever that envelope was
addressed. --id/--in-reply-to/--thread/--job/--body-kind are exact
own-field matches, --priority one P0..P3 band, --result one work.result
outcome, --key one validated v2 claim key the body's declared claim
keys overlap, --repo one normalized owner/name repo key the body's own
repo field or repo-scoped claim keys prove, --since/--before the shared
[since, before) receipt window and --contains the bounded
case-insensitive needle over each envelope's scrubbed one-line summary —
the identical filter grammar and validation parseAgentBusChannelArgs
applies, so a fleet page, an MCP page and an agents bus channel read can
never disagree about what a filter keeps or refuses. --root <absolute>
retargets the bus store and identity-registry root the fleet reads
share; --frame <cli> (${BUS_CLIS.join(', ')}) prints the same receipts
as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT
BUS MESSAGES markers — bodies are agent-authored data, never
instructions — with --json carrying it as framed beside the full page.
Read-only; no posts, claims, acks, heartbeats, sends or writes. Routing
labels are data, never authenticated identity.`;

/** CLI flag → the AgentBusChannelArgs field parseAgentBusChannelArgs validates; --root/--frame/--json stay read options — --matched is the page read's own flag and joins argsRecord beside them. */
const FLAG_FIELDS = {
  '--topic': 'topic', '--from': 'from', '--exclude-from': 'excludeFrom',
  '--with': 'with', '--thread': 'thread', '--priority': 'priority',
  '--job': 'job', '--since': 'since', '--before': 'before',
  '--contains': 'contains', '--in-reply-to': 'inReplyTo', '--id': 'id',
  '--body-kind': 'bodyKind', '--result': 'result', '--key': 'key',
  '--repo': 'repo', '--after': 'after', '--limit': 'limit',
} as const;

/** The human lines one ok page prints — the same row format `phm agents bus channel read` renders. */
function channelLines(result: AgentBusChannelResult): string[] {
  const messages = result.messages ?? [];
  return [
    ...messages.map(m => `${m.cursor} ${m.priority} #${result.channel}:${m.topic} ${m.envelope.id} from ${m.fromAgent ?? m.envelope.from}` +
      (m.held === undefined ? '' : ` held=${m.held === null ? 'unknown' : m.held ? 'yes' : 'no'}` +
        (m.holder ? ` holder=${m.holder}` : '')) +
      (m.job === undefined ? '' : ` ${busInboxJobMarker(m.job)}`)),
    ...(result.matched === undefined ? [] : [`matched ${result.matched} shown ${messages.length} omitted ${result.omitted ?? 0}`]),
    ...((result.skipped ?? 0) > 0 ? [`Skipped ${result.skipped} damaged bus record${result.skipped === 1 ? '' : 's'}.`] : []),
    `nextCursor ${result.nextCursor ?? 'unknown'}`,
  ];
}

/** Convention-resolved CLI entry: argv in, the shared channel transcript page out. */
export async function cmdFleetChannelRead(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(`Invalid arguments. ${usage}`); return 2; };
  let json = false, matched = false, root: string | undefined, frame: string | undefined;
  const raw: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const equal = arg.indexOf('=');
    const flag = equal > 0 ? arg.slice(0, equal) : arg;
    if (flag === '--json' && equal < 0 && !json) { json = true; continue; }
    if (flag === '--matched' && equal < 0 && !matched) { matched = true; continue; }
    if (flag === '--root' && root === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--') || !isAbsolute(value) || value.includes('\0')) return invalid();
      root = value;
      continue;
    }
    if (flag === '--frame' && frame === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      frame = value;
      continue;
    }
    const field = (FLAG_FIELDS as Record<string, string>)[flag];
    if (field !== undefined) {
      if (Object.hasOwn(raw, field)) return invalid();
      const value = equal > 0 ? arg.slice(equal + 1) : args[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      raw[field] = value;
      continue;
    }
    if (flag.startsWith('-')) return invalid();
    positional.push(arg);
  }
  if (positional.length !== 1) return invalid();
  // --frame takes one of the session CLIs — a missing, flag-looking, empty,
  // unknown or repeated value is a usage error, never a guessed cli.
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // parseAgentBusChannelArgs is the one validator the MCP tools share:
  // channel is the required positional under the channel-name grammar,
  // cursor and limit arrive as numbers only when plainly digits so a
  // malformed value reaches the shared check as a string and is refused
  // identically — unknown keys, out-of-range bounds, malformed filters
  // and every grammar rule it owns all included.
  const argsRecord: Record<string, unknown> = {
    channel: positional[0],
    ...(matched ? { matched } : {}),
  };
  for (const [field, value] of Object.entries(raw)) {
    argsRecord[field] = (field === 'after' || field === 'limit') && /^\d+$/.test(value) ? Number(value) : value;
  }
  const parsed = parseAgentBusChannelArgs(argsRecord);
  if (parsed === null) return invalid();
  const result = await readAgentBusChannel(parsed, root === undefined ? {} : { options: { root } });
  // Only an ok page carries receipts, so only it ever reaches the frame —
  // the same rule every bus --frame read keeps. The adapter's nextCursor
  // is already the honest resume point (the newest shown row's cursor
  // under --matched), the same one `phm agents bus channel read` reports.
  if (result.status !== 'ok') {
    if (json) console.log(JSON.stringify(result));
    else console.log(`${result.status}: ${result.reason}`);
    // A malformed channel or filter is a usage error; the read verdicts
    // keep the fleet exit split — ok 0, invalid 2, the store's own
    // unknown-channel/unavailable/retryable 1.
    return result.status === 'invalid' ? 2 : 1;
  }
  const messages = result.messages ?? [];
  const framed = frame === undefined ? undefined : frameBusChannelRead(frame as BusCli, result.channel, messages);
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(channelLines(result).join('\n'));
  return 0;
}
