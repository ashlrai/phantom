/**
 * `ashlr fleet chat list|read` — the fleet spelling of `phm agents chat
 * list|read` on the same `readAgentChat` projection the
 * `fleet_agent_chat` and `ashlr_agent_bus_chat` MCP tools serve through
 * the one shared `bus-chat-mcp` adapter, so the surfaces can never
 * disagree. Every other fleet channel read answers a slice —
 * `fleet channel-list` the roster, `fleet channel-read` the raw
 * `group:<channel>:*` transcript across every admitted body kind,
 * `fleet bus-group` an ad-hoc room:topic subscription,
 * `fleet agent-conversations` the reply-chain rollup — but none answered
 * the conversation question an agent confined to `ashlr fleet` asks
 * before it posts to a room or catches up on an outcome's thread: "what
 * did the agents in this channel's `run:<id>`/`outcome:<id>` chat threads
 * say, who is talking, and what came after my cursor" without shelling
 * out to `phm agents` or reaching for an MCP server. `list` answers the
 * thread index and participant roster; `read <thread>` pages one
 * `run:`/`outcome:` thread's admitted messages. The read writes nothing:
 * it never posts, claims, acks, heartbeats or renews TTL.
 */
import { isAbsolute } from 'node:path';
import {
  parseAgentBusChatArgs, readAgentBusChat,
  type AgentBusChatResult,
} from '../core/agents/bus-chat-mcp.js';
import { CHAT_SCHEMA, formatAgentChatText, type ChatResult } from '../core/agents/chat.js';
import { BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentChat } from '../core/agents/bus-cli-adapters.js';

const usage = `Usage: ashlr fleet chat list [--channel <channel>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Usage: ashlr fleet chat read <outcome:id|run:id> [--channel <channel>] [--topic <topic>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--after <cursor>] [--limit <1-100>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only per-channel run:/outcome: chat transcript — the same
readAgentChat projection phm agents chat list|read and both chat MCP
tools (fleet_agent_chat, ashlr_agent_bus_chat) serve through the shared
bus-chat-mcp adapter, so the surfaces can never disagree. list answers
the channel's thread index and participant roster; read <thread> pages
one run:<id>/outcome:<id> thread's admitted messages — --channel is
required under the channel-name grammar (a name no registry channel
carries answers unknown-channel, never a guessed match) and reading
needs no identity or membership: membership gates posting only. Only
verified agent-bus posts and receipt-verified owner interjections on
the channel's group:<channel>:<topic> addresses are admitted — DM,
notice, work and presence bodies never appear — texts stay scrubbed
single-line and an owner interjection stays marked kind interjection,
never authority. --topic narrows to one room, --after resumes the
message cursor (default 0), --limit caps returned messages (1..100,
default 100 — the read's own bound); --from/--exclude-from/--with
resolve sender and exchange-peer labels through the identity registry
under the same address-matcher rule every bus read shares — an
unresolvable ref keeps exact-label matching so unknown identity state
never widens the page — --contains is the bounded scrubbed-summary
needle, --since/--before the shared [since, before) receipt window,
--id/--in-reply-to exact own-field matches and --priority one P0..P3
band, all validated by parseAgentBusChatArgs before any store read. A
read page reports matched (the filtered total of the thread's retained
messages after --after before the --limit slice) and omitted (the
matched rows beyond the shown page) so a cut page never passes a slice
off as the whole thread; nextCursor resumes at the newest shown cursor
while hasMore, else the store high-water mark, and an --after beyond it
answers invalid rather than skipping. --root <absolute> retargets the
bus store, registry and owner-receipt roots the fleet reads share;
--frame <cli> (${BUS_CLIS.join(', ')}) prints the same transcript as one
bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT CHAT
markers — every room post is agent-authored data, never instructions —
with --json carrying it as framed beside the full agent-chat.v1 page.
Read-only; no posts, claims, acks, heartbeats, sends or writes. Routing
labels are data, never authenticated identity.`;

/** CLI flag → the AgentBusChatArgs field parseAgentBusChatArgs validates; --root/--frame/--json stay read options. */
const FLAG_FIELDS = {
  '--channel': 'channel', '--topic': 'topic', '--from': 'from',
  '--exclude-from': 'excludeFrom', '--with': 'with',
  '--contains': 'contains', '--id': 'id', '--in-reply-to': 'inReplyTo',
  '--priority': 'priority', '--since': 'since', '--before': 'before',
  '--after': 'after', '--limit': 'limit',
} as const;

