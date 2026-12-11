/**
 * Agent-bus follow MCP adapter: the bounded addressed-inbox watch —
 * `followAgentBus`, the same streaming projection `phm agents bus follow`
 * serves as JSONL, collected into one bounded call, projected once here so
 * the two MCP surfaces can never disagree on an argument rule, a filter's
 * meaning or a watch's honest coverage.
 *
 * Every other native bus read answers a point-in-time slice —
 * `ashlr_agent_bus_inbox` pages one agent's addressed mail,
 * `ashlr_agent_bus_work` carries one agent's pending digest,
 * `ashlr_agent_bus_page` pages the raw durable store and
 * `ashlr_agent_bus_show` resolves one envelope — but none waits: an
 * MCP-connected agent that posted a request and must block until the
 * reply or the claimable assignment lands had to poll
 * `ashlr_agent_bus_inbox` in a loop, one round trip per interval, or
 * reach for the isolated fleet server's `fleet_agent_follow`. This tool
 * runs the same bounded follower the CLI stream runs — `agent` required
 * under the printable-label rule every bus read shares, `durationMs`
 * required and capped at 60000 so the watch is never open-ended,
 * `intervalMs` inside the follower's own 100–60000 bound — and returns
 * the message records it emitted inside the call: the `readAgentInbox`
 * projection plus its scrubbed one-line `summary`, delivery kind,
 * resolved sender and the live `held`/`holder`/`job` evidence — with
 * `outcome` the follower's own terminal status (`expired`, `replied`,
 * `cancelled`,
 * `source-unavailable`, `output-unavailable`, `invalid`,
 * `unknown-agent`) or `limit` when the 200-record bound stopped
 * collection, `cursor` the safe at-least-once resume point to pass back
 * as `after`, `delivered` the follower's own accepted-message count (it
 * can exceed `records.length` under `limit` — the honest "this many were
 * emitted, this bounded slice is what fits") and `skipped` the damaged
 * retained rows the follower's page scans passed over — absent when no
 * ok page ever verified the store, so a partial watch never passes as
 * complete coverage.
 *
 * Every filter validates before the follower runs and maps onto the same
 * page fields `ashlr_agent_bus_inbox` fills — `thread`, `from`,
 * `excludeFrom`, `with`, `priority`, `kind`, `job`, the `[since, before)`
 * receivedAt window, `channel`, `topic`, `contains`, `inReplyTo`, `id`,
 * `bodyKind`, `result`, `key` and `repo` — the shared `AgentBusInboxFilters` vocabulary,
 * so an MCP client can never disagree with the CLI or the page read
 * about what a value means. `untilReply` is the one non-filter key — the
 * bounded wait-for-reply `phm agents bus follow --until-reply` and the raw
 * bus watches share: it requires `inReplyTo`, ends the watch `replied` on
 * the first page that emits a match instead of riding the full
 * `durationMs`, and every other terminal status stays the follower's own. Checkpoint records stay cursor bookkeeping —
 * the `cursor` field already reports them — never payload. Read-only: no
 * caller root, path or cwd is accepted — the store, registry, hold table
 * and feed roots stay server-owned — and the tool never claims, acks,
 * replies, posts or renews TTL; envelope bodies are untrusted data the
 * caller interprets and routing labels are data, never authenticated
 * identity.
 *
 * Served twice off this one implementation: `fleet_agent_follow` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-agent-follow.ts`
 * shim) and `ashlr_agent_bus_follow` on the native `phm mcp` gateway
 * (`handleAgentBusFollowTool`), so the two surfaces can never disagree.
 */
import {
  followAgentBus,
  type AgentBusFollowMessage, type AgentBusFollowRecord, type AgentBusFollowRequest,
  type AgentBusFollowResult, type AgentBusFollowStatus,
} from './bus-follow.js';
import { BUS_FOLLOW_MAX_INTERVAL_MS, BUS_FOLLOW_MIN_INTERVAL_MS } from '../fleet/bus-follow-stream.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { WORK_RESULT_OUTCOMES, parseClaimKey, type WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { INBOX_KINDS, busReadContains, type InboxKind } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';
import type { AgentBusInboxFilters } from './bus-inbox-mcp.js';

/** Largest `durationMs` the tool accepts — the MCP bounded-wait ceiling `fleet_reset_follow` sets too. */
export const AGENT_BUS_FOLLOW_MAX_MS = 60_000;
/** Largest message-record count one call returns before it reports `limit`. */
export const AGENT_BUS_FOLLOW_MAX_RECORDS = 200;

