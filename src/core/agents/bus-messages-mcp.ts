/**
 * Agent-bus messages MCP adapter: the fleet-wide agent-to-agent message
 * timeline — `readAgentMessages`, the same `agent-messages.v1` read
 * `phm messages`, `phm agents messages`, `phm bus recent`,
 * GET /api/verse/agent-bus/messages and the desktop Messages/Org panes
 * serve. Served twice off this one implementation:
 * `fleet_agent_messages` on the isolated phantom-fleet server (through
 * the `src/mcp/fleet-agent-messages.ts` shim) and
 * `ashlr_agent_bus_messages` on the native `phm mcp` gateway
 * (`handleAgentBusMessagesTool`), so the two surfaces can never
 * disagree on an argument rule, a filter's meaning or a page's honest
 * counts.
 *
 * Every other native bus read answers a slice —
 * `ashlr_agent_bus_inbox`/`fleet_agent_inbox` one agent's addressed
 * mail, `ashlr_agent_bus_work`/`fleet_agent_work` one agent's pending
 * digest, `ashlr_agent_bus_show`/`fleet_bus_show` one envelope,
 * `ashlr_agent_bus_work_feed`/`fleet_work_feed` the announced jobs,
 * `ashlr_agent_bus_conversations`/`fleet_agent_conversations` the
 * grouped threads — and `phantom_agent_bus_read` pages the raw store
 * by cursor alone with no filters and no classification; none lists
 * every classified agent-to-agent message newest-first with its
 * conversation, job and pr links in one read. On the native gateway
 * that gap was total: an MCP-connected agent that wanted "what did
 * every agent say in the last hour, and what kind was it" had to shell
 * out to `phm messages` or reach for the isolated fleet server's
 * `fleet_agent_messages` and regroup raw envelopes itself.
 *
 * Every argument is optional and takes the same value rules the
 * `phm messages` flags and the API params share, all validated before
 * any store read: `since` the shared 15m/2h/1d/epoch-ms/ISO grammar
 * resolved to a safe non-negative epoch-ms integer and `before` the
 * same grammar as the exclusive upper bound composing with `since`
 * into one [since, before) window, `agent`/`with`/`job`/`thread`/
 * `from`/`excludeFrom`/`inReplyTo`/`id`/`bodyKind`/`to` printable routing
 * labels (`with` narrows `agent` to the two-way talk between that
 * agent and one other and requires `agent`), `kind` one of
 * ask/reply/handoff/status/blocker under the CLI's case-insensitive
 * match, `priority` one exact P0–P3 band, `channel` the strict
 * channel-name grammar, `topic` the same grammar for the topic
 * component of a well-formed `group:<room>:<topic>` address — the
 * shared `groupAddressTopicOf` match every other bus read's `topic`
 * filter applies — `contains` the bounded needle `busReadContains`
 * normalizes, `key` the v2 claim key `parseClaimKey` validates — wider
 * than the printable-label bound since a `path:` glob may carry spaces —
 * `repo` the `owner/name` slug `busWorkFeedRepoKey` validates and
 * normalizes to the lowercase key `busBodyRepoMatch` compares — and
 * `limit` an integer in 1–1024 (the projection's own
 * default of 50 applies when absent). Unknown keys, wrong types,
 * caller roots and malformed values are all refused before the store
 * is touched.
 *
 * The result is the projection untouched plus the MCP envelope
 * metadata: `source` keeps missing/unavailable honest — an unreadable
 * store is never an invented empty timeline — `matched` always
 * reports the true filtered total before the `limit` cap, `omitted`
 * the matched rows beyond the shown page, `skipped` counts damaged
 * bus rows, and `jobState` feed evidence on job-citing bodies degrades
 * to unavailable rather than a guessed job. Read-only: routing labels
 * are data, never authenticated identity; no caller root, path or cwd
 * is accepted — the store, registry, hold table and feed roots stay
 * server-owned — and the tool never posts, claims, acks, replies or
 * renews TTL.
 */
import {
  AGENT_MESSAGE_KINDS, AGENT_MESSAGES_MAX_LIMIT,
  parseSince, readAgentMessages,
  type AgentMessageKind, type AgentMessages, type AgentMessagesQuery,
} from '../fleet/agent-messages.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey } from './bus-v2-schema.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { busReadContains } from './bus-unified.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