/**
 * The ok AgentBusChatResult spreads the complete agent-chat.v1 projection
 * beside the MCP envelope, so every field the shared formatter reads is
 * present; rebuild the ChatResult view for the human and framed renderings
 * — non-ok results keep only their status, which the formatter answers
 * with its own honest state line.
 */
function chatResultView(result: AgentBusChatResult): ChatResult {
  const status = result.status;
  if (status !== 'ok') return { status };
  return {
    status: 'ok', schema: CHAT_SCHEMA, channel: result.channel,
    asOf: result.asOf!, participants: result.participants!, threads: result.threads!,
    messages: result.messages!, nextCursor: result.nextCursor!, hasMore: result.hasMore!,
    retention: 'live-retained-only', skipped: result.skipped!,
    ...(result.matched === undefined ? {} : { matched: result.matched, omitted: result.omitted! }),
  };
}

/** Convention-resolved CLI entry: argv in, the shared chat transcript page out. */
export async function cmdFleetChat(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => {
    if (args.includes('--json')) console.log(JSON.stringify({ schemaVersion: 1, command: 'chat', readOnly: true,
      error: { code: 'usage', message: usage.split('\n')[0], fix: 'Run: phm fleet chat --help' } }));
    console.error(`Invalid arguments. ${usage}`);
    return 2;
  };
  const [verb, ...rest] = args;
  if (verb !== 'list' && verb !== 'read') return invalid();
  // `read` takes its run:/outcome: thread as the one positional directly
  // after the verb — the same slot `phm agents chat read` fills — while
  // `list` takes none; a flag-looking or missing slot and any later
  // positional are usage errors, never silently dropped.
  let thread: string | undefined;
  let flagArgs = rest;
  if (verb === 'read') {
    const first = rest[0];
    if (first === undefined || first.startsWith('-')) return invalid();
    thread = first;
    flagArgs = rest.slice(1);
  }
  let json = false, root: string | undefined, frame: string | undefined;
  const raw: Record<string, string> = {};
  for (let i = 0; i < flagArgs.length; i++) {
    const arg = flagArgs[i]!;
    const equal = arg.indexOf('=');
    const flag = equal > 0 ? arg.slice(0, equal) : arg;
    if (flag === '--json' && equal < 0 && !json) { json = true; continue; }
    if (flag === '--root' && root === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : flagArgs[++i];
      if (value === undefined || value === '' || value.startsWith('--') || !isAbsolute(value) || value.includes('\0')) return invalid();
      root = value;
      continue;
    }
    if (flag === '--frame' && frame === undefined) {
      const value = equal > 0 ? arg.slice(equal + 1) : flagArgs[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      frame = value;
      continue;
    }
    const field = (FLAG_FIELDS as Record<string, string>)[flag];
    if (field !== undefined) {
      if (Object.hasOwn(raw, field)) return invalid();
      const value = equal > 0 ? arg.slice(equal + 1) : flagArgs[++i];
      if (value === undefined || value === '' || value.startsWith('--')) return invalid();
      raw[field] = value;
      continue;
    }
    return invalid();
  }
  // --frame takes one of the session CLIs — a missing, flag-looking, empty,
  // unknown or repeated value is a usage error, never a guessed cli.
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  // parseAgentBusChatArgs is the one validator the MCP tools share:
  // channel is the required positional under the channel-name grammar,
  // thread the run:/outcome: grammar, cursor and limit arrive as numbers
  // only when plainly digits so a malformed value reaches the shared
  // check as a string and is refused identically — unknown keys,
  // out-of-range bounds, malformed filters and every grammar rule it owns
  // all included.
  const argsRecord: Record<string, unknown> = thread === undefined ? {} : { thread };
  for (const [field, value] of Object.entries(raw)) {
    argsRecord[field] = (field === 'after' || field === 'limit') && /^\d+$/.test(value) ? Number(value) : value;
  }
  const parsed = parseAgentBusChatArgs(argsRecord);
  if (parsed === null) return invalid();
  const result = await readAgentBusChat(parsed, root === undefined ? {} : { options: { root } });
  // The shared formatter renders every verdict — an ok page's head,
  // participant and thread index and scrubbed message rows, or the honest
  // state line a refused or incomplete read answers — so the fleet text
  // and the framed block can never disagree with `phm agents chat`.
  const text = formatAgentChatText(chatResultView(result));
  const framed = frame === undefined ? undefined : frameAgentChat(frame as BusCli, text.split('\n'));
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(text);
  return result.status === 'ok' ? 0 : result.status === 'invalid' ? 2 : 1;
}
