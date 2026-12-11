/**
 * Agent-bus stream MCP adapter: the bounded raw bus watch —
 * `followBusStream`, the same streaming projection `phm fleet bus-follow`
 * serves as JSONL and `phm comms bus watch` pages under its own
 * checkpoint loop, collected into one bounded call, projected once here
 * so the MCP surface can never disagree with either CLI stream on an
 * argument rule, a filter's meaning or a watch's honest coverage.
 *
 * Every other native bus read answers a point-in-time slice —
 * `ashlr_agent_bus_page`/`fleet_bus_inbox` page the raw durable store,
 * `ashlr_agent_bus_inbox` projects one agent's addressed mail,
 * `ashlr_agent_bus_follow`/`fleet_agent_follow` watch that addressed
 * inbox for a bounded window, `ashlr_agent_bus_show` resolves one
 * envelope and `ashlr_agent_bus_wakes` lists wake hints — but none
 * watches the raw stream itself: an MCP-connected agent that must block
 * until a specific envelope lands anywhere on the bus — a `work.result`
 * for a job it does not own, a post in a channel it does not belong to,
 * the reply to an id it cited — had to poll `ashlr_agent_bus_page` in a
 * loop, one round trip per interval, or reach for the isolated fleet
 * server. This tool runs the same bounded follower the CLI stream runs —
 * `durationMs` required and capped at 60000 so the watch is never
 * open-ended, `intervalMs` inside the follower's own 100–60000 bound —
 * and returns the retained-envelope records it emitted inside the call:
 * each `{ cursor, receivedAt, envelope }` message record the stream
 * accepted, with `outcome` the follower's own terminal status (`expired`,
 * `replied`, `cancelled`, `source-unavailable`, `output-unavailable`,
 * `invalid`) or `limit` when the 200-record bound stopped collection,
 * `cursor` the safe at-least-once resume point to pass back as `after`,
 * `delivered` the follower's own accepted-message count (it can exceed
 * `records.length` under `limit` — the honest "this many were emitted,
 * this bounded slice is what fits") and `skipped` the damaged retained
 * rows the follower's page scans passed over — absent when no ok page
 * ever verified the store, so a partial watch never passes as complete
 * coverage.
 *
 * Every filter validates before the follower runs and maps onto the same
 * `BusFollowRequest` fields `phm fleet bus-follow` flags and
 * `phm comms bus watch`/`read` share — `to`, `channel`, `groupTopic`,
 * `job`, `key`, `repo`, `from`, `excludeFrom`, `with`, `priority`, `thread`, the
 * `[since, before)` receivedAt window, `contains`, `id`, `inReplyTo`,
 * `kind`, `topic`, `bodyKind` and `result` — resolved once through
 * `validBusFollowRequest`, the stream's own grammar gate, so an MCP
 * client can never disagree with the CLI watches or the page read about
 * what a value means. `untilReply` is the bounded wait-for-reply both raw
 * bus watches share: it requires `inReplyTo`, ends the watch `replied` on
 * the first page that emits a match instead of riding the full
 * `durationMs`, and every other terminal status stays the follower's own.
 * Checkpoint records stay cursor bookkeeping — the `cursor` field already
 * reports them — never payload. Read-only: no caller root, path or cwd is
 * accepted — the bus store and registry roots stay server-owned — and the
 * tool never posts, claims, acks, replies or renews TTL; envelope bodies
 * are untrusted data the caller interprets and routing labels are data,
 * never authenticated identity.
 */
import {
  BUS_FOLLOW_MAX_INTERVAL_MS, BUS_FOLLOW_MIN_INTERVAL_MS,
  followBusStream, validBusFollowRequest,
  type BusFollowRecord, type BusFollowRequest, type BusFollowResult, type BusFollowStatus,
} from '../fleet/bus-follow-stream.js';
import { busReadContains } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';

/** Largest `durationMs` the tool accepts — the same bounded-wait ceiling `ashlr_agent_bus_follow` sets. */
export const AGENT_BUS_STREAM_MAX_MS = 60_000;
/** Largest message-record count one call returns before it reports `limit`. */
export const AGENT_BUS_STREAM_MAX_RECORDS = 200;

