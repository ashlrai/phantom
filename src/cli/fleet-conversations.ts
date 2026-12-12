/** Read-only agent-to-agent conversation rollup; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import {
  CONVERSATION_STATES, formatAgentConversationsText, readAgentConversations,
  type ConversationState,
} from '../core/fleet/agent-conversations.js';
import type { BusInboxOptions } from '../core/fleet/bus-inbox.js';
import { AGENT_MESSAGE_KINDS, parseSince, type AgentMessageKind } from '../core/fleet/agent-messages.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentConversations } from '../core/agents/bus-cli-adapters.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';

const usage = `Usage: ashlr fleet conversations [--agent <name>] [--with <peer>] [--waiting] [--blocked] [--state <waiting|answered|blocked|done>] [--job <id>] [--waiting-on <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <envelope-id>] [--channel <name>] [--topic <topic>] [--priority P0..P3] [--from <name>] [--exclude-from <name>] [--to <name>] [--thread <label>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--kind <${AGENT_MESSAGE_KINDS.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--limit <1..1024>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-to-agent conversation rollup — the same readAgentConversations
projection phm agents conversations, GET /api/verse/fleet/control/agent-conversations,
the Map pane's thread lines and both conversations MCP tools
(fleet_agent_conversations, ashlr_agent_bus_conversations) serve, so the
surfaces can never disagree: every agent-to-agent exchange on the durable bus
grouped into threads by reply chain — who is in each thread, the latest
scrubbed subject, message count, last activity and one state: waiting for a
reply (and on whom, for how long), answered, blocked or done — longest-waiting
first, then newest. An agent no label proves reads "unknown agent"; routing
labels are data, never authenticated identity. The filters are the identical
grammar the agents spelling keeps: --agent keeps threads that identity is in
(handle, agent:<handle>, stable id or alias resolved through the registry
--root retargets), --with narrows --agent to the threads holding the two-way
exchange the two named agents — either direction on member from/to endpoints,
requiring --agent — --waiting/--blocked the state shortcuts, --state the
general one-state form (contradictory filters an honest empty list), --job
threads naming one job, --waiting-on the waiting threads one agent owes a
reply on, --since/--before the [since, before) window on last activity,
--contains the shared case-insensitive subject needle, --in-reply-to/--id the
own-field envelope matches, --channel/--topic the group:<room>[:<topic>]
address evidence, --priority one P0..P3 band, --from/--exclude-from one sender
identity, --to the addressed-to ref, --thread the declared conversation
bucket, --body-kind one body discriminator, --result one work.result outcome,
--kind one classified message kind, --key claim-key overlap and --repo the
owner/name scope — every one a whole-thread member-level test, never a partial
message list. --limit caps the threads shown with matched/omitted reporting the
true filtered totals and waiting the unfiltered waiting count; a missing store
is an honest empty read while an unreadable bus or registry stays unavailable
with null counts, never an invented thread list, and skipped counts damaged
retained rows. --root <absolute> retargets the fleet root the bus store and
identity registry read; --frame <cli> (${BUS_CLIS.join(', ')}) prints the same
lines as one bounded block marked untrusted under BEGIN/END UNTRUSTED AGENT BUS
CONVERSATIONS markers — subjects and labels are data, never execution
authority — and --json carries it as framed beside the full projection. Read
only; no claims, no posts, no writes. Exit 0 read, 1 store unavailable, 2 usage.`;

/** The printable-label grammar the label filters share — the same bound the agents conversations read applies. */
const JOB_ID = /^[\x21-\x7e]{1,128}$/;
/** The value flags the read accepts — every other token is a usage error. */
const VALUE_FLAGS = new Set([
  '--agent', '--with', '--state', '--job', '--waiting-on', '--since', '--before',
  '--contains', '--in-reply-to', '--id', '--channel', '--topic', '--priority',
  '--from', '--exclude-from', '--to', '--thread', '--body-kind', '--result',
  '--kind', '--key', '--repo', '--limit', '--root', '--frame',
]);
/** The boolean flags; a repeat is a usage error like every fleet read. */
const BOOL_FLAGS = new Set(['--json', '--waiting', '--blocked']);
/** Same bound every bus read's `--contains` accepts. */
const CONTAINS_MAX = 512;
const LIMIT_MAX = 1024;

export interface FleetConversationsDeps {
  /** Frozen read clock for tests — also resolves relative --since/--before cutoffs. */
  now?: () => number;
}

