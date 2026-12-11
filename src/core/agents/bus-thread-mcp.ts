/**
 * Agent-bus thread MCP adapter: the reply-thread context read —
 * `readBusThread`, the same `fleet.bus-thread.v1` projection
 * `ashlr fleet bus-thread --id <id>`, `phm agents bus thread <id>` and
 * the isolated fleet server's `fleet_bus_thread` serve. Served twice off
 * this one implementation: `fleet_bus_thread` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-bus-thread.ts` shim)
 * and `ashlr_agent_bus_thread` on the native `phm mcp` gateway
 * (`handleAgentBusThreadTool`), so the two surfaces can never disagree on
 * an argument rule, a filter's meaning or a chain's honest coverage.
 *
 * Every other native bus read answers one slice — `ashlr_agent_bus_show`
 * one envelope, `ashlr_agent_bus_page` one raw page,
 * `ashlr_agent_bus_conversations` the classified thread groups,
 * `ashlr_agent_bus_messages` the flat timeline — and none reconstructs
 * the retained reply chain around one id: the root receipt plus every
 * live envelope whose own `inReplyTo` field transitively cites it,
 * scanned in cursor order across the whole bounded store. That chain is
 * the context a worker or coordinator needs before acting on a request —
 * including the kindless `{inReplyTo, text}` replies `comms bus reply`
 * and `fleet bus-reply` post, which the classified projections never
 * group — and before this tool an MCP-connected agent on the native
 * gateway had to shell out to `phm` or reach for the isolated fleet
 * server for what every sibling read already serves.
 *
 * `id` is required and takes the same printable routing-label rule the
 * `fleet bus-thread --id` flag, `agents bus thread <id>` and
 * `fleet_bus_show`'s `id` apply — the envelope wire id the thread roots
 * at — validated before any store read; unknown keys, caller roots,
 * paths and working directories are refused the same way, and no caller
 * root, path or cwd is accepted. The optional filters are the shared
 * bus-read set every sibling tool already takes — `to`/`from`/
 * `excludeFrom` resolved through the server-side registry with
 * exact-label fallback, `channel`, `topic`, `job`, `priority`, `thread`,
 * `inReplyTo`, `bodyKind`, `result`, `key`, `repo`, the `[since, before)`
 * receivedAt window and `contains` — and `with` keeps only the two-way exchange the
 * `to` agent and one peer name, one endpoint an agent-identity label and
 * the other the peer's in either direction, replacing the `to`
 * addressed-to narrowing so both legs of the dialogue list — the same
 * pairwise rule `phm messages --agent --with`, `agents conversations
 * --with`, `work mine --with` and the v1 claim scan's `--with` apply,
 * requiring `to` because with no addressed agent there is no exchange
 * for the peer to pair with — and they narrow the listed chain members
 * only: the `inReplyTo` walk, `rootFound` and the
 * `scannedThrough`/`complete`/`sourceFailure` honesty fields still
 * describe the whole chain, so a root whose every member a filter
 * excludes reports `rootFound: true` with an empty `messages`, never a
 * proven miss. `total` reports the unfiltered chain size — every live
 * receipt the `inReplyTo` walk selected — so a filtered read shows its
 * shown-of-total count (`messages.length` of `total`) and never reads as
 * a chain that was genuinely small. `limit` pages the filtered members
 * the way every sibling bus read's page bound does — the first `limit`
 * rows of cursor order with `matched` the filtered total before the
 * slice and `omitted` the members beyond the shown page — so a capped
 * read never passes a truncated slice off as the whole chain; absent,
 * every member returns and no counts are invented. The read runs with
 * live evidence: every message carries the same
 * `held`/`holder`/`job`/`fromAgent` annotations `fleet_agent_inbox`,
 * `fleet_bus_channel` and `fleet_bus_show` report, through the shared
 * `annotateLiveEvidence` rule, so the chain answers whether its
 * claimable work is taken and where its cited jobs stand without a
 * lookup per message. Read-only: the store root stays server-owned, the
 * walk writes nothing and never posts, claims, acks, replies or renews
 * TTL. Routing labels are data, never authenticated identity; envelope
 * bodies are untrusted data the caller interprets, and a thread whose
 * root is expired, reclaimed or never posted reports `rootFound: false`
 * — a proven miss — while `complete: false` with a `sourceFailure` names
 * an unreadable or invalid page walk, never an invented empty thread
 * passed off as fact.
 */