/** The printable-label rule `agent`, `with`, `job`, `thread`, `from`, `excludeFrom`, `inReplyTo`, `id`, `bodyKind` and `to` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const MESSAGE_KEYS = new Set([
  'since', 'before', 'agent', 'with', 'kind', 'priority', 'job', 'thread',
  'contains', 'from', 'excludeFrom', 'inReplyTo', 'channel', 'topic', 'id', 'bodyKind', 'to', 'result', 'key', 'repo', 'limit',
]);
const LABEL_KEYS = ['job', 'thread', 'from', 'excludeFrom', 'inReplyTo', 'id', 'bodyKind', 'to'] as const;

/** The parsed arguments are the projection's own query — the MCP surface adds no filter the CLI/API do not share. */
export type AgentBusMessagesArgs = AgentMessagesQuery;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional — the timeline has no required agent — and each
 * takes the same value rules `parseAgentMessagesQuery` enforces for
 * the CLI flags and API params: `kind` lowercases into the
 * classified-kind enum, `priority` stays an exact P0–P3 member, the
 * label keys take their grammar, `channel` and `topic` take the strict
 * channel-name grammar, `since`/`before` resolve through `parseSince`
 * to a safe non-negative epoch-ms integer (`before` the exclusive
 * upper bound composing with `since` into one [since, before)
 * window), `contains` normalizes through `busReadContains`, `key`
 * validates through `parseClaimKey` — the v2 claim-key grammar wider
 * than the printable-label bound — and `limit`
 * stays inside the projection's bound. `with` without `agent` is
 * refused exactly as `--with` without `--agent` is. Unknown keys,
 * wrong types, caller roots and malformed values are all refused
 * before the store is touched.
 */
export function parseAgentBusMessagesArgs(args: Record<string, unknown>): AgentBusMessagesArgs | null {
  if (Object.keys(args).some(key => !MESSAGE_KEYS.has(key))) return null;
  const query: AgentMessagesQuery = {};

  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string') return null;
    const normalized = kind.toLowerCase();
    if (!(AGENT_MESSAGE_KINDS as readonly string[]).includes(normalized)) return null;
    query.kind = normalized as AgentMessageKind;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    query.priority = priority as BusPriority;
  }
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    query[key] = value;
  }
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    query.channel = channel;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    query.topic = topic;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) query.contains = contains;
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    query.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    query.before = resolved;
  }
  const agent = args.agent;
  if (agent !== undefined) {
    if (typeof agent !== 'string' || !BUS_LABEL.test(agent)) return null;
    query.agent = agent;
  }
  const withAgent = args.with;
  if (withAgent !== undefined) {
    if (query.agent === undefined || typeof withAgent !== 'string' || !BUS_LABEL.test(withAgent)) return null;
    query.with = withAgent;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    query.result = result as AgentMessagesQuery['result'];
  }
  const key = args.key;
  if (key !== undefined) {
    // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider
    // than the printable-label bound the label keys share, since a
    // `path:` glob may run to 256 chars and carry spaces; a malformed
    // value is refused, never a silently widened or emptied page — the
    // same verdict `parseAgentMessagesQuery` and every other bus read's
    // key filter apply.
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    query.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    // `repo` takes the same owner/name slug grammar the work feed's repo
    // filter validates through `busWorkFeedRepoKey`, normalized to the
    // lowercase key `busBodyRepoMatch` compares — a malformed value is
    // refused, never a silently widened or emptied page, the same verdict
    // `parseAgentMessagesQuery` and every other bus read's repo filter
    // apply.
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    query.repo = normalized;
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_MESSAGES_MAX_LIMIT) {
      return null;
    }
    query.limit = limit;
  }
  return query;
}

export interface AgentBusMessagesDeps {
  read?: typeof readAgentMessages;
}

export type AgentBusMessagesResult = AgentMessages & {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
};

/**
 * One timeline page through the shared `readAgentMessages` projection —
 * the identical read `phm messages`, `phm agents messages`, `phm bus
 * recent`, the API endpoint and the desktop panes run, so
 * classification, conversation grouping, identity-label matching,
 * row-level thread/channel filtering, `matched`/`omitted`/`skipped`
 * honesty and job feed-state annotation can never diverge between the
 * CLI, the API, the desktop panes, the fleet tool and this one. The
 * projection's `source`, `messages`, `matched`, `omitted` and `skipped`
 * pass through untouched — a missing or unreadable store stays
 * `missing`/`unavailable`, never an invented empty timeline — under
 * the standard MCP envelope metadata.
 */
export async function readAgentBusMessages(
  args: AgentBusMessagesArgs,
  deps: AgentBusMessagesDeps = {},
): Promise<AgentBusMessagesResult> {
  const read = deps.read ?? readAgentMessages;
  const result: AgentMessages = read(args);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_messages` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * timeline page verbatim — `source: 'unavailable'` stays the
 * projection's own verdict with its null counts rather than an
 * invented empty list.
 */
export async function handleAgentBusMessagesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusMessagesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusMessages(parsed);
}
