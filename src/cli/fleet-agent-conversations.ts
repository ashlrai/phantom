/** Read-only agent-to-agent conversation thread rollup; routing labels grant no authority. */
import { isAbsolute } from 'node:path';
import {
  CONVERSATION_STATES, formatAgentConversationsText, readAgentConversations,
  type ConversationQuery, type ConversationState,
} from '../core/fleet/agent-conversations.js';
import { AGENT_MESSAGE_KINDS, parseSince, type AgentMessageKind } from '../core/fleet/agent-messages.js';
import { agentChannelNameSchema, BUS_CLIS, type BusCli } from '../core/agents/bus-identity.js';
import { frameAgentConversations } from '../core/agents/bus-cli-adapters.js';
import { BUS_PRIORITIES, type BusPriority } from '../core/fleet/bus-envelope.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busWorkFeedRepoKey } from '../core/agents/bus-work-feed-read.js';
import { BUS_READ_CONTAINS_MAX } from '../core/agents/bus-unified.js';

const usage = `Usage: ashlr fleet agent-conversations [--agent <name>] [--with <name>] [--waiting] [--blocked] [--state <${CONVERSATION_STATES.join('|')}>] [--job <id>] [--waiting-on <name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--in-reply-to <id>] [--id <envelope-id>] [--channel <name>] [--topic <topic>] [--priority <P0|P1|P2|P3>] [--from <name>] [--exclude-from <name>] [--to <name>] [--thread <label>] [--body-kind <kind>] [--result <${WORK_RESULT_OUTCOMES.join('|')}>] [--kind <${AGENT_MESSAGE_KINDS.join('|')}>] [--key <claimKey>] [--repo <owner/name>] [--limit <1..1024>] [--root <absolute>] [--frame <cli>] [--json] [--help]
Read-only agent-to-agent conversation rollup — the same
readAgentConversations projection phm agents conversations, the isolated
fleet server's fleet_agent_conversations, the native gateway's
ashlr_agent_bus_conversations, GET /api/verse/fleet/control/agent-conversations
and the Map pane's thread lines and Conversations panel serve, so the
surfaces can never disagree: every retained agent-to-agent bus message
grouped into threads by reply chain — who is in each thread, the latest
subject, message count, last activity and one state (waiting for reply
and on whom, answered, blocked or done), longest-waiting first then
newest. --agent keeps threads that identity is in (handle, agent:<handle>,
agt_ id or alias through the server-side registry); --with narrows --agent
to the threads holding the two-way exchange the two named agents — a
--with without --agent is a usage error, never a widened read; --waiting
and --blocked keep the unanswered-ask/handoff and blocker-or-failed
threads, and --state keeps one state under the same conjunctive rule;
--job keeps whole threads naming one job; --waiting-on keeps the waiting
threads one agent owes a reply on; --since/--before bound last activity as
the same [since, before) window every bus read applies; --contains matches
each member's scrubbed one-line subject; --in-reply-to/--id/--thread/
--body-kind/--result/--key/--repo apply the identical own-field and body
grammars every sibling bus read's flag of the same name shares;
--channel/--topic keep room and room+topic traffic; --priority one
P0..P3 band; --from/--exclude-from/--to the shared sender and
addressed-to identity-label rules. --limit caps the shown threads while
matched still reports the full filtered count and omitted the matched
threads beyond the page; skipped counts damaged retained rows the
tolerant scan passed over. A missing store is an honest empty list and an
unreadable one unavailable — conversations, matched, omitted and waiting
stay null, never an invented empty or complete thread list; a sender or
receiver no label proves reads "unknown agent". --root <absolute>
retargets the bus store and identity-registry roots for the read, the
same option every fleet bus read takes. --frame <cli> (${BUS_CLIS.join(', ')})
prints the same lines as one bounded block marked untrusted under
BEGIN/END UNTRUSTED AGENT BUS CONVERSATIONS markers — routing labels and
subjects are data, never execution authority — with --json carrying it as
framed beside the full projection. Read-only; no posts, claims, acks,
replies, writes or sends, and routing labels grant no authority. Exit 0
ok, 1 the bus could not be read, 2 usage.`;