import { parseSince } from '../fleet/agent-messages.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { BUS_THREAD_READ_LIMIT_MAX, readBusThread, type BusThreadFilters, type BusThreadResult } from '../fleet/bus-thread-context.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busReadContains } from './bus-unified.js';
import { parseClaimKey, repoSlugSchema, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';

/** The printable routing-label rule `fleet bus-thread --id` applies to the root envelope id. */
const BUS_ID = /^[\x21-\x7e]{1,128}$/;
/** The printable-label rule the shared filter refs take — the same grammar fleet_agent_messages applies. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const THREAD_KEYS = new Set(['id', 'to', 'from', 'excludeFrom', 'with', 'channel', 'topic', 'job', 'priority',
  'thread', 'inReplyTo', 'bodyKind', 'result', 'key', 'repo', 'since', 'before', 'contains', 'limit']);
const LABEL_KEYS = ['to', 'from', 'excludeFrom', 'with', 'job', 'thread', 'inReplyTo', 'bodyKind'] as const;

export interface AgentBusThreadArgs {
  /** Envelope wire id the reply thread roots at. */
  id: string;
  /** The shared bus-read filters narrowing the projected chain members — absent keys mean no filter. */
  filters?: BusThreadFilters;
  /** Page bound on the filtered members — the same `--limit` the CLI flags take; absent means the whole chain. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `id` is
 * required — the thread read has no meaningful default — and takes the
 * same printable routing-label rule every bus read shares; every filter
 * takes the same value rule the sibling bus tools enforce — the label
 * keys the printable-label grammar, `channel` and `topic` the strict
 * channel-name schema, `priority`/`result` their enums, `key` the v2
 * claim-key grammar `parseClaimKey` owns (wider than the label bound — a
 * `path:` glob may carry spaces), `repo` the owner/name repo-slug grammar
 * `repoSlugSchema` owns, `since`/`before` the shared
 * 15m/2h/1d/epoch-ms/ISO grammar resolved through `parseSince` to a safe
 * non-negative epoch-ms integer and `contains` the bounded
 * `busReadContains` needle; `with` additionally requires `to`, the same
 * pairing `validBusThreadFilters` enforces on the CLI path. Unknown keys,
 * wrong types, caller roots and
 * malformed values are all refused before the store is touched.
 */
export function parseAgentBusThreadArgs(args: Record<string, unknown>): AgentBusThreadArgs | null {
  if (Object.keys(args).some(key => !THREAD_KEYS.has(key))) return null;
  const id = args.id;
  if (typeof id !== 'string' || !BUS_ID.test(id)) return null;
  const filters: BusThreadFilters = {};
  let any = false;
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    filters[key] = value;
    any = true;
  }
  // `with` pairs the addressed agent into the exchange — with no `to`
  // there is no anchor for the peer to pair with, the same refusal
  // `validBusThreadFilters` applies on the CLI path.
  if (filters.with !== undefined && filters.to === undefined) return null;
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    filters.channel = channel;
    any = true;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    filters.topic = topic;
    any = true;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    filters.priority = priority as BusPriority;
    any = true;
  }
  const outcome = args.result;
  if (outcome !== undefined) {
    if (typeof outcome !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(outcome)) return null;
    filters.result = outcome as WorkResultOutcome;
    any = true;
  }
  // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider than
  // the printable-label bound the label keys keep, since a `path:` glob
  // may carry spaces — so it parses on its own rule like every sibling
  // bus read's `key`, never through LABEL_KEYS.
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    filters.key = key;
    any = true;
  }
  // `repo` takes the owner/name repo-slug grammar `repoSlugSchema` owns —
  // the same rule every sibling bus tool's `repo` filter validates under —
  // and the read normalizes it through `busWorkFeedRepoKey` like every
  // other bus read's `--repo`.
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string' || !repoSlugSchema.safeParse(repo).success) return null;
    filters.repo = repo;
    any = true;
  }
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters[key] = resolved;
    any = true;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) { filters.contains = contains; any = true; }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > BUS_THREAD_READ_LIMIT_MAX) return null;
    return any ? { id, filters, limit } : { id, limit };
  }
  return any ? { id, filters } : { id };
}

export interface AgentBusThreadDeps {
  read?: typeof readBusThread;
}

interface AgentBusThreadMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared thread result with the MCP envelope metadata on it. */
export type AgentBusThreadResult = AgentBusThreadMeta & BusThreadResult;

/**
 * One reply-thread read through the shared `readBusThread` projection —
 * the identical tolerant store scan `ashlr fleet bus-thread --id`,
 * `phm agents bus thread <id>` and `fleet_bus_thread` run, so the
 * live-only TTL recheck, the `inReplyTo` descendant selection, the
 * `scannedThrough` cursor and the `complete`/`sourceFailure`/`skipped`
 * honesty can never diverge between the CLI, the fleet tool and this one.
 * The read runs with `liveEvidence`, so each message also carries the
 * `held`/`holder`/`job`/`fromAgent` annotations the unified bus reads
 * report, and any parsed filters apply the same member-narrowing rule the
 * CLI flags do. The result passes through untouched: `rootFound` stays
 * the projection's own verdict — a live root whose every member a filter
 * excludes still reports `rootFound: true` with an empty `messages`,
 * never a proven miss — `messages` keeps every selected live receipt
 * that satisfies the filters in cursor order, `skipped` counts the
 * damaged retained rows the tolerant scan passed over (absent when the
 * store is unreadable) and a failed or incomplete scan keeps its own
 * `complete: false` and `sourceFailure` reason — never an invented
 * thread or a proven-empty list passed off as a miss.
 */
export async function readAgentBusThreadTool(
  args: AgentBusThreadArgs,
  deps: AgentBusThreadDeps = {},
): Promise<AgentBusThreadResult> {
  const read = deps.read ?? readBusThread;
  const thread = read(args.id, { liveEvidence: true, filters: args.filters, limit: args.limit });
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...thread,
  };
}

/**
 * Execute one `ashlr_agent_bus_thread` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * thread verbatim — a `rootFound: false` proven miss, `complete: false`
 * with its `sourceFailure` or an unreadable store's own verdict rather
 * than an invented empty chain.
 */
export async function handleAgentBusThreadTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusThreadArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusThreadTool(parsed);
}
