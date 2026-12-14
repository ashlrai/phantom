/**
 * Agent-bus page MCP adapter: the raw durable bus page — the tolerant
 * `scanBusInboxPage` read `phm comms bus read|watch`, `phm comms bus next`,
 * the verse `/api/verse/agent-bus` page and the isolated fleet server's
 * `fleet_bus_inbox` all serve, projected once here so the two MCP surfaces
 * can never disagree on an argument rule, a filter's meaning or a page's
 * honest coverage.
 *
 * Every other native bus read answers a derived slice of this page —
 * `ashlr_agent_bus_messages` classifies the fleet-wide timeline into
 * one-line summaries, `ashlr_agent_bus_inbox` projects one agent's
 * addressed mail with delivery kinds and hold evidence,
 * `ashlr_agent_bus_show` resolves one retained envelope by id,
 * `ashlr_agent_bus_channel`/`ashlr_agent_bus_group`/
 * `ashlr_agent_bus_thread` slice rooms and reply chains,
 * `ashlr_agent_bus_work_feed` lists announced jobs — but none enumerates
 * the raw retained envelopes themselves: opaque bodies, protocol-v1
 * fields, claim keys and thread labels included. An MCP-connected agent
 * that needed the actual envelope a citation names — a `work.post` body's
 * declared claimKeys, a `worker-handoff` prompt, a notice discriminator
 * the classified projections drop — had to page `after` cursors through
 * `phm comms bus read` in a shell or reach for the isolated fleet server.
 *
 * The read stays what the store proves: `after` is the durable integer
 * cursor (receipts at or below it are already handled), `limit` caps
 * scanned live records BEFORE every filter — an unmatched page still
 * advances `nextCursor` so resuming never replays — and expired records
 * advance it unseen. `to`/`from`/`excludeFrom`/`with` resolve routing
 * labels through the server-owned identity registry under the same
 * `busPageAddressMatchers` rule the CLI and HTTP reads share: a ref
 * naming one registered identity matches every label it answers to, an
 * unresolvable ref or unreadable registry keeps exact-label matching, so
 * unknown identity state never widens a page, and `with` keeps only the
 * `to`↔peer exchange — requiring `to`, the same pairwise refusal
 * `phm comms bus read --with` applies. The remaining filters are the
 * shared `BusPageFilters` set `filterBusInboxPage` applies identically
 * for the CLI, the verse page and this tool: `id`/`inReplyTo` exact
 * matches, `priority` one P0–P3 band, `kind` one protocol-v1 body kind,
 * `topic` a protocol topic name or namespace prefix, `thread` the v2
 * note/context label, `job` one job id, `key` one validated claim key the
 * body's declared claim keys overlap, `repo` one normalized owner/name
 * repo key the body's own repo field or repo-scoped claim keys prove,
 * `bodyKind` the body's own kind
 * discriminator, `result` one `work.result` outcome, `channel` the
 * `group:<channel>:*` address prefix, `groupTopic` the exact topic
 * component of a well-formed group address, `since`/`before` the shared
 * `[since, before)` receipt window and `contains` the bounded
 * case-insensitive needle over each envelope's scrubbed one-line
 * summary. `matched: true` additionally reports the true filtered total
 * across every live retained receipt after `after` through
 * `countBusPageMatches` — the same count walk the addressed inbox reads
 * run — without touching the page or its resume cursor, with
 * `matchedSkipped` carrying the damaged-row coverage that count's own
 * page walk proved (null when unproven).
 *
 * Honesty rules hold end to end: `sourceState` reports `missing` for a
 * verified-absent store, the page's own `ok`/`invalid`/`unavailable`/
 * `retryable`/`full`/`conflict` otherwise — never an invented successful
 * empty page — and `retainedCount`/`liveCount`/`expiredCount`/`skipped`
 * stay null when the strict inspection or tolerant scan cannot prove
 * them, so partial coverage never passes as complete. Envelope `ttl` is
 * the remaining lifetime measured from the original receipt — reading
 * never renews it. Read-only: no caller root, path or cwd is accepted —
 * the bus store and registry roots stay server-owned — and the tool
 * never posts, claims, acks, renews TTL or writes; bodies are untrusted
 * data and routing labels are data, never authenticated identity.
 *
 * Served twice off this one implementation: `fleet_bus_inbox` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-inbox.ts`
 * shim) and `ashlr_agent_bus_page` on the native `phm mcp` gateway
 * (`handleAgentBusPageTool`), so the two surfaces can never disagree.
 */
import {
  BUS_INBOX_MAX_READ, inspectBusInbox, scanBusInboxPage, type BusInboxReceipt,
} from '../fleet/bus-inbox.js';
import {
  BUS_PRIORITIES, validateBusEnvelope, type BusPriority, type BusProtocolKind,
} from '../fleet/bus-envelope.js';
import { BUS_PROTOCOL_KINDS, isTopicPattern } from '../fleet/bus-protocol.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { busReadContains, type UnifiedBusOptions } from './bus-unified.js';
import {
  busPageAddressMatchers, countBusPageMatches, filterBusInboxPage, type BusPageFilters,
} from '../fleet/bus-page-filters.js';
import { parseSince } from '../fleet/agent-messages.js';

/** Largest `limit` the tool accepts — the shared bus page bound the CLI read uses too. */
export const AGENT_BUS_PAGE_READ_MAX = BUS_INBOX_MAX_READ;
export const AGENT_BUS_PAGE_READ_DEFAULT = 50;

