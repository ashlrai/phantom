/**
 * Agent-bus edges MCP adapter: the agent-to-agent message-link
 * projection — `readFleetEdges`, the same `fleet.edges.v1` read
 * `phm fleet edges`, `ashlr agents edges`,
 * GET /api/verse/agent-bus/edges and the Fleet world map serve. Served
 * twice off this one implementation: `fleet_agent_edges` on the
 * isolated phantom-fleet server (through the
 * `src/mcp/fleet-agent-edges.ts` shim) and
 * `ashlr_agent_bus_edges` on the native `phm mcp` gateway
 * (`handleAgentBusEdgesTool`), so the two surfaces can never disagree
 * on an argument rule, a filter's meaning or an edge row's honest
 * coverage.
 *
 * Every other native bus read answers message content or one slice —
 * `ashlr_agent_bus_inbox`/`fleet_agent_inbox` one agent's addressed
 * mail, `ashlr_agent_bus_work`/`fleet_agent_work` one agent's pending
 * digest, `ashlr_agent_bus_show`/`fleet_bus_show` one envelope,
 * `ashlr_agent_bus_messages`/`fleet_agent_messages` the flat
 * newest-first classified timeline,
 * `ashlr_agent_bus_conversations`/`fleet_agent_conversations` the
 * grouped reply threads, `ashlr_agent_bus_hops`/`fleet_bus_hops` the
 * recorded-send-attempt audit — but none answers the topology question
 * an MCP-connected agent asks before it routes, hands off or waits on
 * anyone: "which agents message which, how often and how recently"
 * fleet-wide in one read. Before this tool a native-gateway agent had
 * to shell out to `phm fleet edges` or reach for the isolated fleet
 * server and aggregate the classified timeline itself.
 *
 * Every argument is optional and takes the same value rules the
 * `phm fleet edges` flags share, all validated before any store read:
 * `windowMinutes` an integer in 1–1440 — the same bound
 * `--window-minutes` and the org map's `minutes` parameter apply —
 * `from`/`to`/`with`/`excludeFrom` printable routing labels resolved
 * through the server-owned registry under the same
 * `agentRefAddressMatcher` rule every bus read's sender filter
 * applies: the literal ref plus every label of the identity it
 * resolves to, exact-label matching kept on an unresolvable ref or
 * unreadable registry so unknown identity state never widens the
 * filter — `with` binds the `to` recipient's links to one peer's
 * exchange and requires `to`, `excludeFrom` drops the named sender's
 * links — and `channel`/`topic` the strict
 * channel-name grammar every other bus read's room filters enforce:
 * `channel` keeps only links whose receipts are addressed to
 * `group:<channel>:*` — the room's whole traffic under every topic —
 * while `topic` keeps only links whose `to` parses to that exact topic
 * through the shared `groupAddressTopicOf`, composing with `channel`
 * into one room AND one topic exactly as `phm fleet edges --channel
 * --topic` applies — and the shared row-slice vocabulary every other
 * bus read applies before its projection: `since`/`before` the
 * `15m|2h|1d|ISO|epoch` grammar resolved to the `[since, before)`
 * window on receipt time, `priority` one exact P0–P3 band, `kind` one
 * classified agent-message kind (ask/reply/handoff/status/blocker,
 * matched case-insensitively), `job` the printable job label the
 * shared `busBodyJobMatch` rule resolves, `thread` the exact v2
 * thread label `busBodyThread` matches, `bodyKind` the exact body
 * kind discriminator `busBodyKind` reports, `result` one
 * `WORK_RESULT_OUTCOMES` code `busBodyResultOutcome` reports,
 * `key` the v2 claim key `parseClaimKey` owns — wider than the
 * printable-label bound the label keys share, since a `path:` glob may
 * run to 256 chars and carry spaces — `repo` the `owner/name` slug
 * `busWorkFeedRepoKey` validates and normalizes to the lowercase key
 * `busBodyRepoMatch` compares — and
 * `contains` the bounded case-insensitive summary needle. The
 * filters compose with each
 * other and with the window — every one narrows the receipt set
 * before it aggregates, so counts, `lastAt` and provider inference
 * describe only the matching traffic. Unknown keys, wrong types,
 * caller roots, paths and working directories are all refused before
 * the store is touched.
 *
 * The result is the projection untouched plus the MCP envelope
 * metadata: `source` keeps missing/unavailable honest — an unreadable
 * store is never an invented empty edge list and `edges` stays null —
 * `messages` reports the agent-to-agent receipts the filters kept (null
 * when the store could not be read) and `skipped` the damaged retained
 * rows the tolerant scan dropped instead of failing the whole
 * projection; provider labels come only from sender metadata observed on the
 * filtered receipts (a provider proven only by excluded traffic, a
 * missing or conflicting one stays null — unknown, never guessed), and
 * routing labels are claims, never authenticated identities; no message
 * bodies are exposed. Read-only: no caller root, path or cwd is
 * accepted — the bus store and registry roots stay server-owned — and
 * the tool never posts, claims, acks, replies or renews TTL.
 */
