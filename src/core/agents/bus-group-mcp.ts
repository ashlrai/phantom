/**
 * Agent-bus group room MCP adapter: the ad-hoc `group:<room>:<topic>`
 * subscription transcript — `subscribeGroup`/`subscribeGroupExchange`, the
 * same page `phm comms bus group read <room> <topic>` serves. Served twice
 * off this one implementation: `fleet_bus_group` on the isolated
 * phantom-fleet server (through the `src/mcp/fleet-bus-group.ts` shim) and
 * `ashlr_agent_bus_group` on the native `phm mcp` gateway
 * (`handleAgentBusGroupTool`), so the two surfaces can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts.
 *
 * Every other native bus read answers a slice —
 * `ashlr_agent_bus_inbox` pages one agent's addressed mail by routing
 * label, `ashlr_agent_bus_show` resolves one retained envelope,
 * `ashlr_agent_bus_conversations`/`ashlr_agent_bus_messages` classify the
 * fleet-wide timeline and `ashlr_agent_bus_channel` reads
 * a registered channel's `group:<channel>:*` transcript — but none
 * answers "what did this `group:<room>:<topic>` subscription carry" for
 * a room that need not be a registered channel without shelling out to
 * `phm`. Rooms are created implicitly by publishing, so a room nobody
 * posted to answers an honest empty page — never an unknown-room error
 * and never an invented roster.
 *
 * `room` and `topic` are required and take the channel-name grammar the
 * group address shares; the room+topic pair already fixes the
 * subscription's `to` scope and the protocol topic — a protocol body's
 * topic must equal the envelope `to`, and `group:<room>:<topic>` is never
 * a protocol topic name — so the address-implied filters every other bus
 * read offers (`to`, `channel`, the protocol `topic`, `groupTopic`) are
 * not accepted here. The remaining filters are the shared bus page set
 * `comms bus group read` applies: `from`/`excludeFrom` resolve sender
 * labels through the identity registry — an unresolvable ref or
 * unreadable registry keeps exact-label matching so unknown identity
 * state never widens the page — `with` keeps the peer's side of an
 * exchange in the room through `subscribeGroupExchange`: posts the peer
 * authored under any registered label plus posts whose body cites
 * through its own `inReplyTo` field a retained envelope the peer
 * authored, wherever that envelope was addressed — the room analog of
 * every other bus read's `--with`, since a subscription has no addressed
 * agent for the pairwise `to`↔peer rule to bind — and `id`, `inReplyTo`,
 * `priority`, `kind`, `thread`, `job`, `key`, `repo`, `bodyKind`, `result`,
 * `since`/`before` and `contains` map onto the same `busPageRowMatch`
 * fields the CLI flags fill. `after` resumes the shared durable cursor
 * (default 0) and `limit` caps scanned live records before filtering
 * (1–100, default 50); filters narrow the shown rows, never the scan, so
 * `nextCursor` still advances past an unmatched page — keep reading until
 * it stops advancing. `matched` additionally reports the true filtered
 * total across every live retained receipt after `after` addressed to
 * this room+topic (`countGroupMatches`, or `countGroupExchangeMatches`
 * under `with`) plus `matchedSkipped`, the damaged-row coverage the
 * count's own page walk proved — null when the count cannot be proven,
 * never an invented 0 — without touching the page or its resume cursor,
 * the same pure-addition contract `comms bus read --matched` and
 * `fleet_bus_inbox`'s `matched` keep.
 *
 * `group.presence` heartbeats are retained rows like any other on this
 * address — `bodyKind: 'group.message'` keeps only payloads and drops
 * them — while the presence read remains the fold that reports them as a
 * live snapshot. Read-only: no caller root, path or cwd is accepted — the
 * store and registry roots stay server-owned — and the tool never
 * publishes, posts, heartbeats, claims, acks or renews TTL. Routing
 * labels are data, never authenticated identity; envelope bodies on the
 * returned rows are untrusted data the caller interprets; an unreadable
 * store answers its own non-ok status, never an invented empty
 * transcript.
 */
import { agentChannelNameSchema } from './bus-identity.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { busReadContains } from './bus-unified.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { parseSince } from '../fleet/agent-messages.js';
import {
  BUS_INBOX_MAX_READ, type BusInboxOptions, type BusInboxPage, type BusInboxReceipt,
} from '../fleet/bus-inbox.js';
import {
  BUS_PRIORITIES, BUS_PROTOCOL_KINDS, validateBusEnvelope,
  type BusPriority, type BusProtocolKind,
} from '../fleet/bus-envelope.js';
import {
  countGroupMatches, subscribeGroup,
} from '../fleet/bus-group.js';
import {
  countGroupExchangeMatches, subscribeGroupExchange,
} from '../fleet/bus-group-exchange.js';
import {
  busPageAddressMatchers, busPageRowMatch,
  type BusPageAddressRefs, type BusPageFilters,
} from '../fleet/bus-page-filters.js';

/** Largest `limit` the tool accepts — the shared bus page bound the CLI read uses too. */
export const AGENT_BUS_GROUP_LIMIT_MAX = BUS_INBOX_MAX_READ;
export const AGENT_BUS_GROUP_LIMIT_DEFAULT = 50;

