/**
 * Durable bus-inbox observation for the isolated fleet MCP server. Reuses the
 * canonical store behind `phm comms bus` — never a second bus — and stays
 * read-only: no TTL renewal, no store creation, no dispatch. Routing labels
 * are data, never authenticated identity; bodies are untrusted.
 */
import {
  BUS_INBOX_MAX_READ, inspectBusInbox, scanBusInboxPage,
} from '../core/fleet/bus-inbox.js';
import { BUS_PRIORITIES, validateBusEnvelope, type BusPriority, type BusProtocolKind } from '../core/fleet/bus-envelope.js';
import { BUS_PROTOCOL_KINDS, isTopicPattern } from '../core/fleet/bus-protocol.js';
import { agentChannelNameSchema } from '../core/agents/bus-identity.js';
import { WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../core/agents/bus-v2-schema.js';
import { busReadContains } from '../core/agents/bus-unified.js';
import { busPageAddressMatchers, countBusPageMatches, filterBusInboxPage, type BusPageFilters } from '../core/fleet/bus-page-filters.js';
import { parseSince } from '../core/fleet/agent-messages.js';

export const MAX_FLEET_BUS_INBOX_READ = BUS_INBOX_MAX_READ;
export const DEFAULT_FLEET_BUS_INBOX_READ = 50;

/**
 * The `phm comms bus read` filter set resolved for one page — every field
 * narrows the scanned page, none fabricates. The scalar and body fields are
 * the shared `BusPageFilters` the CLI and the verse raw page apply through
 * `filterBusInboxPage`; `excludeFrom` stays an address ref resolved through
 * `busPageAddressMatchers` beside `to`/`from`, so an MCP read, a CLI read
 * and an HTTP read can never disagree about what a filter keeps.
 */
export interface FleetBusInboxFilters extends BusPageFilters {
  /** Sender routing label excluded under every label of one registered identity. */
  excludeFrom?: string;
}

export interface FleetBusInboxArgs {
  /** Durable integer cursor; receipts with cursor <= after are skipped. */
  after: number;
  /** Cap on scanned live records, applied before every filter. */
  limit: number;
  /** Recipient routing label; matches any label of the same registered agent identity. */
  to?: string;
  /** Sender routing label; matches any label of the same registered agent identity. */
  from?: string;
  /** Peer routing label in the `to`↔peer exchange; requires `to` — the same
   * pairwise rule `fleet bus-follow --with` and `phm comms bus read --with` apply. */
  with?: string;
  /** Optional read filters — the same dimensions `phm comms bus read` applies. */
  filters?: FleetBusInboxFilters;
  /** Also report `matched` — the true filtered total across the whole retained
   * store after `after`; the scanned page and `nextCursor` stay unchanged.
   * `matchedSkipped` then carries the damaged-row coverage the count's own
   * page walk proved (null when unproven), beside the page's own `skipped`. */
  matched?: boolean;
}

export interface FleetBusInboxDeps {
  inspect?: typeof inspectBusInbox;
  list?: typeof scanBusInboxPage;
}

const INBOX_KEYS = new Set(['after', 'limit', 'to', 'from', 'with', 'matched',
  'id', 'inReplyTo', 'excludeFrom', 'priority', 'kind', 'topic', 'thread', 'job', 'bodyKind', 'result', 'channel', 'groupTopic', 'since', 'before', 'contains']);
/** The printable-label rule `--thread`, `--job` and the address fields share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

/**
 * Routing labels use the bus wire contract: printable ASCII tokens of 1..128
 * characters (the same dummy-envelope check `phm comms bus read` applies). A
 * label that could never appear on the bus is an argument error, not an
 * empty match.
 */
function addressLabel(value: unknown): value is string {
  return typeof value === 'string' && validateBusEnvelope({
    id: value, from: value, to: value, priority: 'P3', ttl: 1, body: null,
  }).ok;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Unknown keys,
 * non-integer cursors, out-of-range limits, malformed labels and malformed
 * filter values are rejected before the store is touched — the same checks
 * `phm comms bus read` runs on its flags.
 */
export function parseFleetBusInboxArgs(args: Record<string, unknown>): FleetBusInboxArgs | null {
  const after = args['after'] ?? 0, limit = args['limit'] ?? DEFAULT_FLEET_BUS_INBOX_READ;
  const to = args['to'], from = args['from'], withPeer = args['with'];
  if (Object.keys(args).some(key => !INBOX_KEYS.has(key)) ||
    args['after'] === null || args['limit'] === null ||
    typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 ||
    typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_FLEET_BUS_INBOX_READ ||
    to !== undefined && !addressLabel(to) || from !== undefined && !addressLabel(from) ||
    // `with` names the peer half of the `to`↔peer exchange; with no `to`
    // anchor there is no exchange for it to bind — the same refusal
    // `fleet bus-follow --with` and `phm comms bus read --with` apply.
    withPeer !== undefined && (!addressLabel(withPeer) || to === undefined)) return null;

  const filters: FleetBusInboxFilters = {};
  for (const key of ['id', 'inReplyTo', 'excludeFrom'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (!addressLabel(value)) return null;
    filters[key] = value;
  }
  const priority = args['priority'];
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    filters.priority = priority as BusPriority;
  }
  const kind = args['kind'];
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !(BUS_PROTOCOL_KINDS as readonly string[]).includes(kind)) return null;
    filters.kind = kind as BusProtocolKind;
  }
  const topic = args['topic'];
  if (topic !== undefined) {
    if (!isTopicPattern(topic)) return null;
    filters.topic = topic;
  }
  for (const key of ['thread', 'job', 'bodyKind'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    filters[key] = value;
  }
  const result = args['result'];
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    filters.result = result as WorkResultOutcome;
  }
  for (const key of ['channel', 'groupTopic'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !agentChannelNameSchema.safeParse(value).success) return null;
    filters[key] = value;
  }
  const since = args['since'];
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters.since = resolved;
  }
  const before = args['before'];
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters.before = resolved;
  }
  const contains = busReadContains(args['contains']);
  if (contains === null) return null;
  if (contains !== undefined) filters.contains = contains;
  const matched = args['matched'];
  if (matched !== undefined && typeof matched !== 'boolean') return null;

  return { after, limit, to: to as string | undefined, from: from as string | undefined,
    ...(withPeer === undefined ? {} : { with: withPeer as string }),
    ...(matched === undefined ? {} : { matched }),
    ...(Object.keys(filters).length === 0 ? {} : { filters }) };
}