import { readFleetEdges, type FleetEdges, type FleetEdgesOptions } from '../fleet/fleet-edges.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { AGENT_MESSAGE_KINDS, parseSince, type AgentMessageKind } from '../fleet/agent-messages.js';
import { busReadContains } from './bus-unified.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';

/** The printable routing-label rule every bus read's `--from`/`--to` filter validates. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const EDGE_KEYS = new Set(['windowMinutes', 'from', 'to', 'with', 'excludeFrom', 'channel', 'topic',
  'since', 'before', 'priority', 'kind', 'job', 'contains', 'thread', 'bodyKind', 'result', 'key', 'repo']);

/**
 * The parsed arguments are the projection's own option subset — the MCP
 * surface adds no filter the CLI flags do not share and accepts no
 * caller root, path, working directory or clock. `since`/`before` arrive as
 * the shared `15m|2h|1d|ISO|epoch` grammar strings and resolve to epoch-ms
 * bounds here, the same convention `fleet_agent_messages` applies.
 */
export type AgentBusEdgesArgs = FleetEdgesOptions;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every
 * key is optional — the link read has no required ref — and each takes
 * the same value rule `phm fleet edges` enforces on its flags:
 * `windowMinutes` stays an integer inside 1..1440 (the bound
 * `projectFleetEdges` would throw on is refused here instead), `from`,
 * `to`, `with` and `excludeFrom` stay printable routing labels (`with`
 * additionally requires `to`, the pairwise exchange rule's addressed
 * recipient; `excludeFrom` drops the named sender's links under the
 * same identity-label resolution `from` applies, inverted),
 * `channel`/`topic` take
 * the strict channel-name grammar every other bus read's room filters
 * enforce, and the row-slice fields take the shared bus-read rules —
 * `since`/`before` resolve through `parseSince` to a safe non-negative
 * epoch-ms integer (`before` the exclusive upper bound composing with
 * `since` into one `[since, before)` window), `priority` stays an exact
 * P0..P3 member, `kind` lowercases into the classified-kind enum,
 * `job`/`thread`/`bodyKind` take the printable labels the shared
 * `busBodyJobMatch`/`busBodyThread`/`busBodyKind` matches apply,
 * `result` stays a `WORK_RESULT_OUTCOMES` member `busBodyResultOutcome`
 * reports, `key` takes the v2 claim-key grammar `parseClaimKey` owns —
 * wider than the printable-label bound, a `path:` glob may run to 256
 * chars and carry spaces — and `contains` the bounded needle
 * `busReadContains` normalizes. Unknown keys, wrong types, caller roots
 * and malformed values are all refused before the store is touched.
 */