const GROUP_KEYS = new Set([
  'room', 'topic', 'after', 'limit', 'matched',
  'from', 'excludeFrom', 'with', 'id', 'inReplyTo', 'priority', 'kind',
  'thread', 'job', 'key', 'repo', 'bodyKind', 'result', 'since', 'before', 'contains',
]);
/** The printable-label rule `from`, `excludeFrom`, `with`, `id`, `inReplyTo`, `thread`, `job` and `bodyKind` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

/**
 * The scalar and body filters `comms bus group read` accepts — the shared
 * `BusPageFilters` minus the address-implied fields (`to`, `channel`,
 * `topic`, `groupTopic`) the room+topic pair already fixes.
 */
export type AgentBusGroupFilters = BusPageFilters;

export interface AgentBusGroupArgs {
  /** The `group:<room>:<topic>` namespace to subscribe — room and topic are separate bounded names. */
  room: string;
  /** The topic component of the `group:<room>:<topic>` address. */
  topic: string;
  /** Durable integer cursor; receipts with cursor <= after are skipped. */
  after: number;
  /** Cap on scanned live records, applied before every filter. */
  limit: number;
  /** Also report `matched` — the true filtered total across the whole retained
   * store after `after`; the scanned page and `nextCursor` stay unchanged. */
  matched: boolean;
  /** Sender routing label; matches every label of one registered identity. */
  from?: string;
  /** Sender routing label excluded under every label of one registered identity. */
  excludeFrom?: string;
  /** Exchange-peer routing label; keeps the peer's side of an exchange in the room. */
  with?: string;
  /** Optional read filters — the same dimensions `phm comms bus group read` applies. */
  filters?: AgentBusGroupFilters;
}

/**
 * Routing labels use the bus wire contract: printable ASCII tokens of 1..128
 * characters (the same dummy-envelope check `phm comms bus group read`'s
 * `--from`/`--exclude-from`/`--with` flags apply). A label that could never
 * appear on the bus is an argument error, not an empty match.
 */
function addressLabel(value: unknown): value is string {
  return typeof value === 'string' && validateBusEnvelope({
    id: value, from: value, to: value, priority: 'P3', ttl: 1, body: null,
  }).ok;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `room` and
 * `topic` are required — the subscription has no meaningful default — and
 * every other key takes the same value rules `phm comms bus group read`
 * flags and the other bus reads share: the channel-name grammar for the
 * room/topic pair, printable routing labels for the address refs and exact
 * id/citation/thread/job/body-kind fields, the P0–P3 priority enum, the
 * protocol-v1 kind enum, the WORK_RESULT_OUTCOMES vocabulary, the shared
 * `since` grammar and the bounded `contains` needle normalized by
 * `busReadContains`. Unknown keys — including the address-implied filters
 * the room+topic pair fixes — wrong types, caller roots and malformed
 * values are all refused before the store is touched.
 */
export function parseAgentBusGroupArgs(args: Record<string, unknown>): AgentBusGroupArgs | null {
  if (Object.keys(args).some(key => !GROUP_KEYS.has(key))) return null;
  const room = args.room, topic = args.topic;
  if (typeof room !== 'string' || !agentChannelNameSchema.safeParse(room).success) return null;
  if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
  const after = args.after ?? 0;
  if (args.after === null || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const limit = args.limit === undefined && !('limit' in args) ? AGENT_BUS_GROUP_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_GROUP_LIMIT_MAX) return null;
  const matched = args.matched === undefined ? false : args.matched;
  if (typeof matched !== 'boolean') return null;

  const from = args.from, excludeFrom = args.excludeFrom, withPeer = args.with;
  for (const value of [from, excludeFrom, withPeer]) {
    if (value !== undefined && !addressLabel(value)) return null;
  }

  const filters: AgentBusGroupFilters = {};
  for (const key of ['id', 'inReplyTo', 'thread', 'job', 'bodyKind'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    filters[key] = value;
  }
  // `key` takes the v2 claim-key grammar `parseClaimKey` owns — wider than
  // the printable-label bound above (a `path:` glob may run to 256 chars
  // and carry spaces) — the same validation `comms bus group read --key`
  // and the shared page query apply.
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    filters.key = key;
  }
  // `repo` takes the owner/name slug grammar every other bus read's repo
  // filter shares — `busWorkFeedRepoKey` owns the normalization (a bad slug
  // is an argument error, never a silently widened or emptied page), and
  // the filter stores the lowercase key `busBodyRepoMatch` compares under.
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    filters.repo = normalized;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    filters.priority = priority as BusPriority;
  }
  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !(BUS_PROTOCOL_KINDS as readonly string[]).includes(kind)) return null;
    filters.kind = kind as BusProtocolKind;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    filters.result = result as WorkResultOutcome;
  }
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters[key] = resolved;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) filters.contains = contains;

  return {
    room, topic, after, limit, matched,
    ...(from === undefined ? {} : { from: from as string }),
    ...(excludeFrom === undefined ? {} : { excludeFrom: excludeFrom as string }),
    ...(withPeer === undefined ? {} : { with: withPeer as string }),
    ...(Object.keys(filters).length === 0 ? {} : { filters }),
  };
}