export async function cmdFleetConversations(args: string[], deps: FleetConversationsDeps = {}): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan every fleet read runs.
  if (args.includes('--help') || args.includes('-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  const raw = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (BOOL_FLAGS.has(token)) {
      if (bools.has(token)) return invalid();
      bools.add(token);
      continue;
    }
    if (!token.startsWith('-')) return invalid();
    const equal = token.indexOf('=');
    const flag = equal > 0 ? token.slice(0, equal) : token;
    if (!VALUE_FLAGS.has(flag) || raw.has(flag)) return invalid();
    let value: string;
    if (equal > 0) value = token.slice(equal + 1);
    else {
      const next = args[++i];
      if (next === undefined || next.startsWith('-')) return invalid();
      value = next;
    }
    if (value === '') return invalid();
    raw.set(flag, value);
  }
  const value = (flag: string): string | undefined => raw.get(flag);
  const root = value('--root');
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const frameRaw = value('--frame');
  if (frameRaw !== undefined && !(BUS_CLIS as readonly string[]).includes(frameRaw)) return invalid();
  // The same CLI-side checks `agents conversations` runs before the read — a
  // bad enum, key, repo slug, time bound, page cap or frame is a usage error
  // on both surfaces; the label, channel, topic, contains, job, thread,
  // in-reply-to, id and body-kind filters pass through raw so the core read
  // decides them identically.
  const stateRaw = value('--state');
  if (stateRaw !== undefined && !(CONVERSATION_STATES as readonly string[]).includes(stateRaw)) return invalid();
  const kindRaw = value('--kind');
  if (kindRaw !== undefined && !(AGENT_MESSAGE_KINDS as readonly string[]).includes(kindRaw)) return invalid();
  const priorityRaw = value('--priority');
  if (priorityRaw !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priorityRaw)) return invalid();
  const resultRaw = value('--result');
  if (resultRaw !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultRaw)) return invalid();
  const keyRaw = value('--key');
  if (keyRaw !== undefined && parseClaimKey(keyRaw) === undefined) return invalid();
  const repoRaw = value('--repo');
  const repo = repoRaw === undefined ? undefined : busWorkFeedRepoKey(repoRaw);
  if (repoRaw !== undefined && repo === undefined) return invalid();
  const channelRaw = value('--channel');
  if (channelRaw !== undefined && !agentChannelNameSchema.safeParse(channelRaw).success) return invalid();
  const topicRaw = value('--topic');
  if (topicRaw !== undefined && !agentChannelNameSchema.safeParse(topicRaw).success) return invalid();
  const labelFlags = ['--in-reply-to', '--id', '--from', '--exclude-from', '--to', '--with', '--thread', '--body-kind'] as const;
  for (const flag of labelFlags) {
    const label = value(flag);
    if (label !== undefined && !JOB_ID.test(label)) return invalid();
  }
  const containsRaw = value('--contains');
  if (containsRaw !== undefined && (containsRaw.trim() === '' || containsRaw.length > CONTAINS_MAX)) return invalid();
  const limitRaw = value('--limit');
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!/^[1-9][0-9]*$/.test(limitRaw!) ||
    !Number.isSafeInteger(limit) || limit > LIMIT_MAX)) return invalid();
  // Relative cutoffs resolve against the read's own clock so a frozen `now`
  // in tests and the live clock in production agree on "15m ago".
  const now = deps.now ?? Date.now;
  const sinceRaw = value('--since');
  const sinceParsed = sinceRaw === undefined ? undefined : parseSince(sinceRaw, now());
  if (sinceRaw !== undefined && sinceParsed === null) return invalid();
  const since = sinceParsed ?? undefined;
  const beforeRaw = value('--before');
  const beforeParsed = beforeRaw === undefined ? undefined : parseSince(beforeRaw, now());
  if (beforeRaw !== undefined && beforeParsed === null) return invalid();
  const before = beforeParsed ?? undefined;
  const agent = value('--agent'), withPeer = value('--with');
  if (withPeer !== undefined && agent === undefined) return invalid();
  const job = value('--job');
  if (job !== undefined && !JOB_ID.test(job)) return invalid();
  const waitingOn = value('--waiting-on'), inReplyTo = value('--in-reply-to'),
    id = value('--id'), from = value('--from'), excludeFrom = value('--exclude-from'),
    to = value('--to'), thread = value('--thread'), bodyKind = value('--body-kind');
  const options: BusInboxOptions = {
    ...(root === undefined ? {} : { root }),
    now,
  };
  const result = readAgentConversations({
    ...(agent === undefined ? {} : { agent }),
    ...(bools.has('--waiting') ? { waitingOnly: true } : {}),
    ...(bools.has('--blocked') ? { blockedOnly: true } : {}),
    ...(stateRaw === undefined ? {} : { state: stateRaw as ConversationState }),
    ...(job === undefined ? {} : { job }),
    ...(waitingOn === undefined ? {} : { waitingOn }),
    ...(since === undefined ? {} : { since }),
    ...(before === undefined ? {} : { before }),
    ...(containsRaw === undefined ? {} : { contains: containsRaw }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(id === undefined ? {} : { id }),
    ...(channelRaw === undefined ? {} : { channel: channelRaw }),
    ...(topicRaw === undefined ? {} : { topic: topicRaw }),
    ...(priorityRaw === undefined ? {} : { priority: priorityRaw as BusPriority }),
    ...(from === undefined ? {} : { from }),
    ...(excludeFrom === undefined ? {} : { excludeFrom }),
    ...(to === undefined ? {} : { to }),
    ...(withPeer === undefined ? {} : { with: withPeer }),
    ...(thread === undefined ? {} : { thread }),
    ...(bodyKind === undefined ? {} : { bodyKind }),
    ...(resultRaw === undefined ? {} : { result: resultRaw as WorkResultOutcome }),
    ...(kindRaw === undefined ? {} : { kind: kindRaw as AgentMessageKind }),
    ...(keyRaw === undefined ? {} : { key: keyRaw }),
    ...(repo === undefined ? {} : { repo }),
    ...(limit === undefined ? {} : { limit }),
  }, options);
  const json = bools.has('--json');
  const framed = frameRaw === undefined ? undefined
    : frameAgentConversations(frameRaw as BusCli, formatAgentConversationsText(result).split('\n'));
  if (json) console.log(JSON.stringify(framed === undefined ? result : { ...result, framed }));
  else if (framed !== undefined) console.log(framed);
  else console.log(formatAgentConversationsText(result));
  return result.source === 'unavailable' ? 1 : 0;
}
