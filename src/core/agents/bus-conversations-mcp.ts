/**
 * Agent-bus conversations MCP adapter: the shared agent-to-agent
 * conversation projection — `readAgentConversations`, the same
 * `agents.conversations.v1` read `phm agents conversations`,
 * `ashlr agents conversations --frame <cli>`,
 * GET /api/verse/fleet/control/agent-conversations and the Map pane's
 * thread lines and Conversations panel serve. Served twice off this one
 * implementation: `fleet_agent_conversations` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-agent-conversations.ts`
 * shim) and `ashlr_agent_bus_conversations` on the native `phm mcp`
 * gateway (`handleAgentBusConversationsTool`), so the two surfaces can
 * never disagree on an argument rule, a filter's meaning or a page's
 * honest counts.
 *
 * Every other native bus read answers a slice —
 * `ashlr_agent_bus_inbox`/`fleet_agent_inbox` one agent's addressed mail,
 * `ashlr_agent_bus_work`/`fleet_agent_work` one agent's pending digest,
 * `ashlr_agent_bus_show`/`fleet_bus_show` one envelope,
 * `fleet_agent_messages` the flat newest-first timeline — but none
 * answers the grouped question an MCP-connected agent actually asks:
 * "which threads are agents waiting on each other in, who owes whom a
 * reply, which thread is blocked or done, and what moved lately" —
 * without shelling out to `phm` and regrouping raw messages itself. On
 * the native gateway that gap was total: `ashlr_agent_bus_inbox` pages
 * addressed mail for one agent at a time and the work digest reports
 * pending items, never the fleet-wide thread rollup with its
 * waiting/answered/blocked/done states.
 *
 * Every argument is optional and takes the same value rules the
 * `phm agents conversations` flags and the API params share, all
 * validated before any store read: `agent`, `job`, `waitingOn`, `with`,
 * `inReplyTo`, `id`, `from`, `excludeFrom`, `to`, `thread` and `bodyKind`
 * printable routing labels (`agent` keeps threads that identity is in,
 * resolved through the server-owned registry; `waitingOn` keeps the
 * waiting threads one agent owes a reply on — its own labels or a
 * `group:<channel>:<topic>` address of a channel it belongs to, never a
 * thread whose waiting message the agent itself sent; `with` narrows
 * `agent` to the threads holding the two-way exchange between the two
 * named agents — the same pairwise rule `phm messages --agent <a>
 * --with <b>` applies, decided on each member message's from/to
 * endpoints in either direction — and means nothing without `agent`,
 * which is refused the same way the CLI and the API refuse it),
 * `waiting`/`blocked` JSON booleans for the `--waiting`/`--blocked`
 * shortcuts (`false` is the same as absent), `state` one of
 * waiting/answered/blocked/done — the general form of the two booleans,
 * which stay conjunctive with it so a contradictory pair is an honest
 * empty list — `result` one of reserved/admitted/complete/failed, the
 * member-level filter `--result` shares — `kind` one of
 * ask/reply/handoff/status/blocker, the member-level filter `--kind`
 * shares — `since` the shared 15m/2h/1d/epoch-ms/ISO grammar resolved to
 * a safe non-negative epoch-ms integer (threads whose last activity
 * reaches the cutoff, whole threads never partial message lists),
 * `before` the same grammar as the exclusive upper bound composing with
 * `since` into one `[since, before)` window on last activity,
 * `contains` the bounded needle `busReadContains` normalizes over each
 * member message's scrubbed one-line subject — never the raw body —
 * `repo` an `owner/name` repo slug the same `busWorkFeedRepoKey`
 * normalization every bus read's repo filter applies — and
 * `limit` an integer in 1–1024. Unknown keys, wrong types, caller roots
 * and malformed values are all refused before the store is touched.
 *
 * The result is the projection untouched plus the MCP envelope metadata:
 * `source` keeps missing/unavailable honest — an unreadable store or
 * registry leaves `conversations`, `matched`, `omitted` and `waiting`
 * null, never an invented empty thread list — `matched` reports every
 * thread the filters kept before `limit` cut the page, `omitted` the
 * matched threads beyond the shown page, `waiting` counts the
 * unfiltered waiting threads, `skipped` counts damaged bus rows, and
 * each thread reports its participants, scrubbed subject, message count,
 * last activity, state, waiting detail, job links, cross-links and
 * member messages. Read-only: routing labels are data, never
 * authenticated identity; no caller root, path or cwd is accepted — the
 * store and registry roots stay server-owned — and the tool never
 * posts, claims, acks, replies or writes.
 */
import { busReadContains } from './bus-unified.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey, type WorkResultOutcome } from './bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import {
  CONVERSATION_STATES, readAgentConversations,
  type AgentConversations, type ConversationQuery, type ConversationState,
} from '../fleet/agent-conversations.js';
import { AGENT_MESSAGE_KINDS, parseSince, type AgentMessageKind } from '../fleet/agent-messages.js';