export interface AgentBusGroupDeps {
  subscribe?: typeof subscribeGroup;
  subscribeExchange?: typeof subscribeGroupExchange;
  countMatches?: typeof countGroupMatches;
  countExchangeMatches?: typeof countGroupExchangeMatches;
  /** The identity-registry address-matcher builder `busPageAddressMatchers`
   * is — injected so tests never touch a registry. */
  addressMatchers?: typeof busPageAddressMatchers;
  /** Bus store and registry root retarget — the fleet CLI's `--root`
   * spelling; absent keeps the server-owned default root every MCP
   * surface uses, so the two MCP callers can never widen scope. */
  options?: BusInboxOptions;
}

export interface AgentBusGroupResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested room+topic pair on every verdict. */
  room: string;
  topic: string;
  /** The cursor and page cap the read ran under. */
  after: number;
  limit: number;
  status: BusInboxPage['status'];
  reason?: string;
  messages?: BusInboxReceipt[];
  returnedMessages?: number;
  nextCursor?: number;
  /** Damaged retained rows the tolerant scan skipped — null when unproven. */
  skipped?: number | null;
  /** Present only when `matched` was requested: the true filtered total after
   * `after`, or null when the count cannot be proven — never an invented 0. */
  matched?: number | null;
  /** The damaged-row coverage the matched count's own page walk proved. */
  matchedSkipped?: number | null;
}

/**
 * One `group:<room>:<topic>` subscription page through the shared
 * `subscribeGroup` projection — the identical read `phm comms bus group
 * read` runs, or `subscribeGroupExchange` when `with` names a peer — so the
 * room+topic address check, the shared `busPageRowMatch` filters and the
 * exchange rule can never diverge between the CLI and this tool. The page
 * comes from the tolerant `scanBusInboxPage`: a damaged retained row is
 * skipped and counted in `skipped` rather than failing the subscription.
 * `matched` counts through the matching `countGroupMatches`/
 * `countGroupExchangeMatches` walk — a pure addition that never alters the
 * page or its resume cursor, exactly as `comms bus group read --matched`
 * keeps it. `deps.options` retargets the bus store and identity-registry
 * roots the fleet CLI's `--root <absolute>` spelling passes — the two MCP
 * callers pass nothing and keep their server-owned roots. Non-ok pages
 * pass through with their own status and reason:
 * `invalid` for a room or topic the group grammar refuses, the store's own
 * `unavailable`/`retryable`/`full`/`conflict` otherwise — never an invented
 * empty transcript.
 */
export async function readAgentBusGroup(
  args: AgentBusGroupArgs,
  deps: AgentBusGroupDeps = {},
): Promise<AgentBusGroupResult> {
  const subscribe = deps.subscribe ?? subscribeGroup;
  const subscribeExchange = deps.subscribeExchange ?? subscribeGroupExchange;
  const countMatches = deps.countMatches ?? countGroupMatches;
  const countExchangeMatches = deps.countExchangeMatches ?? countGroupExchangeMatches;
  const addressMatchers = deps.addressMatchers ?? busPageAddressMatchers;

  const refs: BusPageAddressRefs = {};
  if (args.from !== undefined) refs.from = args.from;
  if (args.excludeFrom !== undefined) refs.excludeFrom = args.excludeFrom;
  const filters = args.filters ?? {};
  const bare = Object.keys(refs).length === 0 && Object.values(filters).every(value => value === undefined);
  const store = deps.options ?? {};
  const matchers = bare ? {} : addressMatchers(refs, { root: store.root });
  const match = bare ? undefined : (row: BusInboxReceipt) => busPageRowMatch(row, filters, matchers);

  const page: BusInboxPage = args.with === undefined
    ? subscribe(args.room, args.topic, args.after, args.limit, store, match)
    : subscribeExchange(args.room, args.topic, args.with, args.after, args.limit, store, match);
  const count = !args.matched ? undefined
    : args.with === undefined
      ? countMatches(args.room, args.topic, args.after, match, store)
      : countExchangeMatches(args.room, args.topic, args.with, args.after, match, store);

  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(), room: args.room, topic: args.topic,
    after: args.after, limit: args.limit,
  };
  if (page.status !== 'ok') {
    return {
      ...base, status: page.status,
      reason: page.status === 'invalid' ? 'Invalid room or topic.' : 'Bus store is not readable.',
    };
  }
  return {
    ...base, status: 'ok' as const,
    messages: page.messages, returnedMessages: page.messages.length,
    nextCursor: page.nextCursor, skipped: page.skipped ?? null,
    ...(args.matched ? {
      matched: count?.status === 'ok' ? count.matched : null,
      matchedSkipped: count?.status === 'ok' ? count.skipped ?? null : null,
    } : {}),
  };
}

/**
 * Execute one `ashlr_agent_bus_group` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * subscription page — an `invalid`, `unavailable` or `retryable` read
 * keeps its own status and reason rather than an invented empty
 * transcript.
 */
export async function handleAgentBusGroupTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusGroupArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusGroup(parsed);
}
