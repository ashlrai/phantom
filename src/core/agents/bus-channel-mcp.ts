/**
 * Agent-bus channel transcript MCP adapter: the registered channel's
 * `group:<channel>:*` read — `readAgentChannel`, the same projection
 * `phm agents bus channel read` serves. Served twice off this one
 * implementation: `fleet_bus_channel` on the isolated phantom-fleet
 * server (through the `src/mcp/fleet-bus-channel.ts` shim) and
 * `ashlr_agent_bus_channel` on the native `phm mcp` gateway
 * (`handleAgentBusChannelTool`), so the two surfaces can never disagree
 * on an argument rule, a filter's meaning or a page's honest counts.
 *
 * Every other native bus read answers a slice —
 * `ashlr_agent_bus_inbox` pages one agent's addressed mail by routing
 * label, `ashlr_agent_bus_group` reads an ad-hoc `group:<room>:<topic>`
 * subscription that need not be registered, `ashlr_agent_bus_presence`
 * folds a room's live heartbeats, `ashlr_agent_bus_channels` lists who
 * may post and `ashlr_agent_bus_show` resolves one retained envelope —
 * but none answers "what did this registered channel say" across every
 * topic under `group:<channel>:*` without shelling out to `phm` or
 * reaching for the isolated fleet server. `channel` is required — the
 * transcript has no meaningful default — and a name no registry channel
 * carries answers `unknown-channel`, never a guessed match; reading
 * needs no identity and no membership (membership gates posting only).
 *
 * Every filter validates before any store read and maps onto the same
 * page fields the CLI flags fill, so an MCP client can never disagree
 * with the CLI about what a value means: `channel` and `topic` take the
 * channel-name grammar the group address shares, the label keys take
 * the printable routing-label rule, `priority` the P0–P3 enum, `result`
 * the WORK_RESULT_OUTCOMES vocabulary, `since`/`before` the shared
 * `parseSince` grammar and `contains` the bounded needle normalized by
 * `busReadContains`. `after` resumes the shared durable cursor (default
 * 0) and `limit` caps returned rows after filtering (1–100, default
 * 50); filters narrow the shown rows, never the scan, so `nextCursor`
 * still advances past an unmatched page — keep reading until it stops
 * advancing. `matched` additionally reports the true filtered total
 * across the whole retained store plus `omitted`, the matched posts
 * beyond the shown page, without touching the page or its resume cursor
 * — the same pure-addition contract `comms bus read --matched` and
 * `fleet_bus_inbox`'s `matched` keep. `group.presence` heartbeats are
 * excluded by the projection itself — they are expiring observations
 * with their own read (`ashlr_agent_bus_presence`), not transcript
 * rows. `deps.options` retargets the bus store and identity-registry
 * roots the fleet CLI's `--root <absolute>` spelling passes — the two
 * MCP callers pass nothing and keep their server-owned roots.
 *
 * Read-only: no caller root, path or cwd is accepted — the store,
 * registry, hold table and feed roots stay server-owned — and the tool
 * never posts, claims, acks, heartbeats or renews TTL. Routing labels
 * are data, never authenticated identity; envelope bodies on the
 * returned posts are untrusted data the caller interprets; an
 * unreadable store or registry stays `unavailable`/`retryable` while
 * `held`/`job` stay null or unknown — never an empty transcript or
 * proven-free work passed off as history.
 */
import {
  busPageResumeCursor, busReadContains, readAgentChannel,
  type ChannelReadMessage, type ChannelReadPage, type UnifiedBusOptions,
} from './bus-unified.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey, repoSlugSchema, type WorkResultOutcome } from './bus-v2-schema.js';
import { BUS_INBOX_MAX_READ } from '../fleet/bus-inbox.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** Largest `limit` the tool accepts — the shared inbox page bound the CLI read uses too. */
export const AGENT_BUS_CHANNEL_LIMIT_MAX = BUS_INBOX_MAX_READ;
export const AGENT_BUS_CHANNEL_LIMIT_DEFAULT = 50;

/** The printable-label rule `from`, `excludeFrom`, `with`, `thread`, `job`, `inReplyTo`, `id` and `bodyKind` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const CHANNEL_KEYS = new Set([
  'channel', 'topic', 'after', 'limit', 'matched',
  'from', 'excludeFrom', 'with', 'thread', 'priority', 'job', 'since', 'before', 'contains', 'inReplyTo', 'id', 'bodyKind', 'result', 'key', 'repo',
]);
const LABEL_KEYS = ['from', 'excludeFrom', 'with', 'thread', 'job', 'inReplyTo', 'id', 'bodyKind'] as const;

/** The `readAgentChannel` page fields the MCP arguments fill — `after`, `limit` and `matched` ride beside them. */
export interface AgentBusChannelFilters {
  topic?: string;
  from?: string;
  excludeFrom?: string;
  with?: string;
  thread?: string;
  priority?: BusPriority;
  job?: string;
  since?: number;
  before?: number;
  contains?: string;
  inReplyTo?: string;
  id?: string;
  bodyKind?: string;
  result?: WorkResultOutcome;
  /** One validated v2 claim key; keeps posts whose body declares a claim
   * key overlapping it — the same `busBodyClaimKeyMatch`/`claimKeysOverlap`
   * verdict `comms bus group read --key`, `comms bus read|watch --key`,
   * `work statuses --key` and `fleet_bus_inbox`'s `key` apply. */
  key?: string;
  /** One `owner/name` repo slug; keeps posts whose body provably scopes
   * to it — the same `busBodyRepoMatch` verdict `agents bus inbox
   * --repo` and `work feed --repo` apply (a `work.post` body's own
   * `repo` slug equal case-insensitively, or any claim key the body
   * declares repo-scoped to it; `queue:` keys name no repo and never
   * match). */
  repo?: string;
}