/** The printable-label rule `agent`, `job`, `waitingOn`, `inReplyTo`, `id`, `from`, `excludeFrom`, `to`, `with`, `thread` and `bodyKind` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const CONVERSATION_KEYS = new Set([
  'agent', 'waiting', 'blocked', 'state', 'job', 'waitingOn', 'since', 'before', 'contains',
  'inReplyTo', 'id', 'channel', 'topic', 'priority', 'from', 'excludeFrom', 'to', 'with', 'thread', 'bodyKind',
  'result', 'kind', 'key', 'repo', 'limit',
]);
const LABEL_KEYS = ['agent', 'job', 'waitingOn', 'inReplyTo', 'id', 'from', 'excludeFrom', 'to', 'with', 'thread', 'bodyKind'] as const;
/** The same page cap `phm agents conversations --limit` and the API param share. */
const CONVERSATIONS_LIMIT_MAX = 1024;

export interface AgentBusConversationsArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — resolved through the server-side registry; keeps the threads that identity is in. */
  agent?: string;
  /** Keep only threads waiting for a reply — the `--waiting`/`?waiting=1` rule. */
  waiting?: boolean;
  /** Keep only threads a blocker or failed report left unanswered — the `--blocked`/`?blocked=1` rule. */
  blocked?: boolean;
  /** Keep only threads in one state — the general form of `waiting`/`blocked`, conjunctive with them. */
  state?: ConversationState;
  /** Keep only threads that name this job id — its `job:<id>` bucket or a member message citing it. */
  job?: string;
  /** Keep only the waiting threads this agent owes a reply on — its own labels or a channel address it belongs to, never a thread it is itself waiting on. */
  waitingOn?: string;
  /** Keep only threads whose last activity is at or after this epoch-ms cutoff — the shared `since` grammar resolved once. */
  since?: number;
  /** Keep only threads whose last activity is strictly before this epoch-ms cutoff — the exclusive upper bound composing with `since` into one `[since, before)` window. */
  before?: number;
  /** Keep only threads where at least one member message's scrubbed one-line subject carries this needle — the shared `--contains` rule. */
  contains?: string;
  /** Keep only threads where at least one member message's body cites this envelope id through its own `inReplyTo` field — the shared `--in-reply-to` rule. */
  inReplyTo?: string;
  /** Keep only the thread one member message's own wire id strictly equals — at most one thread — the shared `--id` rule. */
  id?: string;
  /** Keep only threads where at least one member message is addressed to `group:<channel>:*` — the shared `--channel` rule. */
  channel?: string;
  /** Keep only threads where at least one member message is addressed to a well-formed `group:<room>:<topic>` label carrying this exact topic component — the shared `--topic` rule, composing with `channel` into one room AND one topic. */
  topic?: string;
  /** Keep only threads where at least one member message carries this exact P0..P3 band — the shared `--priority` rule. */
  priority?: BusPriority;
  /** Keep only threads where at least one member message was sent under this agent's labels — the shared `--from` rule. */
  from?: string;
  /** Drop threads where any member message was sent under this agent's labels — the shared `--exclude-from` rule. */
  excludeFrom?: string;
  /** Keep only threads where a member message's `to` label the addressed-to ref matches — the shared `--to` rule. */
  to?: string;
  /** Keep only threads holding the two-way exchange `agent` and this agent name — the shared `--with` rule; needs `agent`, refused without it. */
  with?: string;
  /** Keep only threads where at least one member message declared this exact conversation bucket — a thread label, threadId, job:<id> or origin key — the shared `--thread` rule. */
  thread?: string;
  /** Keep only threads where at least one member message's body carries this exact kind discriminator — the shared `--body-kind` rule. */
  bodyKind?: string;
  /** Keep only threads where at least one member message is a `work.result` receipt reporting this outcome — the shared `--result` rule. */
  result?: WorkResultOutcome;
  /** Keep only threads where at least one member message's classified kind is this — the shared `--kind` rule. */
  kind?: AgentMessageKind;
  /** Keep only threads where at least one member message's body declares a claim key overlapping this v2 claim key — the shared `--key` rule. */
  key?: string;
  /** Keep only threads where at least one member message's body provably scopes to this `owner/name` repo — the shared `--repo` rule. */
  repo?: string;
  /** Cap the returned threads, longest-waiting order kept; `matched` still reports the full filtered count. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every key
 * is optional — the thread list has no required agent — and each takes
 * the same value rules `phm agents conversations` flags and the API
 * params share: the label keys printable routing labels, `waiting`/
 * `blocked` JSON booleans (`false` is the same as absent), `state` one
 * exact CONVERSATION_STATES member, `with` a printable routing label that
 * needs `agent` — the same needs-`--agent` rule the CLI flag and the
 * `phm messages --with` read share — `since`/`before` the shared
 * `15m`/`2h`/`1d`/epoch-ms/ISO grammar resolved to a safe non-negative
 * epoch-ms integer — `before` the exclusive upper bound composing with
 * `since` into one `[since, before)` window on last activity —
 * `contains` the bounded free-text needle
 * `busReadContains` normalizes and `limit` an integer in 1–1024.
 * Unknown keys, wrong types, caller roots and malformed values are all
 * refused before the store is touched.
 */
