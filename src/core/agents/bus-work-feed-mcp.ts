/**
 * Agent-bus work-feed MCP adapter: the bus v2 work-feed projection —
 * `readBusWorkFeed` + `projectBusWorkFeedView` + `sliceBusWorkFeedView`, the
 * same read `phm fleet work-feed`, `phm agents bus work feed` and GET
 * `/api/verse/agent-bus/work-feed` serve.
 *
 * Served twice off this one implementation: `fleet_work_feed` on the isolated
 * phantom-fleet server and `ashlr_agent_bus_work_feed` on the native
 * `phm mcp` gateway (`handleAgentBusWorkFeedTool`), so the two surfaces can
 * never disagree on an argument rule, a filter's meaning or a page's honest
 * counts. `ashlr_agent_bus_work` answers "what is pending for me" and
 * `ashlr_agent_bus_work_write` announces or moves a job; this tool answers
 * the fleet-wide question an MCP-connected agent could not ask without
 * shelling out to `phm` or reaching for the isolated fleet server — "what
 * jobs exist across the feed and what state is each in".
 *
 * Every filter validates through the shared `parseBusWorkFeedQuery` contract
 * the feed CLIs and the HTTP read share, so an MCP client can never disagree
 * with them about what a value means; `to`/`owner`/`excludeOwner`/`with`
 * resolve through the server-owned identity registry with the same
 * exact-label fallback. Read-only: no caller root, path or cwd is accepted —
 * the store and registry roots stay server-owned — and the tool never claims,
 * dispatches, executes or writes. Claims coordinate scope only and grant no
 * authority; unknown feed or hold state stays unknown, never an empty list
 * passed off as fact.
 */
import {
  BUS_WORK_FEED_LIMIT_MAX, projectBusWorkFeedView, readBusWorkFeed, sliceBusWorkFeedView,
  type BusWorkFeedPaged, type BusWorkFeedReadOptions, type BusWorkFeedReadResult, type BusWorkFeedViewFilters,
} from './bus-work-feed-read.js';
import { parseBusWorkFeedQuery, type BusWorkFeedQueryInput } from './bus-work-feed-query.js';

/** Largest `limit` the tool accepts — the shared feed page bound the CLI and HTTP reads use too. */
export const AGENT_BUS_WORK_FEED_LIMIT_MAX = BUS_WORK_FEED_LIMIT_MAX;
export const AGENT_BUS_WORK_FEED_LIMIT_DEFAULT = 50;

const FEED_KEYS = new Set([
  'claims', 'open', 'claimable', 'diverged',
  'status', 'job', 'repo', 'provider', 'priority', 'tier', 'to', 'with', 'owner', 'excludeOwner', 'holder', 'since', 'before', 'contains', 'channel', 'topic', 'result', 'id', 'key', 'limit',
]);
const FLAG_KEYS = ['claims', 'open', 'claimable', 'diverged'] as const;
const STRING_KEYS = ['status', 'job', 'repo', 'provider', 'priority', 'tier', 'to', 'with', 'owner', 'excludeOwner', 'holder', 'since', 'before', 'contains', 'channel', 'topic', 'result', 'id', 'key'] as const;

export interface AgentBusWorkFeedArgs {
  /** Newest-first job cap applied after filtering; `matched` keeps the true total. */
  limit: number;
  /** Whether the coordination-hold join ran — `claims`, `open` or `claimable` requested it. */
  claims: boolean;
  filters: BusWorkFeedViewFilters;
}

/**
 * Validate MCP arguments into the shared feed query. The hold and verdict
 * flags (`claims`, `open`, `claimable`, `diverged`) take JSON booleans —
 * `true` maps to the literal `true` the shared parser
 * accepts, `false` is the same as absent — and every other key takes a
 * string the shared `parseBusWorkFeedQuery` rules then check (status,
 * provider and tier enums, the owner/name repo slug, printable routing
 * labels, the shared `since`/`before` grammar — `since` inclusive and
 * `before` exclusive on the job's `updatedAt`, one [since, before) window —
 * and the `contains` bound). `limit` is a JSON integer in
 * 1..AGENT_BUS_WORK_FEED_LIMIT_MAX, defaulting to
 * AGENT_BUS_WORK_FEED_LIMIT_DEFAULT — the page bound `sliceBusWorkFeedView`
 * applies after the filters. Unknown keys, wrong types and malformed values
 * are all refused before any store read, exactly like an invalid HTTP query
 * or a bad CLI flag.
 */
export function parseAgentBusWorkFeedArgs(args: Record<string, unknown>): AgentBusWorkFeedArgs | null {
  if (Object.keys(args).some(key => !FEED_KEYS.has(key))) return null;
  const limit = args.limit === undefined && !('limit' in args) ? AGENT_BUS_WORK_FEED_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_WORK_FEED_LIMIT_MAX) return null;
  const input: BusWorkFeedQueryInput = {};
  for (const key of FLAG_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return null;
    if (value) input[key] = 'true';
  }
  for (const key of STRING_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    input[key] = value;
  }
  const parsed = parseBusWorkFeedQuery(input);
  if (!parsed.ok) return null;
  return { limit, claims: parsed.claims, filters: parsed.filters };
}

export interface AgentBusWorkFeedDeps {
  read?: (options: BusWorkFeedReadOptions) => BusWorkFeedReadResult;
}

/**
 * The filtered feed view sliced to `limit` newest jobs through the shared
 * `sliceBusWorkFeedView`: `matched` counts the jobs the filters kept before
 * the slice and `omitted` the rest — the same honest-truncation pair the
 * other bounded fleet reads report — and the claims join's holds regroup
 * under the shown jobs exactly like `projectBusWorkFeedView` does for its
 * own filter slice, so a hold never names a hidden job. Non-ok results
 * pass through untouched: a refused or unavailable feed fabricates no job
 * list and no counts.
 */
export async function readAgentBusWorkFeed(
  args: AgentBusWorkFeedArgs,
  deps: AgentBusWorkFeedDeps = {},
): Promise<BusWorkFeedReadResult | BusWorkFeedPaged> {
  return sliceBusWorkFeedView(
    projectBusWorkFeedView((deps.read ?? readBusWorkFeed)({ claims: args.claims }), args.filters),
    args.limit);
}

/**
 * Execute one `ashlr_agent_bus_work_feed` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the feed
 * page verbatim — a refused or unavailable feed keeps its own status and
 * reason rather than an invented empty list.
 */
export async function handleAgentBusWorkFeedTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusWorkFeedArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusWorkFeed(parsed);
}