export interface AgentBusChannelArgs {
  /** Registry channel name — the `group:<channel>:*` room the transcript covers. */
  channel: string;
  /** Persisted cursor; rows at or below it are already handled. */
  after: number;
  /** Cap on returned rows after filtering. */
  limit: number;
  /** Also report `matched`, the true filtered total across the whole retained store. */
  matched: boolean;
  filters: AgentBusChannelFilters;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `channel`
 * is required — the transcript has no meaningful default — and every other
 * key takes the same value rules `phm agents bus channel read` flags and
 * the other bus reads share: the channel-name grammar for `channel`/`topic`
 * (the group address's own namespace rule), printable routing labels
 * (`id` the exact-envelope match),
 * the P0–P3 priority enum, the shared `since` grammar, the bounded
 * `contains` needle normalized by `busReadContains` and the v2
 * claim-key grammar `parseClaimKey` owns for `key` (wider than the
 * printable label bound — path globs carry `*`/`?`/spaces). Unknown
 * keys, wrong types, caller roots and malformed values are all refused
 * before the store is touched.
 */
export function parseAgentBusChannelArgs(args: Record<string, unknown>): AgentBusChannelArgs | null {
  if (Object.keys(args).some(key => !CHANNEL_KEYS.has(key))) return null;
  const channel = args.channel;
  if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
  const topic = args.topic;
  if (topic !== undefined && (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success)) {
    return null;
  }
  const after = args.after ?? 0;
  if (args.after === null || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const limit = args.limit === undefined && !('limit' in args) ? AGENT_BUS_CHANNEL_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_CHANNEL_LIMIT_MAX) return null;
  const matched = args.matched === undefined ? false : args.matched;
  if (typeof matched !== 'boolean') return null;

  const filters: AgentBusChannelFilters = {};
  if (topic !== undefined) filters.topic = topic;
  for (const key of LABEL_KEYS) {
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
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    filters.result = result as WorkResultOutcome;
  }
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    filters.key = key;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string' || !repoSlugSchema.safeParse(repo).success) return null;
    filters.repo = repo;
  }
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    filters.before = resolved;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) filters.contains = contains;

  return { channel, after, limit, matched, filters };
}

export interface AgentBusChannelDeps {
  read?: typeof readAgentChannel;
  /** Bus store and registry root retarget — the fleet CLI's `--root`
   * spelling; absent keeps the server-owned default root every MCP
   * surface uses, so the two MCP callers can never widen scope. */
  options?: UnifiedBusOptions;
}

export interface AgentBusChannelResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested channel name on a refused read; the resolved name on `ok`. */
  channel: string;
  status: ChannelReadPage['status'];
  reason?: string;
  messages?: ChannelReadMessage[];
  nextCursor?: number;
  matched?: number;
  /** The matched posts beyond the shown page — present only alongside `matched`. */
  omitted?: number;
  /** Damaged retained rows the tolerant scan skipped while reading — the
   * same coverage qualifier the core page carries. */
  skipped?: number;
}

/**
 * One channel transcript page through the shared `readAgentChannel`
 * projection — the identical read `phm agents bus channel read` runs, so
 * presence-heartbeat exclusion, topic derivation, sender matching, hold
 * evidence and job annotations can never diverge between the CLI, the
 * fleet tool and this one. Non-ok pages pass through untouched with their
 * own status and reason: `invalid`, `unknown-channel`, `unavailable` and
 * `retryable` each stay themselves, never an invented empty transcript,
 * and `ok` keeps `nextCursor` for resuming plus `matched` only when the
 * read asked for the whole-store count. `nextCursor` is the same honest
 * resume point `phm agents bus channel read` reports — under `matched`
 * the core page's cursor is the store's end, so the adapter reports the
 * newest shown row's cursor instead, or a client resuming there would
 * skip every unshown match. `deps.options` retargets the bus store and
 * identity-registry roots the fleet CLI's `--root <absolute>` spelling
 * passes through; the two MCP callers pass nothing and keep their
 * server-owned roots.
 */
export async function readAgentBusChannel(
  args: AgentBusChannelArgs,
  deps: AgentBusChannelDeps = {},
): Promise<AgentBusChannelResult> {
  const read = deps.read ?? readAgentChannel;
  const page: ChannelReadPage = read(args.channel, {
    after: args.after, limit: args.limit, matched: args.matched, ...args.filters,
  }, deps.options);
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
  };
  if (page.status !== 'ok') {
    return { ...base, channel: args.channel, status: page.status, reason: page.reason };
  }
  return {
    ...base, channel: page.channel, status: 'ok' as const,
    messages: page.messages, nextCursor: busPageResumeCursor(page),
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(page.skipped === undefined ? {} : { skipped: page.skipped }),
  };
}

/**
 * Execute one `ashlr_agent_bus_channel` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * channel transcript page — an `invalid`, `unknown-channel`,
 * `unavailable` or `retryable` read keeps its own status and reason
 * rather than an invented empty transcript.
 */
export async function handleAgentBusChannelTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusChannelArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusChannel(parsed);
}
