/**
 * Agent-bus message-graph MCP adapter: the organization-level
 * message-traffic projection — `readMessageGraph`, the same
 * `fleet.message-graph.v1` read `phm fleet message-graph`,
 * `phm map edges` regrouped, GET /api/fleet/message-graph and the
 * Fleet map's Messages list serve. Served twice off this one
 * implementation: `fleet_message_graph` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-message-graph.ts` shim) and
 * `ashlr_agent_bus_message_graph` on the native `phm mcp` gateway
 * (`handleAgentBusMessageGraphTool`), so the two surfaces can never
 * disagree on an argument rule, a filter's meaning or a group's honest
 * counts.
 *
 * Every other native bus read answers message content or one agent
 * slice — `ashlr_agent_bus_inbox`/`fleet_agent_inbox` one agent's
 * addressed mail, `ashlr_agent_bus_work`/`fleet_agent_work` one agent's
 * pending digest, `ashlr_agent_bus_show`/`fleet_bus_show` one envelope,
 * `ashlr_agent_bus_messages`/`fleet_agent_messages` the flat
 * newest-first classified timeline, `ashlr_agent_bus_edges`/
 * `fleet_agent_edges` the agent-to-agent link projection,
 * `ashlr_agent_bus_conversations`/`fleet_agent_conversations` the
 * grouped reply threads — but none answers the organization question
 * an MCP-connected agent asks before it routes cross-org work:
 * "which organizations talked about job X, and how much" in one read.
 * Before this tool a native-gateway agent had to shell out to
 * `phm fleet message-graph` or reach for the isolated fleet server and
 * regroup the classified timeline by provider itself.
 *
 * Every argument is optional and takes the same value rules the
 * `phm fleet message-graph` flags and the API params share, all
 * validated before any store read: `since` keeps messages received at
 * or after the cutoff and `before` keeps messages received strictly
 * before its own cutoff — both the shared `15m|2h|1d|epoch-ms|ISO`
 * grammar `parseSince` resolves, composing into one `[since, before)`
 * window — and the shared `phm messages` filter set
 * `parseAgentMessagesQuery` owns (agent/with, kind, priority, job,
 * thread, channel, topic, contains, from/excludeFrom, inReplyTo, id,
 * bodyKind, to, result, key, repo) forwarded verbatim so the graph
 * narrows onto exactly the rows every sibling bus read's same-named
 * filter keeps. `with` narrows `agent` to the two-way talk between that
 * agent and one other and requires `agent`, the same pairwise refusal
 * every other bus read applies. There is no `limit`: the graph
 * aggregates the whole matched set into organization pairs and never
 * paginates, so a `limit` argument is refused outright — the same
 * verdict `messageGraphResponse` gives an unknown or `limit` param —
 * and `matched`-style pagination fields are never invented. Unknown
 * keys, wrong types, caller roots and malformed values are all refused
 * before the store is touched.
 *
 * The result is the projection untouched plus the MCP envelope
 * metadata: `source` keeps missing/unavailable honest — an unreadable
 * store is never an invented empty graph — `organizations`/`groups`
 * stay `null` (unknown, not zero) when the bus could not be read,
 * `messages` counts exactly the rows the filters kept and `skipped`
 * counts damaged bus rows. The graph carries names, counts and times
 * only — no message text leaves this read. Read-only: routing labels
 * are data, never authenticated identity; no caller root, path or cwd
 * is accepted — the store root stays server-owned — and the tool never
 * posts, claims, acks, replies or renews TTL.
 */
import { parseAgentMessagesQuery, parseSince, type AgentMessagesQuery } from '../fleet/agent-messages.js';
import { readMessageGraph, type FleetMessageGraph } from '../fleet/message-graph.js';

/**
 * The `phm messages` filter keys the graph accepts — every param of the
 * same name `phm fleet message-graph` forwards to the shared parser,
 * minus `since`/`before`/`limit`: the window is carried by the read's
 * own `since`/`before` params and the aggregate never paginates, so a
 * `limit` is refused rather than silently ignored, matching
 * `messageGraphResponse`'s bad-query verdict.
 */
