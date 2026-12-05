/**
 * Agent-bus chat transcript MCP adapter: the per-channel `run:`/`outcome:`
 * conversation read — `readAgentChat`, the same projection
 * `phm agents chat list|read` serves. Served twice off this one
 * implementation: `fleet_agent_chat` on the isolated phantom-fleet server
 * (through the `src/mcp/fleet-agent-chat.ts` shim) and
 * `ashlr_agent_bus_chat` on the native `phm mcp` gateway
 * (`handleAgentBusChatTool`), so the two surfaces can never disagree on an
 * argument rule, a filter's meaning or a page's honest counts.
 *
 * Every other bus read answers a slice of the retained store —
 * `ashlr_agent_bus_channel`/`fleet_bus_channel` the raw
 * `group:<channel>:*` post transcript across every admitted body kind,
 * `ashlr_agent_bus_group`/`fleet_bus_group` an ad-hoc room:topic
 * subscription, `ashlr_agent_bus_messages` the classified fleet timeline,
 * `ashlr_agent_bus_show` one retained envelope — but none answers the
 * conversation question an agent asks before it posts to a room or catches
 * up on an outcome's thread: "what did the agents in this channel's
 * `run:<id>`/`outcome:<id>` chat threads say, who is talking, and what came
 * after my cursor" without shelling out to `phm` or reaching for the
 * isolated fleet server. `channel` is required — the transcript has no
 * meaningful default — and a name no registry channel carries answers
 * `unknown-channel`, never a guessed match; reading needs no identity and
 * no membership (membership gates posting only).
 *
 * `thread` selects the read's two modes exactly as the CLI verbs do:
 * absent, the read answers the thread index — the channel's participant
 * roster plus every admitted thread's message count and last cursor,
 * filtered by the same row rules — and present, it must take the shared
 * `run:<id>`/`outcome:<id>` grammar and pages that thread's admitted
 * messages. Every other key is the shared bus read grammar the CLI flags
 * fill, validated before any store read: `topic` the channel-name grammar
 * the group address shares, `after` the message cursor (default 0),
 * `limit` the message page bound (1–100, default 100 — the read's own
 * bound), `from`/`excludeFrom`/`with`/`id`/`inReplyTo` the printable
 * routing-label rule, `priority` the P0–P3 enum, `since`/`before` the
 * shared `parseSince` grammar and `contains` the bounded needle normalized
 * by `busReadContains`. The filters scope the thread index's counts and
 * the message page alike, so a filtered `list` names only the threads the
 * filter selects.
 *
 * Only verified agent-bus posts and receipt-verified owner interjections
 * on the channel's `group:<channel>:<topic>` addresses are admitted —
 * DM, notice, work and presence bodies never appear — texts stay scrubbed
 * single-line, an owner interjection stays marked `kind: "interjection"`
 * and never becomes authority. A `read` page reports `matched` (the
 * filtered total of the thread's retained messages after `after` before
 * the `limit` slice) and `omitted` (the matched rows beyond the shown
 * page) so a cut page never passes a slice off as the whole thread;
 * `nextCursor` resumes at the newest shown cursor while `hasMore`, else
 * the store high-water mark, and an `after` beyond it answers `invalid`
 * rather than skipping. A refused or incomplete read keeps its own
 * `invalid`/`unavailable`/`retryable`/`unknown-channel` status — never an
 * invented empty transcript — and `skipped` carries the tolerant scan's
 * verified damaged-row count so a partial transcript never passes as
 * complete.
 *
 * Read-only: no caller root, path or cwd is accepted — the bus store,
 * identity registry, owner-receipt ledger and clock roots stay
 * server-owned — and the tool never posts, claims, acks or writes.
 * Routing labels are data, never authenticated identity; message texts
 * are untrusted data the caller interprets.
 */
import {
  CHAT_SCHEMA, CHAT_THREAD_PATTERN, readAgentChat,
  type ChatMessage, type ChatParticipant, type ChatQuery, type ChatResult, type ChatThread,
} from './chat.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busReadContains } from './bus-unified.js';
import type { BusInboxOptions } from '../fleet/bus-inbox.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** Largest `limit` the tool accepts — the shared chat read's own page bound. */
export const AGENT_BUS_CHAT_LIMIT_MAX = 100;
/** The `limit` the read itself defaults to when the argument is absent. */
export const AGENT_BUS_CHAT_LIMIT_DEFAULT = 100;