export function parseAgentBusEdgesArgs(args: Record<string, unknown>): AgentBusEdgesArgs | null {
  if (Object.keys(args).some(key => !EDGE_KEYS.has(key))) return null;
  const options: FleetEdgesOptions = {};
  const windowMinutes = args.windowMinutes;
  if (windowMinutes !== undefined) {
    if (typeof windowMinutes !== 'number' || !Number.isInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 1440) {
      return null;
    }
    options.windowMinutes = windowMinutes;
  }
  const from = args.from, to = args.to, withPeer = args.with, excludeFrom = args.excludeFrom;
  if ((from !== undefined && (typeof from !== 'string' || !BUS_LABEL.test(from))) ||
    (to !== undefined && (typeof to !== 'string' || !BUS_LABEL.test(to))) ||
    (withPeer !== undefined && (typeof withPeer !== 'string' || !BUS_LABEL.test(withPeer))) ||
    (excludeFrom !== undefined && (typeof excludeFrom !== 'string' || !BUS_LABEL.test(excludeFrom)))) return null;
  if (from !== undefined) options.from = from as string;
  if (to !== undefined) options.to = to as string;
  if (excludeFrom !== undefined) options.excludeFrom = excludeFrom as string;
  // `with` binds the `to` recipient's links to one peer's exchange — the same
  // pairwise rule `fleet bus-follow --with` and `fleet bus-hops --with`
  // apply; with no `to` there is no addressed recipient for the pairwise
  // rule to name, so the combination is refused, never a widened or
  // silently emptied read.
  if (withPeer !== undefined) {
    if (to === undefined) return null;
    options.with = withPeer as string;
  }
  const channel = args.channel, topic = args.topic;
  if ((channel !== undefined && (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success)) ||
    (topic !== undefined && (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success))) return null;
  if (channel !== undefined) options.channel = channel as string;
  if (topic !== undefined) options.topic = topic as string;
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    options[key] = resolved;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    options.priority = priority as BusPriority;
  }
  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string') return null;
    const normalized = kind.toLowerCase();
    if (!(AGENT_MESSAGE_KINDS as readonly string[]).includes(normalized)) return null;
    options.kind = normalized as AgentMessageKind;
  }
  const job = args.job, thread = args.thread, bodyKind = args.bodyKind;
  if ((job !== undefined && (typeof job !== 'string' || !BUS_LABEL.test(job))) ||
    (thread !== undefined && (typeof thread !== 'string' || !BUS_LABEL.test(thread))) ||
    (bodyKind !== undefined && (typeof bodyKind !== 'string' || !BUS_LABEL.test(bodyKind)))) return null;
  if (job !== undefined) options.job = job;
  if (thread !== undefined) options.thread = thread;
  if (bodyKind !== undefined) options.bodyKind = bodyKind;
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    options.result = result as WorkResultOutcome;
  }
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    options.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    // `repo` takes the same owner/name slug grammar the work feed's repo
    // filter validates through `busWorkFeedRepoKey`, normalized to the
    // lowercase key `busBodyRepoMatch` compares — a malformed value is
    // refused, never a silently widened or emptied read, the same verdict
    // `parseFleetEdgesQuery` and every other bus read's repo filter apply.
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    options.repo = normalized;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) options.contains = contains;
  return options;
}

export interface AgentBusEdgesDeps {
  read?: typeof readFleetEdges;
}

export type AgentBusEdgesResult = FleetEdges & {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
};

/**
 * One link projection through the shared `readFleetEdges` read — the
 * identical projection `phm fleet edges`, `ashlr agents edges`,
 * `fleet_agent_edges` and the Fleet world map run, so the
 * agent-to-agent filter, window bound, identity-label matching,
 * provider inference and missing/unavailable honesty can never diverge
 * between the CLI, the API, the fleet tool and this one. The
 * projection's `schema`, `source`, `edges`, `messages` and `skipped`
 * pass through untouched — a missing
 * or unreadable store stays `missing`/`unavailable` with `edges` and
 * `messages` null, never an invented empty list — under the standard
 * MCP envelope metadata.
 */
export async function readAgentBusEdges(
  args: AgentBusEdgesArgs,
  deps: AgentBusEdgesDeps = {},
): Promise<AgentBusEdgesResult> {
  const read = deps.read ?? readFleetEdges;
  const result: FleetEdges = read(args);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_edges` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * link projection verbatim — its own `source` verdict and honest
 * counts, never an invented edge list.
 */
export async function handleAgentBusEdgesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusEdgesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusEdges(parsed);
}