const GRAPH_FILTER_KEYS = [
  'agent', 'with', 'kind', 'priority', 'job', 'thread', 'channel', 'topic',
  'contains', 'from', 'excludeFrom', 'inReplyTo', 'id', 'bodyKind', 'to',
  'result', 'key', 'repo',
] as const;

const GRAPH_KEYS = new Set<string>([...GRAPH_FILTER_KEYS, 'since', 'before']);

/** The parsed arguments are the read's own window plus the shared filter query — the MCP surface adds no filter the CLI/API do not share. */
export interface AgentBusMessageGraphArgs {
  /** Raw `since` spelling forwarded to `readMessageGraph` — `10m`, `2h`, `1d`, epoch ms or an ISO time; absent keeps the read's 15-minute default. */
  since?: string;
  /** Raw `before` spelling forwarded as the exclusive upper bound, composing with `since` into one `[since, before)` window. */
  before?: string;
  /** The shared `phm messages` filter set already validated by `parseAgentMessagesQuery`. */
  filters: AgentMessagesQuery;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional — the graph has no required argument — `since`/
 * `before` take the shared `parseSince` grammar as strings (forwarded
 * verbatim so `readMessageGraph` resolves them under its own clock,
 * exactly as `messageGraphResponse` does), and every filter value must
 * be a string `parseAgentMessagesQuery` accepts — the same parser the
 * CLI flags and API params run, so kind/priority/channel/topic/key/
 * repo/contains and the `with`-requires-`agent` pairwise rule can never
 * diverge between surfaces. `limit` and every other unknown key,
 * wrong types, caller roots and malformed values are all refused
 * before the store is touched.
 */
export function parseAgentBusMessageGraphArgs(args: Record<string, unknown>): AgentBusMessageGraphArgs | null {
  if (Object.keys(args).some(key => !GRAPH_KEYS.has(key))) return null;
  const input: Record<string, string> = {};
  for (const key of GRAPH_FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseAgentMessagesQuery(input);
  if (!parsed.ok) return null;
  const since = args.since;
  if (since !== undefined && (typeof since !== 'string' || parseSince(since) === null)) return null;
  const before = args.before;
  if (before !== undefined && (typeof before !== 'string' || parseSince(before) === null)) return null;
  return {
    since: since as string | undefined,
    before: before as string | undefined,
    filters: parsed.query,
  };
}

export interface AgentBusMessageGraphDeps {
  read?: typeof readMessageGraph;
}

export type AgentBusMessageGraphResult = FleetMessageGraph & {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
};

/**
 * One organization-traffic read through the shared `readMessageGraph`
 * projection — the identical read `phm fleet message-graph`,
 * `phm map edges`, GET /api/fleet/message-graph and the Fleet map's
 * Messages list run, so the `matchAgentMessages` filter pipeline, the
 * organization fold, `source` honesty and `messages`/`skipped` counts
 * can never diverge between the CLI, the API, the desktop pane, the
 * fleet tool and this one. The projection's `source`, `organizations`,
 * `groups`, `messages` and `skipped` pass through untouched — a
 * missing or unreadable store stays `missing`/`unavailable` with null
 * rows and counts, never an invented empty or complete graph — under
 * the standard MCP envelope metadata. A `null` return (a window value
 * the shared grammar should already have refused) is surfaced as an
 * invalid-argument error rather than a guessed graph.
 */
export async function readAgentBusMessageGraph(
  args: AgentBusMessageGraphArgs,
  deps: AgentBusMessageGraphDeps = {},
): Promise<AgentBusMessageGraphResult | { error: string }> {
  const read = deps.read ?? readMessageGraph;
  const graph = read(args.since, { before: args.before, filters: args.filters });
  if (graph === null) return { error: 'invalid' };
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const,
    ...graph,
  };
}

/**
 * Execute one `ashlr_agent_bus_message_graph` call on the native
 * gateway. Malformed arguments come back as an `{ error }` refusal
 * payload (the native pipeline flags it `isError`); a well-formed call
 * returns the graph verbatim — `source: 'unavailable'` stays the
 * projection's own verdict with its null organizations/groups/messages
 * rather than an invented empty graph.
 */
export async function handleAgentBusMessageGraphTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusMessageGraphArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusMessageGraph(parsed);
}