/**
 * The `phm comms bus read` filter set resolved for one page — every field
 * narrows the scanned page, none fabricates. The scalar and body fields are
 * the shared `BusPageFilters` the CLI and the verse raw page apply through
 * `filterBusInboxPage`; `excludeFrom` stays an address ref resolved through
 * `busPageAddressMatchers` beside `to`/`from`, so an MCP read, a CLI read
 * and an HTTP read can never disagree about what a filter keeps.
 */
export interface AgentBusPageFilters extends BusPageFilters {
  /** Sender routing label excluded under every label of one registered identity. */
  excludeFrom?: string;
}

export interface AgentBusPageArgs {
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
  filters?: AgentBusPageFilters;
  /** Also report `matched` — the true filtered total across the whole retained
   * store after `after`; the scanned page and `nextCursor` stay unchanged.
   * `matchedSkipped` then carries the damaged-row coverage the count's own
   * page walk proved (null when unproven), beside the page's own `skipped`. */
  matched?: boolean;
}

export interface AgentBusPageDeps {
  inspect?: typeof inspectBusInbox;
  list?: typeof scanBusInboxPage;
  /** Bus store and registry root retarget — the fleet CLI's `--root`
   * spelling; absent keeps the server-owned default root every MCP
   * surface uses, so the two MCP callers can never widen scope. */
  options?: UnifiedBusOptions;
}

/** The durable bus page one call returns — the same shape `fleet_bus_inbox` reports. */
export interface AgentBusPageResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** `missing` is a verified-absent store; otherwise the page's own status — never an invented empty page. */
  sourceState: 'missing' | 'ok' | 'invalid' | 'unavailable' | 'retryable' | 'full' | 'conflict';
  retainedCount: number | null;
  liveCount: number | null;
  expiredCount: number | null;
  after: number;
  limit: number;
  to: string | null;
  from: string | null;
  filters: AgentBusPageFilters | null;
  messages: BusInboxReceipt[] | null;
  returnedMessages: number | null;
  nextCursor: number | null;
  /** Damaged retained rows the tolerant scan proved — null when the page itself could not be read. */
  skipped?: number | null;
  /** The true filtered total after `after` — present only under `matched`, null when unproven. */
  matched?: number | null;
  /** The damaged-row coverage the count's own page walk proved — null when unproven. */
  matchedSkipped?: number | null;
}

const PAGE_KEYS = new Set(['after', 'limit', 'to', 'from', 'with', 'matched',
  'id', 'inReplyTo', 'excludeFrom', 'priority', 'kind', 'topic', 'thread', 'job', 'key', 'repo', 'bodyKind', 'result', 'channel', 'groupTopic', 'since', 'before', 'contains']);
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
export function parseAgentBusPageArgs(args: Record<string, unknown>): AgentBusPageArgs | null {
  const after = args['after'] ?? 0, limit = args['limit'] ?? AGENT_BUS_PAGE_READ_DEFAULT;
  const to = args['to'], from = args['from'], withPeer = args['with'];
  if (Object.keys(args).some(key => !PAGE_KEYS.has(key)) ||
    args['after'] === null || args['limit'] === null ||
    typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 ||
    typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_PAGE_READ_MAX ||
    to !== undefined && !addressLabel(to) || from !== undefined && !addressLabel(from) ||
    // `with` names the peer half of the `to`↔peer exchange; with no `to`
    // anchor there is no exchange for it to bind — the same refusal
    // `fleet bus-follow --with` and `phm comms bus read --with` apply.
    withPeer !== undefined && (!addressLabel(withPeer) || to === undefined)) return null;

  const filters: AgentBusPageFilters = {};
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
  const key = args['key'];
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    filters.key = key;
  }
  // `repo` takes the owner/name slug grammar every other bus read's repo
  // filter shares — `busWorkFeedRepoKey` owns the normalization (a bad slug
  // is an argument error, never a silently widened or emptied page), and
  // the filter stores the lowercase key `busBodyRepoMatch` compares under.
  const repo = args['repo'];
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    filters.repo = normalized;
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
export async function readAgentBusPage(
  input: AgentBusPageArgs,
  deps: AgentBusPageDeps = {},
): Promise<AgentBusPageResult> {
  const inspect = deps.inspect ?? inspectBusInbox, list = deps.list ?? scanBusInboxPage;
  const options = deps.options;
  const inspection = inspect(options);
  const filters = input.filters;
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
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
  const page = list(input.after, input.limit, options);
  if (page.status !== 'ok') {
    return { ...base, sourceState: page.status, messages: null, returnedMessages: null, nextCursor: null,
      ...(input.matched ? { matched: null } : {}) };
  }
  const matchers = busPageAddressMatchers({ to: input.to, from: input.from, excludeFrom: filters?.excludeFrom, with: input.with },
    { root: options?.root });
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
    ? countBusPageMatches(input.after, filters ?? {}, matchers, { list, root: options?.root, now: options?.now })
    : undefined;
  return {
    ...base, sourceState: 'ok' as const, messages,
    returnedMessages: messages.length, nextCursor: page.nextCursor,
    skipped: page.skipped ?? null,
    ...(input.matched ? { matched: count?.status === 'ok' ? count.matched : null,
      matchedSkipped: count?.status === 'ok' ? count.skipped ?? null : null } : {}),
  };
}

/**
 * Execute one `ashlr_agent_bus_page` call on the native gateway. Malformed
 * arguments come back as an `{ error }` refusal payload (the native
 * pipeline flags it `isError`); a well-formed call returns the durable bus
 * page — a `missing`, `unavailable` or `retryable` store keeps its own
 * `sourceState` and null fields rather than an invented empty page.
 */
export async function handleAgentBusPageTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusPageArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusPage(parsed);
}
