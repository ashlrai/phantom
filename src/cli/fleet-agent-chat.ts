/** Read-only per-channel agent-chat transcript — the same `readAgentChat` projection `phm agents chat list|read` and both chat MCP tools serve. */
import { isAbsolute } from 'node:path';
import { formatAgentChatText, readAgentChat, type ChatQuery } from '../core/agents/chat.js';
import { frameAgentChat, getBusCliAdapter } from '../core/agents/bus-cli-adapters.js';
import { BUS_CLIS } from '../core/agents/bus-identity.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseSince } from '../core/fleet/agent-messages.js';
import { sanitizePublicJson } from '../core/util/public-json.js';

const usage = `Usage: ashlr fleet agent-chat list|read <run:id|outcome:id> --channel <channel> [--topic <topic>] [--after <cursor>] [--limit <1-100>] [--from <agent>] [--exclude-from <agent>] [--with <agent>] [--contains <text>] [--since <15m|2h|1d|ISO|ms>] [--before <15m|2h|1d|ISO|ms>] [--id <id>] [--in-reply-to <id>] [--priority <P0|P1|P2|P3>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-bus channel chat transcript — the same readAgentChat
projection phm agents chat list|read <thread> --channel <channel>,
GET /api/agents/chat and both chat MCP tools (fleet_agent_chat,
ashlr_agent_bus_chat) serve, so the surfaces can never disagree. list
takes no thread operand and answers the channel's participant roster plus
every admitted run:<id>/outcome:<id> thread's message count and last
cursor; read <run:id|outcome:id> pages that one thread's admitted
messages. Only verified agent-bus posts and receipt-verified owner
interjections appear — routing labels and human flags grant no authority,
texts are scrubbed single-line agent- or owner-authored data — and the
identical filter grammar scopes both the thread index and the message
page: --topic narrows to one group:<channel>:<topic> room, --from and
--exclude-from match sender labels through the identity rule, --with
keeps the named peer's side of an exchange, --contains the shared
scrubbed one-line summary, --since/--before the [since,before)
receivedAt window, --id/--in-reply-to the exact citations and --priority
one P0..P3 band; --after/--limit page by cursor. --channel must be a
registry channel name: an unregistered name answers unknown-channel, a
malformed channel, thread, topic or filter answers invalid, an unreadable
registry or store unavailable and a pending owner receipt retryable —
never an invented empty transcript. --root <absolute> retargets the bus
store root like every fleet bus read; --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded block marked untrusted under
BEGIN/END UNTRUSTED AGENT BUS CHAT markers, with --json carrying it as
framed beside the page. Read-only; no posts, no claims, no writes.`;

/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--root', '--channel', '--topic', '--from', '--exclude-from', '--with',
  '--contains', '--since', '--before', '--id', '--in-reply-to', '--priority',
  '--after', '--limit', '--frame',
]);

export async function cmdFleetAgentChat(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan the agents bus dispatcher and every fleet read run.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const [verb, ...rest] = args;
  if (verb !== 'list' && verb !== 'read') return invalid();
  let json = false;
  const raw = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]!;
    if (token === '--json') {
      if (json) return invalid();
      json = true;
      continue;
    }
    if (!token.startsWith('-')) { positionals.push(token); continue; }
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) return invalid();
      value = next;
    }
    // Flag-shape refusals keep the same split the phm agents chat grammar
    // keeps: a bad --priority band, an unparseable --since/--before or a
    // non-cursor --after/--limit is a usage error here; the read's own
    // grammar (channel, thread, topic, filter lengths, after vs the
    // high-water mark) stays core-side so the verdicts never diverge.
    if (flag === '--priority' && !(BUS_PRIORITIES as readonly string[]).includes(value)) return invalid();
    if ((flag === '--since' || flag === '--before') && parseSince(value) === null) return invalid();
    if ((flag === '--after' || flag === '--limit') && !/^\d+$/.test(value)) return invalid();
    raw.set(flag, value);
  }
  if ((verb === 'list' && positionals.length !== 0) ||
      (verb === 'read' && positionals.length !== 1)) return invalid();
  const channel = raw.get('--channel');
  if (!channel) return invalid();
  const root = raw.get('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = raw.get('--frame');
  const adapter = frameRaw === undefined ? undefined : getBusCliAdapter(frameRaw);
  if (frameRaw !== undefined && adapter === undefined) return invalid();
  const query: ChatQuery = { channel };
  if (verb === 'read') query.thread = positionals[0]!;
  const topic = raw.get('--topic'); if (topic !== undefined) query.topic = topic;
  const from = raw.get('--from'); if (from !== undefined) query.from = from;
  const excludeFrom = raw.get('--exclude-from'); if (excludeFrom !== undefined) query.excludeFrom = excludeFrom;
  const withPeer = raw.get('--with'); if (withPeer !== undefined) query.with = withPeer;
  const contains = raw.get('--contains'); if (contains !== undefined) query.contains = contains;
  const id = raw.get('--id'); if (id !== undefined) query.id = id;
  const inReplyTo = raw.get('--in-reply-to'); if (inReplyTo !== undefined) query.inReplyTo = inReplyTo;
  const priority = raw.get('--priority'); if (priority !== undefined) query.priority = priority as BusPriority;
  const since = raw.get('--since'); if (since !== undefined) query.since = parseSince(since)!;
  const before = raw.get('--before'); if (before !== undefined) query.before = parseSince(before)!;
  const after = raw.get('--after'); if (after !== undefined) query.after = Number(after);
  const limit = raw.get('--limit'); if (limit !== undefined) query.limit = Number(limit);
  const options = root === undefined ? {} : { root };
  const result = readAgentChat(query, options);
  const text = formatAgentChatText(result);
  if (adapter !== undefined) {
    const framed = frameAgentChat(adapter.cli, text.split('\n'));
    console.log(json
      ? JSON.stringify(sanitizePublicJson({ ...result, framed }), null, 2)
      : framed);
  } else if (json) {
    console.log(JSON.stringify(sanitizePublicJson(result)));
  } else {
    console.log(text);
  }
  return result.status === 'ok' ? 0 : result.status === 'invalid' ? 2 : 1;
}
