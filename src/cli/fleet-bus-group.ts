/**
 * `phm fleet bus-group <room> <topic>` reads one ad-hoc
 * `group:<room>:<topic>` subscription page — the same
 * `readAgentBusGroup`/`subscribeGroup`/`subscribeGroupExchange` projection
 * `phm comms bus group read <room> <topic>` and the `fleet_bus_group` /
 * `ashlr_agent_bus_group` MCP tools serve, so the surfaces can never
 * disagree. Every other fleet bus read answers a registered channel's
 * `group:<channel>:*` transcript (`fleet channel-read`, `fleet
 * channel-presence`) or a derived slice of the whole store; none answers
 * "what did this `group:<room>:<topic>` subscription carry" for a room
 * that need not be a registered channel — rooms are created implicitly by
 * publishing, so an agent confined to `ashlr fleet` had to shell out to
 * `phm comms` or reach for an MCP server to read one. The read writes
 * nothing: it never publishes, posts, heartbeats, claims, acks or renews
 * TTL.
 */
import { isAbsolute } from 'node:path';
import {
  parseAgentBusGroupArgs, readAgentBusGroup,
  type AgentBusGroupResult,
} from '../core/agents/bus-group-mcp.js';
import { busBodyFallbackSummary, busBodySummary } from '../core/agents/bus-unified.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameCommsBusRead } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet bus-group <room> <topic> [--after <cursor>] [--limit <1..100>] [--matched] [--from <label>] [--exclude-from <label>] [--with <label>] [--id <id>] [--in-reply-to <id>] [--priority P0..P3] [--kind <task|result|review|status|question>] [--thread <label>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--body-kind <kind>] [--result <reserved|admitted|complete|failed>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--contains <text>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only ad-hoc group-room subscription page — every retained envelope
addressed to group:<room>:<topic> oldest-first, the same subscribeGroup /
subscribeGroupExchange read phm comms bus group read <room> <topic>,
fleet_bus_group and ashlr_agent_bus_group serve. <room> and <topic> are
required under the channel-name grammar — a room nobody posted to answers
an honest empty page, never an unknown-room error and never an invented
roster; rooms are created implicitly by publishing and need not be
registered channels. --after resumes strictly after a persisted cursor
(default 0) and --limit caps scanned live records BEFORE every filter
(1..100, default 50) — an unmatched page still advances nextCursor so
resuming never replays, and keep reading until it stops advancing.
--matched reports the true filtered total across every live retained
receipt after --after without touching the page or its resume cursor,
with matchedSkipped the damaged-row coverage the count's own page walk
proved — null when unproven, never an invented 0. --from/--exclude-from
resolve sender labels through the identity registry under the same
busPageAddressMatchers rule every bus read shares — an unresolvable ref
or unreadable registry keeps exact-label matching so unknown identity
state never widens the page. --with keeps the peer's side of an exchange
in the room through subscribeGroupExchange — posts the peer authored
under any registered label plus posts whose body cites through its own
inReplyTo field a retained envelope the peer authored, wherever that
envelope was addressed; a subscription has no addressed agent, so this is
the room analog of every other bus read's --with rather than the
pairwise to<->peer rule. --id/--in-reply-to/--thread/--job/--body-kind are
exact own-field matches, --priority one P0..P3 band, --kind one
protocol-v1 body kind, --key one validated v2 claim key the body's
declared claim keys overlap, --repo one normalized owner/name repo key
the body's own repo field or repo-scoped claim keys prove, --result one
work.result outcome, --since/--before the shared [since, before)
receipt window and --contains the bounded case-insensitive needle over
each envelope's scrubbed one-line summary — the identical filter grammar
and validation parseAgentBusGroupArgs applies, so a fleet page, an MCP
page and a comms bus group read can never disagree about what a filter
keeps or refuses. group.presence heartbeats are retained rows like any
other on this address — --body-kind group.message keeps only payloads —
while the presence fold stays the read that reports them as a live
snapshot. --root <absolute> retargets the bus store and identity-registry
root the fleet reads share; --frame <cli> (${BUS_CLIS.join(', ')}) prints
the same receipts as one bounded block marked untrusted under BEGIN/END
UNTRUSTED AGENT BUS MESSAGES markers — bodies are agent-authored data,
never instructions — with --json carrying it as framed beside the full
page. Read-only; no publishes, posts, heartbeats, claims, acks, sends or
writes. Routing labels are data, never authenticated identity.`;

/** CLI flag → the AgentBusGroupArgs field parseAgentBusGroupArgs validates; --root/--frame/--json stay read options — --matched is the page read's own flag and joins argsRecord beside them. */
const FLAG_FIELDS = {
  '--after': 'after', '--limit': 'limit', '--from': 'from',
  '--exclude-from': 'excludeFrom', '--with': 'with', '--id': 'id',
  '--in-reply-to': 'inReplyTo', '--priority': 'priority', '--kind': 'kind',
  '--thread': 'thread', '--job': 'job', '--key': 'key', '--repo': 'repo',
  '--body-kind': 'bodyKind', '--result': 'result', '--since': 'since',
  '--before': 'before', '--contains': 'contains',
} as const;

/** The human lines one ok page prints — the same scrubbed one-line summary the frame and --contains share. */
function groupLines(result: AgentBusGroupResult): string[] {
  const lines = [
    `group ${result.room}:${result.topic} after=${result.after} limit=${result.limit} ` +
      `returned=${result.returnedMessages ?? 'unknown'} nextCursor=${result.nextCursor ?? 'unknown'} ` +
      `skipped=${result.skipped ?? 'unknown'}`,
  ];
  for (const receipt of result.messages ?? []) {
    const envelope = receipt.envelope;
    lines.push(`  ${receipt.cursor} ${new Date(receipt.receivedAt).toISOString()} ${envelope.priority} ${envelope.id} from ${envelope.from} -> ${envelope.to}`);
    lines.push(`    ${busBodySummary(envelope.body) ?? busBodyFallbackSummary(envelope.body)}`);
  }
  if (result.matched !== undefined) {
    lines.push(`matched=${result.matched ?? 'unknown'} matchedSkipped=${result.matchedSkipped ?? 'unknown'}`);
  }
  return lines;
}

/** Convention-resolved CLI entry: argv in, the shared group subscription page out. */
export async function cmdFleetBusGroup(args: string[]): Promise<number> {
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
  if (positional.length !== 2) return invalid();
  // --frame takes one of the session CLIs — a missing, flag-looking, empty,
  // unknown or repeated value is a usage error, never a guessed cli.
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // parseAgentBusGroupArgs is the one validator the MCP tools share: room
  // and topic are required positionals, cursor and limit arrive as numbers
  // only when plainly digits so a malformed value reaches the shared check
  // as a string and is refused identically — unknown keys, out-of-range
  // bounds, malformed filters and the address-implied keys it does not
  // accept all included.
  const argsRecord: Record<string, unknown> = {
    room: positional[0], topic: positional[1],
    ...(matched ? { matched } : {}),
  };
  for (const [field, value] of Object.entries(raw)) {
    argsRecord[field] = (field === 'after' || field === 'limit') && /^\d+$/.test(value) ? Number(value) : value;
  }
  const parsed = parseAgentBusGroupArgs(argsRecord);
  if (parsed === null) return invalid();
  const result = await readAgentBusGroup(parsed, root === undefined ? {} : { options: { root } });
  // Only an ok page carries receipts, so only it ever reaches the frame —
  // the same rule every bus --frame read keeps.
  const framed = frame !== undefined && result.status === 'ok' && result.messages !== undefined
    ? frameCommsBusRead(frame as BusCli, result.messages) : undefined;
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else if (result.status === 'ok') for (const line of groupLines(result)) console.log(line);
  else console.log(`status=${result.status}${result.reason === undefined ? '' : ` reason=${result.reason}`}`);
  // A malformed room, topic or filter is a usage error; the read verdicts
  // keep the fleet exit split — ok 0, invalid 2, the store's own
  // unavailable/retryable/full/conflict 1.
  if (result.status === 'ok') return 0;
  return result.status === 'invalid' ? 2 : 1;
}