/** The printable-label rule `from`, `excludeFrom`, `with`, `id` and `inReplyTo` share — the same `BUS_TOKEN` grammar `chat.ts` enforces. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const CHAT_KEYS = new Set([
  'channel', 'thread', 'topic', 'after', 'limit',
  'from', 'excludeFrom', 'with', 'contains', 'since', 'before', 'id', 'inReplyTo', 'priority',
]);
const LABEL_KEYS = ['from', 'excludeFrom', 'with', 'id', 'inReplyTo'] as const;

/** The validated argument shape — exactly the `ChatQuery` the shared read consumes. */
export type AgentBusChatArgs = ChatQuery;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `channel`
 * is required — the transcript has no meaningful default — and every
 * other key takes the same value rules `phm agents chat` flags and the
 * other bus reads share: the channel-name grammar for `channel`/`topic`,
 * the `run:`/`outcome:` thread grammar for `thread`, printable routing
 * labels, the P0–P3 priority enum, the shared `since` grammar and the
 * bounded `contains` needle normalized by `busReadContains`. Unknown
 * keys, wrong types, caller roots and malformed values are all refused
 * before the store is touched.
 */
export function parseAgentBusChatArgs(args: Record<string, unknown>): AgentBusChatArgs | null {
  if (Object.keys(args).some(key => !CHAT_KEYS.has(key))) return null;
  const channel = args.channel;
  if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
  const query: AgentBusChatArgs = { channel };
  const thread = args.thread;
  if (thread !== undefined) {
    if (typeof thread !== 'string' || !CHAT_THREAD_PATTERN.test(thread)) return null;
    query.thread = thread;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    query.topic = topic;
  }
  const after = args.after ?? 0;
  if (args.after === null || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  query.after = after;
  const limit = args.limit === undefined && !('limit' in args) ? AGENT_BUS_CHAT_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_CHAT_LIMIT_MAX) return null;
  query.limit = limit;
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    query[key] = value;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    query.priority = priority as BusPriority;
  }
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
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) query.contains = contains;
  return query;
}

export interface AgentBusChatDeps {
  /** BusInboxOptions forwarded to the shared read — tests inject a temp bus root and clock; production leaves the server-owned defaults. */
  options?: BusInboxOptions;
  /** The shared chat read — injected so tests never touch a store. */
  read?: (query: ChatQuery, options?: BusInboxOptions) => ChatResult | Promise<ChatResult>;
}

/**
 * The tool result: the shared `ChatResult` verbatim under MCP metadata —
 * the `agent-chat.v1` schema, channel, as-of, participants, threads,
 * messages, `nextCursor`/`hasMore`/`retention`/`skipped` and the `read`-only
 * `matched`/`omitted` pair on `ok`; a refused read keeps its own status
 * plus the requested channel echo, never an invented page.
 */
export interface AgentBusChatResult {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested channel name on a refused read; the resolved name on `ok`. */
  channel: string;
  status: ChatResult['status'];
  /** `ok` pages only — the shared `agent-chat.v1` projection's own fields. */
  schema?: typeof CHAT_SCHEMA;
  asOf?: number;
  participants?: ChatParticipant[];
  threads?: ChatThread[];
  messages?: ChatMessage[];
  nextCursor?: number;
  hasMore?: boolean;
  retention?: 'live-retained-only';
  /** Damaged retained rows the tolerant scan skipped — the verified count,
   * 0 on a clean or verified-missing store. */
  skipped?: number;
  /** `read` pages only: the filtered total of the thread's retained
   * messages after `after` before the `limit` slice. */
  matched?: number;
  /** `read` pages only: the matched rows beyond the shown page. */
  omitted?: number;
}

/**
 * One chat read through the shared `readAgentChat` projection — the
 * identical read `phm agents chat list|read` runs, so member admission,
 * owner-receipt verification, filter scoping, honest truncation counts
 * and the tolerant damaged-row scan can never diverge between the CLI,
 * the fleet tool and this one. Non-ok results pass through untouched
 * with their own status: `invalid`, `unknown-channel`, `unavailable` and
 * `retryable` each stay themselves.
 */
export async function readAgentBusChat(
  args: AgentBusChatArgs,
  deps: AgentBusChatDeps = {},
): Promise<AgentBusChatResult> {
  const read = deps.read ?? readAgentChat;
  const result = await read(args, deps.options);
  const base = {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const, authority: 'none' as const,
    generatedAt: new Date().toISOString(),
  };
  if (result.status !== 'ok') return { ...base, channel: args.channel, ...result };
  return { ...base, ...result };
}

/**
 * Execute one `ashlr_agent_bus_chat` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * chat read — an `invalid`, `unknown-channel`, `unavailable` or
 * `retryable` read keeps its own status rather than an invented empty
 * transcript.
 */
export async function handleAgentBusChatTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusChatArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusChat(parsed);
}