const STREAM_KEYS = new Set([
  'after', 'durationMs', 'intervalMs', 'untilReply',
  'to', 'channel', 'groupTopic', 'job', 'key', 'repo', 'from', 'excludeFrom', 'with',
  'priority', 'thread', 'since', 'before', 'contains', 'id', 'inReplyTo',
  'kind', 'topic', 'bodyKind', 'result',
]);
/** The filter fields that carry a printable string the stream's own validator re-checks. */
const STRING_FILTER_KEYS = [
  'to', 'channel', 'groupTopic', 'job', 'key', 'repo', 'from', 'excludeFrom', 'with',
  'priority', 'thread', 'id', 'inReplyTo', 'kind', 'topic', 'bodyKind', 'result',
] as const;

/** The parsed watch request — the `BusFollowRequest` `followBusStream` takes minus `root`, which is never accepted (the store root stays server-owned). */
export type AgentBusStreamArgs = Omit<BusFollowRequest, 'root'>;

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call.
 * `durationMs` is required — the follower's bounded lifetime is mandatory,
 * capped at `AGENT_BUS_STREAM_MAX_MS` — and `after`/`intervalMs` take the
 * stream's own bounds. Every filter takes the same value rule the matching
 * `phm fleet bus-follow` flag and `phm comms bus read|watch`/`next` flag
 * shares: `since`/`before` the shared `15m`/`2h`/`1d`/epoch-ms/ISO grammar
 * resolved once to safe non-negative epoch-ms integers, `contains` the
 * bounded needle `busReadContains` normalizes, and every other field a
 * printable string `validBusFollowRequest` then grammar-checks — the
 * stream's own gate, so label, channel-name, topic-pattern, priority,
 * protocol-kind, result-outcome and the `with`-requires-`to` /
 * `untilReply`-requires-`inReplyTo` rules can never drift from the CLI.
 * Unknown keys, caller roots, wrong types and malformed values are all
 * refused before the store is touched.
 */
export function parseAgentBusStreamArgs(args: Record<string, unknown>): AgentBusStreamArgs | null {
  if (Object.keys(args).some(key => !STREAM_KEYS.has(key))) return null;
  const after = args.after === undefined ? 0 : args.after;
  if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0) return null;
  const durationMs = args.durationMs;
  if (typeof durationMs !== 'number' || !Number.isInteger(durationMs) ||
      durationMs < 1 || durationMs > AGENT_BUS_STREAM_MAX_MS) return null;
  const intervalMs = args.intervalMs;
  if (intervalMs !== undefined &&
      (typeof intervalMs !== 'number' || !Number.isInteger(intervalMs) ||
        intervalMs < BUS_FOLLOW_MIN_INTERVAL_MS || intervalMs > BUS_FOLLOW_MAX_INTERVAL_MS)) return null;
  const untilReply = args.untilReply;
  if (untilReply !== undefined && typeof untilReply !== 'boolean') return null;

  const request: BusFollowRequest = { after, durationMs };
  if (intervalMs !== undefined) request.intervalMs = intervalMs;
  if (untilReply === true) request.untilReply = true;
  // The string filters land on the request verbatim; `validBusFollowRequest`
  // below is the grammar gate every CLI flag already shares, so a value it
  // accepts here is exactly what `phm fleet bus-follow`/`comms bus watch`
  // would keep — never a wider MCP-only reading.
  const writable = request as unknown as Record<string, unknown>;
  for (const key of STRING_FILTER_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    writable[key] = value;
  }
  for (const key of ['since', 'before'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return null;
    const resolved = parseSince(value);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    request[key] = resolved;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) request.contains = contains;
  // The stream's own request validator is the last gate: it re-checks every
  // label grammar, the channel/topic schemas, the enum vocabularies, the
  // since/before/interval bounds and the with→to / untilReply→inReplyTo
  // requirements, so the follower only ever sees a request the CLI could
  // have built.
  if (!validBusFollowRequest(request)) return null;
  return request;
}

export interface AgentBusStreamDeps {
  /** The bounded follower; defaults to `followBusStream`. Injectable for tests. */
  follow?: typeof followBusStream;
}

/** The follower's own terminal vocabulary plus the wrapper-only `limit` record-bound outcome. */
export type AgentBusStreamOutcome = BusFollowStatus | 'limit';

