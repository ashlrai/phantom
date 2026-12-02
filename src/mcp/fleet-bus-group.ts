/**
 * `fleet_bus_group` MCP adapter: one `group:<room>:<topic>` bus subscription —
 * the same `subscribeGroup`/`subscribeGroupExchange` page `phm comms bus group
 * read` serves. `fleet_bus_channel` answers a registry channel's annotated
 * transcript and `fleet_bus_inbox` pages the raw durable store by routing
 * label; neither reads an arbitrary group address's retained page, and the
 * room-exchange `--with` rule — the peer's posts plus replies citing the
 * peer's earlier envelopes anywhere in the scan — has no fleet MCP surface at
 * all. A room need not be a registry channel: ad-hoc `group:<room>:<topic>`
 * traffic reads through the same transport primitive the CLI uses.
 *
 * Every argument validates before any store read and maps onto the same page
 * fields the CLI flags fill, so an MCP client can never disagree with
 * `phm comms bus group read` about what a value means; `room` and `topic`
 * take the room grammar `groupAddress` writes (lowercase namespace
 * components), and `with` names the exchange peer resolved through the same
 * identity registry every bus read's sender filter uses. Read-only: no caller
 * root, path or cwd is accepted — the store and registry roots stay
 * server-owned — and the tool never posts, publishes presence, claims, acks
 * or renews TTL. Routing labels are data, never authenticated identity, and
 * envelope bodies on the returned receipts are untrusted data the caller
 * interprets; an unreadable store stays `unavailable`/`retryable`, never an
 * invented empty page.
 */