export function parseAgentBusConversationsArgs(args: Record<string, unknown>): AgentBusConversationsArgs | null {
  if (Object.keys(args).some(key => !CONVERSATION_KEYS.has(key))) return null;
  const parsed: AgentBusConversationsArgs = {};
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    parsed[key] = value;
  }
  if (parsed.with !== undefined && parsed.agent === undefined) return null;
  for (const key of ['waiting', 'blocked'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return null;
    if (value) parsed[key] = true;
  }
  const state = args.state;
  if (state !== undefined) {
    if (typeof state !== 'string' || !(CONVERSATION_STATES as readonly string[]).includes(state)) return null;
    parsed.state = state as ConversationState;
  }
  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !(AGENT_MESSAGE_KINDS as readonly string[]).includes(kind)) return null;
    parsed.kind = kind as AgentMessageKind;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result as WorkResultOutcome;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    parsed.channel = channel;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    parsed.topic = topic;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority as BusPriority;
  }
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.before = resolved;
  }
  const key = args.key;
  if (key !== undefined) {
    // The v2 claim-key grammar `parseClaimKey` owns — deliberately wider
    // than the printable-label bound every other filter shares, since a
    // `path:` glob may run to 256 chars and carry spaces; a malformed value
    // is refused before the store is touched, never a silently emptied page.
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    // The owner/name slug grammar `busWorkFeedRepoKey` owns — the same
    // normalization every bus read's `--repo` applies; a malformed value
    // is refused before the store is touched, never a silently emptied page.
    if (typeof repo !== 'string' || busWorkFeedRepoKey(repo) === undefined) return null;
    parsed.repo = repo;
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > CONVERSATIONS_LIMIT_MAX) return null;
    parsed.limit = limit;
  }
  return parsed;
}

export interface AgentBusConversationsDeps {
  read?: typeof readAgentConversations;
}

export interface AgentBusConversationsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
}

/** The shared conversations result with the MCP envelope metadata on it. */
export type AgentBusConversationsResult = AgentBusConversationsMeta & AgentConversations;

/**
 * One conversation page through the shared `readAgentConversations`
 * projection — the identical read `phm agents conversations`,
 * `ashlr agents conversations --frame <cli>`, the API endpoint and the
 * Map pane's thread lines run, so reply-chain grouping,
 * identity-label matching, waiting-on scope, per-filter semantics,
 * `matched`/`omitted`/`waiting`/`skipped` honesty and
 * unavailable-source nulls can never diverge between the CLI, the API,
 * the fleet tool and this one. `waiting`/`blocked` map to the query's
 * `waitingOnly`/`blockedOnly` exactly as `--waiting`/`?waiting=1` do.
 * The projection's `source`, `conversations`, `matched`, `omitted`,
 * `waiting` and `skipped` pass through untouched — a missing or
 * unreadable store or registry stays `missing`/`unavailable` with null
 * counts, never an invented empty thread list — under the standard MCP
 * envelope metadata.
 */
export async function readAgentBusConversations(
  args: AgentBusConversationsArgs,
  deps: AgentBusConversationsDeps = {},
): Promise<AgentBusConversationsResult> {
  const read = deps.read ?? readAgentConversations;
  const query: ConversationQuery = {
    ...(args.agent === undefined ? {} : { agent: args.agent }),
    ...(args.waiting === true ? { waitingOnly: true } : {}),
    ...(args.blocked === true ? { blockedOnly: true } : {}),
    ...(args.state === undefined ? {} : { state: args.state }),
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.waitingOn === undefined ? {} : { waitingOn: args.waitingOn }),
    ...(args.since === undefined ? {} : { since: args.since }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.inReplyTo === undefined ? {} : { inReplyTo: args.inReplyTo }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.topic === undefined ? {} : { topic: args.topic }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.with === undefined ? {} : { with: args.with }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.bodyKind === undefined ? {} : { bodyKind: args.bodyKind }),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.kind === undefined ? {} : { kind: args.kind }),
    ...(args.key === undefined ? {} : { key: args.key }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.limit === undefined ? {} : { limit: args.limit }),
  };
  const result: AgentConversations = read(query);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_conversations` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * thread rollup verbatim — `source: 'unavailable'` stays the
 * projection's own verdict with its null counts rather than an invented
 * empty list.
 */
export async function handleAgentBusConversationsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusConversationsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusConversations(parsed);
}