/** One emitted retained-envelope record — the stream's `message` variant, never a checkpoint. */
export type AgentBusStreamRecord = Extract<BusFollowRecord, { type: 'message' }>;

export interface AgentBusStreamReport {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
  /** Terminal outcome: the follower's own status, or `limit` when the record bound stopped collection. */
  outcome: AgentBusStreamOutcome;
  /** Safe at-least-once resume cursor — pass back as `after` to continue without re-emitting. */
  cursor: number;
  /** Message records the follower accepted during the watch — may exceed `records.length` when `outcome` is `limit`. */
  delivered: number;
  /** Wall-clock milliseconds the watch ran. */
  elapsedMs: number;
  /** Damaged retained rows the follower's most recent successful page scan
   * skipped — the same verified count `ashlr_agent_bus_page` reports as
   * `skipped`; absent when no ok page ever ran, so an unverified watch never
   * claims the clean coverage a verified 0 does. */
  skipped?: number;
  /** The emitted retained-envelope records in emission order — `{ cursor, receivedAt, envelope }` each. */
  records: AgentBusStreamRecord[];
  note: string;
}

const NOTE = 'Bounded raw bus watch only: the retained-envelope records followBusStream emitted inside this call, oldest scan order, never a live delivery guarantee. An empty records list means no matching envelope was emitted inside the call, not that the bus is empty; pass cursor back as `after` to resume without re-emitting. skipped is the damaged retained rows the follower\'s page scans passed over — a partial watch never passes as complete coverage, and its absence means no page ever verified the store.';

/**
 * One bounded raw-stream follow at the configured default root. The
 * wrapper owns an AbortController only to stop the follower at the record
 * bound and to forward caller cancellation — the follower's own deadline,
 * interval and cleanup bound every other exit — and collects only
 * `type:'message'` records: checkpoint records are cursor bookkeeping the
 * `cursor` field already reports, never payload. Once the record bound is
 * reached the emit stops storing and aborts the follower, which ends it
 * `cancelled`; the wrapper reports that as `limit`. `delivered` is the
 * follower's own accepted-message count, so under `limit` it can exceed
 * `records.length` — the honest "this many were emitted, this bounded
 * slice is what fits". The result keeps the follower's own terminal
 * status — `expired`, `replied`, `cancelled`, `source-unavailable`,
 * `output-unavailable`, `invalid` — never an invented empty watch.
 */
export async function readAgentBusStream(
  input: AgentBusStreamArgs,
  deps: AgentBusStreamDeps = {},
  signal?: AbortSignal,
): Promise<AgentBusStreamReport> {
  const follow = deps.follow ?? followBusStream;
  const records: AgentBusStreamRecord[] = [];
  const controller = new AbortController();
  let limited = false;
  const onCallerAbort = (): void => { controller.abort(); };
  if (signal !== undefined) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const emit = (record: BusFollowRecord): void => {
    if (record.type !== 'message') return;
    if (records.length < AGENT_BUS_STREAM_MAX_RECORDS) records.push(record);
    if (records.length >= AGENT_BUS_STREAM_MAX_RECORDS) { limited = true; controller.abort(); }
  };
  let result: BusFollowResult;
  try {
    // `root` is pinned to undefined even though the args type omits it: the
    // store root stays server-owned, so a forged caller root can never
    // redirect the read at a store the operator did not configure.
    result = await follow({ ...input, root: undefined }, { emit, signal: controller.signal });
  } finally {
    if (signal !== undefined) signal.removeEventListener('abort', onCallerAbort);
  }
  const outcome: AgentBusStreamOutcome = limited ? 'limit' : result.status;
  return {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
    outcome, cursor: result.cursor,
    delivered: result.delivered, elapsedMs: result.elapsedMs,
    ...(result.skipped === undefined ? {} : { skipped: result.skipped }),
    records, note: NOTE,
  };
}

/**
 * Execute one `ashlr_agent_bus_stream` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call runs the bounded
 * follower and returns its collected watch — every terminal status stays
 * the follower's own `outcome`, never an invented empty watch.
 */
export async function handleAgentBusStreamTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusStreamArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusStream(parsed);
}