/** The printable-label rule `agent`, `thread`, `from`, `excludeFrom`, `with`, `job`, `inReplyTo`, `id` and `bodyKind` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const FOLLOW_KEYS = new Set([
  'agent', 'after', 'durationMs', 'intervalMs', 'untilReply',
  'thread', 'from', 'excludeFrom', 'with', 'priority', 'kind', 'job', 'since', 'before', 'channel', 'topic', 'contains', 'inReplyTo', 'id', 'bodyKind', 'result', 'key', 'repo',
]);
const LABEL_KEYS = ['thread', 'from', 'excludeFrom', 'with', 'job', 'inReplyTo', 'id', 'bodyKind'] as const;

export interface AgentBusFollowArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — resolved through the server-side registry. */
  agent: string;
  /** Resume cursor: only rows scanned after it emit. Default 0 replays retained mail. */
  after: number;
  /** Bounded watch lifetime in milliseconds — required, 1..AGENT_BUS_FOLLOW_MAX_MS. */
  durationMs: number;
  /** Poll interval in milliseconds; the follower's own 100..60000 bound applies when omitted. */
  intervalMs?: number;
  /** Bounded wait-for-reply: ends the watch `replied` on the first page that emits a match — requires `inReplyTo`, the same rule `phm agents bus follow --until-reply` and the raw bus watches apply. */
  untilReply?: boolean;
  /** The same page filters `ashlr_agent_bus_inbox` takes — the shared `AgentBusInboxFilters` vocabulary. */
  filters: AgentBusInboxFilters;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * and `durationMs` are required — the addressed watch has no meaningful
 * default agent and the follower's bounded lifetime is mandatory — and
 * every other key takes the same value rules `phm agents bus follow`
 * flags, `ashlr_agent_bus_inbox` and the other bus reads share: printable
 * routing labels, the P0–P3 priority enum, the four delivery kinds, the
 * channel-name schema, the shared `since` grammar, the bounded `contains`
 * needle normalized by `busReadContains`, the v2 claim-key grammar `key`
 * validates through `parseClaimKey` and the follower's own
 * interval bounds. Unknown keys, wrong types, caller roots and malformed
 * values are all refused before the store is touched.
 */
export function parseAgentBusFollowArgs(args: Record<string, unknown>): AgentBusFollowArgs | null {
  if (Object.keys(args).some(key => !FOLLOW_KEYS.has(key))) return null;
  const agent = args.agent;
  if (typeof agent !== 'string' || !BUS_LABEL.test(agent)) return null;
  const after = args.after ?? 0;
  if (args.after === null || typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const durationMs = args.durationMs;
  if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) || durationMs < 1 || durationMs > AGENT_BUS_FOLLOW_MAX_MS) return null;
  const intervalMs = args.intervalMs;
  if (intervalMs !== undefined &&
      (typeof intervalMs !== 'number' || !Number.isInteger(intervalMs) ||
        intervalMs < BUS_FOLLOW_MIN_INTERVAL_MS || intervalMs > BUS_FOLLOW_MAX_INTERVAL_MS)) return null;

  const filters: AgentBusInboxFilters = {};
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
  const kind = args.kind;
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !(INBOX_KINDS as readonly string[]).includes(kind)) return null;
    filters.kind = kind as InboxKind;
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
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    filters.repo = normalized;
  }
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    filters.channel = channel;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    filters.topic = topic;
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
  const untilReply = args.untilReply;
  if (untilReply !== undefined && typeof untilReply !== 'boolean') return null;
  // --until-reply only means something scoped to the awaited reply's
  // citation — the same inReplyTo requirement the CLI flag and both raw
  // bus watches enforce before any store is touched.
  if (untilReply === true && filters.inReplyTo === undefined) return null;

  return {
    agent, after, durationMs,
    ...(intervalMs === undefined ? {} : { intervalMs: intervalMs as number }),
    ...(untilReply === true ? { untilReply: true } : {}),
    filters,
  };
}

export interface AgentBusFollowDeps {
  /** The bounded follower; defaults to `followAgentBus`. Injectable for tests. */
  follow?: typeof followAgentBus;
}

/** The follower's own terminal vocabulary plus the wrapper-only `limit` record-bound outcome. */
export type AgentBusFollowOutcome = AgentBusFollowStatus | 'limit';