import {
  countGroupMatches, groupAddress, subscribeGroup,
} from '../core/fleet/bus-group.js';
import {
  countGroupExchangeMatches, subscribeGroupExchange,
} from '../core/fleet/bus-group-exchange.js';
import {
  BUS_INBOX_MAX_READ, type BusInboxPage, type BusInboxReceipt,
} from '../core/fleet/bus-inbox.js';
import {
  busPageAddressMatchers, busPageRowMatch, type BusPageFilters,
} from '../core/fleet/bus-page-filters.js';
import { BUS_PRIORITIES, type BusPriority, type BusProtocolKind } from '../core/fleet/bus-envelope.js';
import { BUS_PROTOCOL_KINDS } from '../core/fleet/bus-protocol.js';
import { WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { parseSince } from '../core/fleet/agent-messages.js';

/** Largest `limit` the tool accepts — the shared inbox page bound the CLI read uses too. */
export const FLEET_BUS_GROUP_LIMIT_MAX = BUS_INBOX_MAX_READ;
export const FLEET_BUS_GROUP_LIMIT_DEFAULT = 50;

/** The printable-label rule `from`, `excludeFrom`, `with`, `thread`, `job`, `inReplyTo`, `id` and `bodyKind` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const GROUP_KEYS = new Set([
  'room', 'topic', 'after', 'limit', 'matched',
  'from', 'excludeFrom', 'with',
  'id', 'inReplyTo', 'priority', 'kind', 'thread', 'job', 'bodyKind', 'result', 'since', 'before', 'contains',
]);
/** The address refs that resolve through `busPageAddressMatchers` — `with` is the exchange peer, never a pairwise matcher. */
const REF_KEYS = ['from', 'excludeFrom', 'with'] as const;
/** The scalar and body filters `phm comms bus group read` applies — no `to`/`channel`/`groupTopic`/`topic`, the positional room+topic already fixes the address. */
const FILTER_LABEL_KEYS = ['id', 'inReplyTo', 'thread', 'job', 'bodyKind'] as const;

export interface FleetBusGroupArgs {
  /** Group room name — the `group:<room>:<topic>` address's first component. */
  room: string;
  /** Group topic name — the address's second component. */
  topic: string;
  /** Persisted cursor; rows at or below it are already handled. */
  after: number;
  /** Cap on scanned live records before filtering. */
  limit: number;
  /** Also report `matched`/`matchedSkipped` — the true filtered totals the page walk proves. */
  matched: boolean;
  /** Sender ref; matches every label of one registered identity, exact-label fallback when unresolvable. */
  from?: string;
  /** Sender ref to drop under every label of one registered identity. */
  excludeFrom?: string;
  /** Exchange-peer ref; switches the read to the room exchange rule. */
  with?: string;
  /** The scalar and body filters — the same `BusPageFilters` the CLI flags fill. */
  filters: BusPageFilters;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `room` and
 * `topic` are required — the subscription has no meaningful default — and
 * validate together through `groupAddress`, the same grammar `phm comms bus
 * group read` positionals take, so a malformed component is an argument
 * error, never a widened page. Every other key takes the same value rules
 * the CLI flags and the sibling bus reads share: printable routing labels,
 * the P0–P3 priority and protocol-kind enums, the WORK_RESULT_OUTCOMES
 * vocabulary, the shared `since`/`before` grammar and the bounded `contains`
 * needle normalized by `busReadContains`. Unknown keys, wrong types, caller
 * roots and malformed values are all refused before the store is touched.
 */
export function parseFleetBusGroupArgs(args: Record<string, unknown>): FleetBusGroupArgs | null {
  if (Object.keys(args).some(key => !GROUP_KEYS.has(key))) return null;
  const room = args.room, topic = args.topic;
  if (typeof room !== 'string' || typeof topic !== 'string') return null;
  try { groupAddress(room, topic); } catch { return null; }

  const after = args.after ?? 0;
  if (args.after === null || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const limit = args.limit === undefined && !('limit' in args) ? FLEET_BUS_GROUP_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > FLEET_BUS_GROUP_LIMIT_MAX) return null;
  const matched = args.matched === undefined ? false : args.matched;
  if (typeof matched !== 'boolean') return null;

  const refs: Partial<Record<(typeof REF_KEYS)[number], string>> = {};
  for (const key of REF_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    refs[key] = value;
  }

  const filters: BusPageFilters = {};
  for (const key of FILTER_LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    filters[key] = value;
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
    const raw = args[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string') return null;
    const resolved = parseSince(raw);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters[key] = resolved;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) filters.contains = contains;

  return {
    room, topic, after, limit, matched,
    ...(refs.from === undefined ? {} : { from: refs.from }),
    ...(refs.excludeFrom === undefined ? {} : { excludeFrom: refs.excludeFrom }),
    ...(refs.with === undefined ? {} : { with: refs.with }),
    filters,
  };
}

export interface FleetBusGroupDeps {
  subscribe?: typeof subscribeGroup;
  subscribeExchange?: typeof subscribeGroupExchange;
  countMatches?: typeof countGroupMatches;
  countExchangeMatches?: typeof countGroupExchangeMatches;
}

export interface FleetBusGroupResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested room and topic on every read — they compose the `group:<room>:<topic>` address the page covers. */
  room: string;
  topic: string;
  after: number;
  limit: number;
  /** Echo of the resolved exchange peer and sender refs — null when absent, never an invented match. */
  from: string | null;
  excludeFrom: string | null;
  with: string | null;
  /** The scalar and body filters applied — null when none were given. */
  filters: BusPageFilters | null;
  sourceState: BusInboxPage['status'];
  messages: BusInboxReceipt[] | null;
  returnedMessages: number | null;
  nextCursor: number | null;
  /** Damaged retained rows the tolerant scan skipped — null when the page itself could not be read. */
  skipped: number | null;
  /** Present only when `matched` was requested: the true filtered total, or null when the count cannot be proven. */
  matched?: number | null;
  /** The damaged-row coverage the count's own page walk proved — a separate scan from the shown page's. */
  matchedSkipped?: number | null;
}

/**
 * One `group:<room>:<topic>` page through the shared `subscribeGroup` (or
 * `subscribeGroupExchange` when `with` names a peer) transport — the
 * identical read `phm comms bus group read` runs, so the address check,
 * sender matching, filter composition and exchange citation rule can never
 * diverge between the CLI and this tool. The page's own `nextCursor` resumes
 * the scan — filters narrow the shown rows, never the scan — and `matched`
 * reports the true filtered total through the same `countGroupMatches` /
 * `countGroupExchangeMatches` page walk the CLI's `--matched` runs, staying
 * null when the store cannot prove it. Non-ok pages pass through untouched
 * with their own status: `invalid`, `unavailable`, `retryable`, `full` and
 * `conflict` each stay themselves, never an invented empty page.
 */
export async function readFleetBusGroup(
  args: FleetBusGroupArgs,
  deps: FleetBusGroupDeps = {},
): Promise<FleetBusGroupResult> {
  const subscribe = deps.subscribe ?? subscribeGroup;
  const subscribeExchange = deps.subscribeExchange ?? subscribeGroupExchange;
  const countMatches = deps.countMatches ?? countGroupMatches;
  const countExchangeMatches = deps.countExchangeMatches ?? countGroupExchangeMatches;

  const matchers = busPageAddressMatchers({ from: args.from, excludeFrom: args.excludeFrom });
  const filtered = Object.values(args.filters).some(value => value !== undefined) ||
    args.from !== undefined || args.excludeFrom !== undefined;
  const match = filtered
    ? (row: BusInboxReceipt) => busPageRowMatch(row, args.filters, matchers)
    : undefined;

  const page: BusInboxPage = args.with === undefined
    ? subscribe(args.room, args.topic, args.after, args.limit, {}, match)
    : subscribeExchange(args.room, args.topic, args.with, args.after, args.limit, {}, match);

  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
    room: args.room, topic: args.topic, after: args.after, limit: args.limit,
    from: args.from ?? null, excludeFrom: args.excludeFrom ?? null, with: args.with ?? null,
    filters: Object.values(args.filters).some(value => value !== undefined) ? args.filters : null,
  };
  if (page.status !== 'ok') {
    return { ...base, sourceState: page.status, messages: null, returnedMessages: null, nextCursor: null,
      skipped: null,
      ...(args.matched ? { matched: null } : {}) };
  }
  // `matched` counts every filter-kept live receipt after `after` through the
  // same page walk the CLI's `--matched` runs — a separate scan from the shown
  // page, so it reports its own damaged-row coverage in `matchedSkipped`.
  const count = args.matched
    ? (args.with === undefined
        ? countMatches(args.room, args.topic, args.after, match, {})
        : countExchangeMatches(args.room, args.topic, args.with, args.after, match, {}))
    : undefined;
  return {
    ...base, sourceState: 'ok' as const,
    messages: page.messages, returnedMessages: page.messages.length, nextCursor: page.nextCursor,
    skipped: page.skipped ?? null,
    ...(args.matched ? { matched: count?.status === 'ok' ? count.matched : null,
      matchedSkipped: count?.status === 'ok' ? count.skipped ?? null : null } : {}),
  };
}