/**
 * One durable page after `after`, filtered by routing labels resolved through
 * the agent identity registry beside the bus store: a `to`/`from`/`excludeFrom`
 * naming any label of a registered identity matches every label of that
 * identity, the same read `phm comms bus read|watch` and `bus next` use; an
 * unresolvable label or an unreadable registry keeps exact-label matching, so
 * unknown identity state never widens a page. The limit counts scanned live
 * records before filtering (the CLI's contract), so an unmatched page still
 * advances nextCursor without replay; expired records advance it unseen and
 * never count. `matched` additionally reports the true filtered total across
 * every live retained receipt after `after` — the same count the addressed
 * inbox reads report — without touching the page or its resume cursor, and
 * stays null when the count cannot be proven. `sourceState` stays honest:
 * a verified-missing store surfaces as `missing`, and a store the tolerant
 * page cannot read surfaces the page's own state — never an invented
 * successful empty page. The strict `inspectBusInbox` capacity read does not
 * gate the page: a store whose only damage is retained rows still serves its
 * verified rows with `skipped` reporting the damage and the capacity counts
 * left null (unknown), the same trade the unified inbox's tolerant scan
 * makes. Envelope ttl is the remaining lifetime measured from the original
 * receipt — reading never renews it. The page comes from the tolerant
 * `scanBusInboxPage`: a damaged retained row is skipped and counted in
 * `skipped` rather than failing the whole page the way the strict paged
 * read did, and `skipped` stays null when the page itself could not be
 * read.
 */
export async function readFleetBusInbox(input: FleetBusInboxArgs, deps: FleetBusInboxDeps = {}) {
  const inspect = deps.inspect ?? inspectBusInbox, list = deps.list ?? scanBusInboxPage;
  const inspection = inspect();
  const filters = input.filters;
  const base = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
    retainedCount: inspection.retainedCount,
    liveCount: inspection.liveCount,
    expiredCount: inspection.expiredCount,
    after: input.after, limit: input.limit,
    to: input.to ?? null, from: input.from ?? null,
    filters: filters ?? null,
  };
  if (inspection.source === 'missing') {
    return { ...base, sourceState: 'missing' as const, messages: null, returnedMessages: null, nextCursor: null,
      ...(input.matched ? { matched: null } : {}) };
  }
  const page = list(input.after, input.limit);
  if (page.status !== 'ok') {
    return { ...base, sourceState: page.status, messages: null, returnedMessages: null, nextCursor: null,
      ...(input.matched ? { matched: null } : {}) };
  }
  const matchers = busPageAddressMatchers({ to: input.to, from: input.from, excludeFrom: filters?.excludeFrom, with: input.with });
  const filtered = filterBusInboxPage(page, filters ?? {}, matchers);
  const messages = filtered.status === 'ok' ? filtered.messages : [];
  // `matched` counts every filter-kept live receipt after `after` through the
  // same page walk the addressed inbox reads run; the shown page and its
  // nextCursor are untouched, so resuming never skips an unshown match. A
  // count the store cannot prove reports null — unknown, never an invented 0.
  // `matchedSkipped` is the damaged-row coverage that count's own page walk
  // proved — a separate scan from the shown page's, so it can differ from
  // `skipped` under churn; null when the count cannot prove coverage.
  const count = input.matched
    ? countBusPageMatches(input.after, filters ?? {}, matchers, { list })
    : undefined;
  return {
    ...base, sourceState: 'ok' as const, messages,
    returnedMessages: messages.length, nextCursor: page.nextCursor,
    skipped: page.skipped ?? null,
    ...(input.matched ? { matched: count?.status === 'ok' ? count.matched : null,
      matchedSkipped: count?.status === 'ok' ? count.skipped ?? null : null } : {}),
  };
}