export interface AgentBusFollowReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** The requested ref the watch ran under — a handle, `agent:<handle>`, stable id or alias. */
  agent: string;
  /** Terminal outcome: the follower's own status, or `limit` when the record bound stopped collection. */
  outcome: AgentBusFollowOutcome;
  /** Safe at-least-once resume cursor — pass back as `after` to continue without re-emitting. */
  cursor: number;
  /** Message records the follower accepted during the watch — may exceed `records.length` when `outcome` is `limit`. */
  delivered: number;
  /** Wall-clock milliseconds the watch ran. */
  elapsedMs: number;
  /** Damaged retained rows the follower's most recent successful page scan
   * skipped — the same verified count `ashlr_agent_bus_inbox` reports as
   * `skipped`; absent when no ok page ever ran, so an unverified watch never
   * claims the clean coverage a verified 0 does. */
  skipped?: number;
  /** The emitted message records in emission order — the `readAgentInbox` projection plus its scrubbed summary. */
  records: AgentBusFollowMessage[];
  note: string;
}

const NOTE = 'Bounded addressed-inbox watch only: the message records followAgentBus emitted inside this call, oldest scan order, never a live delivery guarantee or a proven-free/held verdict beyond each record\'s own held/job evidence. An empty records list means no matching mail was emitted inside the call, not that the inbox is empty; pass cursor back as `after` to resume without re-emitting. skipped is the damaged retained rows the follower\'s page scans passed over — a partial watch never passes as complete coverage, and its absence means no page ever verified the store.';

/**
 * One bounded follow at the configured default root. The wrapper owns an
 * AbortController only to stop the follower at the record bound and to
 * forward caller cancellation — the follower's own deadline, interval and
 * cleanup bound every other exit — and collects only `type:'message'`
 * records: checkpoint records are cursor bookkeeping the `cursor` field
 * already reports, never payload. Once the record bound is reached the
 * emit stops storing and aborts the follower, which ends it `cancelled`;
 * the wrapper reports that as `limit`. `delivered` is the follower's own
 * accepted-message count, so under `limit` it can exceed `records.length`
 * — the honest "this many were emitted, this bounded slice is what fits".
 * The result keeps the follower's own terminal status — `expired`,
 * `replied`, `cancelled`, `source-unavailable`, `output-unavailable`,
 * `invalid`, `unknown-agent` — never an invented empty watch.
 */
export async function readAgentBusFollow(
  input: AgentBusFollowArgs,
  deps: AgentBusFollowDeps = {},
  signal?: AbortSignal,
): Promise<AgentBusFollowReport> {
  const follow = deps.follow ?? followAgentBus;
  const records: AgentBusFollowMessage[] = [];
  const controller = new AbortController();
  let limited = false;
  const onCallerAbort = (): void => { controller.abort(); };
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const emit = (record: AgentBusFollowRecord): void => {
    if (record.type !== 'message') return;
    if (records.length < AGENT_BUS_FOLLOW_MAX_RECORDS) records.push(record);
    if (records.length >= AGENT_BUS_FOLLOW_MAX_RECORDS) { limited = true; controller.abort(); }
  };
  const request: AgentBusFollowRequest = {
    agent: input.agent, after: input.after, durationMs: input.durationMs,
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    ...(input.untilReply === true ? { untilReply: true } : {}),
    ...input.filters,
  };
  let result: AgentBusFollowResult;
  try {
    result = await follow(request, {}, { emit, signal: controller.signal });
  } finally {
    if (signal !== undefined) signal.removeEventListener('abort', onCallerAbort);
  }
  const outcome: AgentBusFollowOutcome = limited ? 'limit' : result.status;
  return {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
    agent: input.agent, outcome, cursor: result.cursor,
    delivered: result.delivered, elapsedMs: result.elapsedMs,
    ...(result.skipped === undefined ? {} : { skipped: result.skipped }),
    records, note: NOTE,
  };
}

/**
 * Execute one `ashlr_agent_bus_follow` call on the native gateway. Malformed
 * arguments come back as an `{ error }` refusal payload (the native
 * pipeline flags it `isError`); a well-formed call runs the bounded
 * follower and returns its collected watch — `unknown-agent`,
 * `source-unavailable` and every other terminal status stay the
 * follower's own `outcome`, never an invented empty watch.
 */
export async function handleAgentBusFollowTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusFollowArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusFollow(parsed);
}