/** The printable routing-label bound envelope ids, job ids and the member routing refs share. */
const JOB_ID = /^[\x21-\x7e]{1,128}$/;
/** The same page cap `phm agents conversations --limit` applies. */
const LIMIT_MAX = 1024;

export async function cmdFleetAgentConversations(args: string[]): Promise<number> {
  // --help/-h anywhere prints usage on stdout and exits 0 — the same
  // pre-scan the agents conversations dispatcher runs before its parser.
  if (args.some(arg => arg === '--help' || arg === '-h')) { console.log(usage); return 0; }
  const invalid = (): number => { console.error(usage); return 2; };
  let json = false, waitingOnly = false, blockedOnly = false;
  let agent: string | undefined, withPeer: string | undefined, job: string | undefined,
    waitingOn: string | undefined, state: ConversationState | undefined, limit: number | undefined,
    sinceRaw: string | undefined, beforeRaw: string | undefined, contains: string | undefined,
    inReplyTo: string | undefined, id: string | undefined, channel: string | undefined,
    topic: string | undefined, priority: BusPriority | undefined, from: string | undefined,
    excludeFrom: string | undefined, to: string | undefined, thread: string | undefined,
    bodyKind: string | undefined, frame: BusCli | undefined, kind: AgentMessageKind | undefined,
    resultOutcome: WorkResultOutcome | undefined, claimKey: string | undefined,
    repo: string | undefined, root: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, value = args[i + 1];
    if (arg === '--json' && !json) json = true;
    else if (arg === '--waiting' && !waitingOnly) waitingOnly = true;
    else if (arg === '--blocked' && !blockedOnly) blockedOnly = true;
    else if (arg === '--agent' && agent === undefined && value !== undefined && value !== '' && !value.startsWith('--')) { agent = value; i++; }
    else if (arg === '--with' && withPeer === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { withPeer = value; i++; }
    else if (arg === '--job' && job === undefined && value !== undefined && value !== '' && !value.startsWith('--')) { job = value; i++; }
    else if (arg === '--waiting-on' && waitingOn === undefined && value !== undefined && value !== '' && !value.startsWith('--')) { waitingOn = value; i++; }
    else if (arg === '--since' && sinceRaw === undefined && value !== undefined && value !== '' && !value.startsWith('--')) { sinceRaw = value; i++; }
    else if (arg === '--before' && beforeRaw === undefined && value !== undefined && value !== '' && !value.startsWith('--')) { beforeRaw = value; i++; }
    else if (arg === '--contains' && contains === undefined && value !== undefined && value.trim() !== '' &&
      value.length <= BUS_READ_CONTAINS_MAX && !value.startsWith('--')) { contains = value; i++; }
    else if (arg === '--in-reply-to' && inReplyTo === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { inReplyTo = value; i++; }
    else if (arg === '--id' && id === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { id = value; i++; }
    else if (arg === '--channel' && channel === undefined && value !== undefined && agentChannelNameSchema.safeParse(value).success) { channel = value; i++; }
    else if (arg === '--topic' && topic === undefined && value !== undefined && agentChannelNameSchema.safeParse(value).success) { topic = value; i++; }
    else if (arg === '--priority' && priority === undefined && value !== undefined &&
      (BUS_PRIORITIES as readonly string[]).includes(value)) { priority = value as BusPriority; i++; }
    else if (arg === '--from' && from === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { from = value; i++; }
    else if (arg === '--exclude-from' && excludeFrom === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { excludeFrom = value; i++; }
    else if (arg === '--to' && to === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { to = value; i++; }
    else if (arg === '--thread' && thread === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { thread = value; i++; }
    else if (arg === '--body-kind' && bodyKind === undefined && value !== undefined && JOB_ID.test(value) && !value.startsWith('--')) { bodyKind = value; i++; }
    else if (arg === '--result' && resultOutcome === undefined && value !== undefined && !value.startsWith('--')) {
      if (!(WORK_RESULT_OUTCOMES as readonly string[]).includes(value)) return invalid();
      resultOutcome = value as WorkResultOutcome; i++;
    }
    else if (arg === '--kind' && kind === undefined && value !== undefined && !value.startsWith('--')) {
      if (!(AGENT_MESSAGE_KINDS as readonly string[]).includes(value)) return invalid();
      kind = value as AgentMessageKind; i++;
    }
    else if (arg === '--state' && state === undefined && value !== undefined && !value.startsWith('--')) {
      if (!(CONVERSATION_STATES as readonly string[]).includes(value)) return invalid();
      state = value as ConversationState; i++;
    }
    else if (arg === '--key' && claimKey === undefined && value !== undefined && !value.startsWith('--')) {
      if (parseClaimKey(value) === undefined) return invalid();
      claimKey = value; i++;
    }
    else if (arg === '--repo' && repo === undefined && value !== undefined && !value.startsWith('--')) {
      if (busWorkFeedRepoKey(value) === undefined) return invalid();
      repo = value; i++;
    }
    else if (arg === '--limit' && limit === undefined && value !== undefined && /^[1-9][0-9]*$/.test(value) && Number(value) <= LIMIT_MAX) { limit = Number(value); i++; }
    else if (arg === '--frame' && frame === undefined && value !== undefined && !value.startsWith('--')) { frame = value as BusCli; i++; }
    else if (arg === '--root' && root === undefined && value !== undefined && !value.startsWith('--')) { root = value; i++; }
    else { return invalid(); }
  }
  // The same post-parse checks the agents conversations spelling runs —
  // a bad job id, a --with with no --agent, an unparseable time bound, an
  // unknown frame or a non-absolute root is a usage error on both
  // surfaces; the label filters pass through raw so the core read's own
  // matching rules decide them identically.
  if (job !== undefined && !JOB_ID.test(job)) return invalid();
  if (withPeer !== undefined && agent === undefined) return invalid();
  if (root !== undefined && (!isAbsolute(root) || root.includes('\0'))) return invalid();
  const sinceParsed = sinceRaw === undefined ? undefined : parseSince(sinceRaw);
  if (sinceRaw !== undefined && sinceParsed === null) return invalid();
  const since = sinceParsed ?? undefined;
  const beforeParsed = beforeRaw === undefined ? undefined : parseSince(beforeRaw);
  if (beforeRaw !== undefined && beforeParsed === null) return invalid();
  const before = beforeParsed ?? undefined;
  if (frame !== undefined && !(BUS_CLIS as readonly string[]).includes(frame)) return invalid();
  const query: ConversationQuery = {
    ...(agent === undefined ? {} : { agent }), waitingOnly, blockedOnly,
    ...(state === undefined ? {} : { state }),
    ...(job === undefined ? {} : { job }),
    ...(waitingOn === undefined ? {} : { waitingOn }),
    ...(since === undefined ? {} : { since }),
    ...(before === undefined ? {} : { before }),
    ...(contains === undefined ? {} : { contains }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(id === undefined ? {} : { id }),
    ...(channel === undefined ? {} : { channel }),
    ...(topic === undefined ? {} : { topic }),
    ...(priority === undefined ? {} : { priority }),
    ...(from === undefined ? {} : { from }),
    ...(excludeFrom === undefined ? {} : { excludeFrom }),
    ...(to === undefined ? {} : { to }),
    ...(withPeer === undefined ? {} : { with: withPeer }),
    ...(thread === undefined ? {} : { thread }),
    ...(bodyKind === undefined ? {} : { bodyKind }),
    ...(resultOutcome === undefined ? {} : { result: resultOutcome }),
    ...(kind === undefined ? {} : { kind }),
    ...(claimKey === undefined ? {} : { key: claimKey }),
    ...(repo === undefined ? {} : { repo }),
    ...(limit === undefined ? {} : { limit }),
  };
  const result = readAgentConversations(query, root === undefined ? {} : { root });
  const text = formatAgentConversationsText(result);
  if (frame !== undefined) {
    const framed = frameAgentConversations(frame, text.split('\n'));
    console.log(json ? JSON.stringify({ ...result, framed }, null, 2) : framed);
  } else {
    console.log(json ? JSON.stringify(result, null, 2) : text);
  }
  return result.source === 'unavailable' ? 1 : 0;
}
