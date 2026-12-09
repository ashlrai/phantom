/**
 * Comms leader-network MCP adapter: the leader network's durable
 * route/digest routing ledger — `readLeaderNetworkState`, the same
 * bounded anchored read of `<runsDir>/leader/network-state.json` the
 * unified comms inbox's `leader-network` source consumes. That source
 * flattens the ledger into ranked pending items — an unanswered
 * leader-bound request, an unconfirmed reply or away-digest, a request
 * whose inbox-append/bus-mirror/bus-publish leg is unproven — and drops
 * every route that already delivered cleanly, so no surface answers
 * "what did the leader network record across every owner channel, and
 * what is each route's delivery-leg and reply state" in one call: an
 * MCP-connected agent that sent a request to `leader` (or watched an
 * owner message route) could not verify the route's inbox append, bus
 * mirror, bus publish or reply outcome without shelling out to `phm`
 * or reaching for the isolated fleet server, and the completed routes
 * the pending-items slice never lists stayed invisible entirely.
 *
 * Served twice off this one implementation: `fleet_leader_network` on
 * the isolated phantom-fleet server (through the
 * `src/mcp/fleet-leader-network.ts` shim) and
 * `ashlr_comms_leader_network` on the native `phm mcp` gateway
 * (`handleCommsLeaderNetworkTool`), so the two surfaces can never
 * disagree on the argument rule, a filter's meaning, a row's fields or
 * the honest verdicts.
 *
 * `channel` keeps only routes recorded on that one bus channel and
 * `to` keeps only requests addressed to that one routing label — both
 * exact matches under the shared printable-label grammar every bus read
 * applies, never a case-folded or substring match. `job` keeps only
 * requests whose body cites that job id under the shared
 * `busBodyJobIds` rule the read already applied. `since`/`before` keep
 * requests whose `receivedAt` and digests whose `at` land inside one
 * `[since, before)` window — since inclusive, before exclusive — under
 * the shared 15m/2h/1d/epoch-ms/ISO grammar `parseSince` gives every MCP
 * read. `contains` keeps rows whose own displayable text carries the
 * needle as a case-insensitive substring — a request's scrubbed text
 * plus its channel and target label, a digest's channel and covered
 * day, the only fields each row type carries — normalized before the
 * read by the shared `busReadContains` rule so a secret-shaped value
 * stays unfindable. `limit` caps each list independently (1–200) while
 * `matched`/`omitted` report the true filtered totals before and beyond
 * the slice, so a capped read never passes a page off as the whole
 * ledger.
 *
 * The runs root stays server-owned: with no `runsDir` dep the read
 * resolves `ASHLR_RUNS_DIR` then `~/.ashlr-runs` exactly as
 * `readLeaderNetworkState` and `phm comms inbox` resolve it — every key
 * outside the seven view dimensions, caller root, path, cwd or
 * environment override is refused before the read runs. Read-only: the
 * projection is the read's own bounded anchored file read — it takes no
 * writer lock, writes nothing, sends nothing and never calls the
 * network's mutating `pending()`; route keys stay the sha256 digests
 * the writer records (never owner ids), request text is scrubbed
 * channel-relayed content — untrusted data the caller interprets — and
 * routing labels are never authenticated identity. The tool grants no
 * reply, send, pairing, dispatch or delivery authority; a throwing read
 * reports `status: "unavailable"`, never an invented ledger.
 */
import { parseSince } from '../fleet/agent-messages.js';
import { busReadContains } from '../agents/bus-unified.js';
import {
  readLeaderNetworkState,
  type LeaderNetworkDigestFact, type LeaderNetworkRequestFact, type LeaderNetworkStateRead,
} from '../agents/leader-network-read.js';
import { scrubSecrets } from '../util/scrub-secrets.js';

/** The `--limit` bound the read shares with every other bounded comms read: a whole number of 1–3 digits up to 200. */
export const LEADER_NETWORK_MCP_LIMIT_MAX = 200;
/** The absent-`limit` default — a bounded first page; `matched`/`omitted` report the true filtered totals beyond it. */
export const LEADER_NETWORK_MCP_LIMIT_DEFAULT = 100;

const LEADER_NETWORK_KEYS = new Set([
  'channel', 'to', 'job', 'since', 'before', 'contains', 'limit',
]);

/** A routing label under the same printable-ASCII 1–128 grammar every bus read's label filters take. */
const routingLabel = (value: unknown): value is string =>
  typeof value === 'string' && /^[\x21-\x7e]{1,128}$/.test(value);

export interface CommsLeaderNetworkArgs {
  /** Keep only routes recorded on this one bus channel — exact match. */
  channel?: string;
  /** Keep only requests addressed to this one routing label — exact match. */
  to?: string;
  /** Keep only requests whose body cites this job id. */
  job?: string;
  /** Resolved epoch-ms cutoff; requests at/after it and digests at/after it are kept (inclusive). */
  sinceMs?: number;
  /** Resolved epoch-ms cutoff; requests/digests strictly before it are kept (exclusive ceiling). */
  beforeMs?: number;
  /** Normalized case-insensitive substring over each row's displayable text. */
  contains?: string;
  /** Cap each returned list independently; absent reads the default. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Only the
 * seven view dimensions are accepted; any other key — including caller
 * root, path, cwd, runs dir, config or clock — is an argument error
 * rejected before the state file is touched. `channel`/`to`/`job` take
 * the shared printable-label grammar; `since`/`before` take the shared
 * 15m/2h/1d/epoch-ms/ISO grammar and resolve to the `[sinceMs, beforeMs)`
 * window; `contains` takes the shared bounded-needle rule; `limit` is a
 * whole number of 1–200.
 */
export function parseCommsLeaderNetworkArgs(
  args: Record<string, unknown>,
  now: number = Date.now(),
): CommsLeaderNetworkArgs | null {
  if (Object.keys(args).some(key => !LEADER_NETWORK_KEYS.has(key))) return null;
  const out: CommsLeaderNetworkArgs = {};
  for (const key of ['channel', 'to', 'job'] as const) {
    if (args[key] === undefined) continue;
    if (!routingLabel(args[key])) return null;
    out[key] = args[key] as string;
  }
  for (const key of ['since', 'before'] as const) {
    if (args[key] === undefined) continue;
    if (typeof args[key] !== 'string') return null;
    const ms = parseSince(args[key] as string, now);
    if (ms === null || !Number.isSafeInteger(ms) || ms < 0) return null;
    if (key === 'since') out.sinceMs = ms; else out.beforeMs = ms;
  }
  if (args.contains !== undefined) {
    const needle = busReadContains(args.contains);
    if (needle === null) return null;
    if (needle !== undefined) out.contains = needle;
  }
  if (args.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) ||
      args.limit < 1 || args.limit > LEADER_NETWORK_MCP_LIMIT_MAX) return null;
    out.limit = args.limit;
  }
  return out;
}

export interface CommsLeaderNetworkDeps {
  /** Server-resolved runs root — tests inject a fixture dir; absent, the read resolves ASHLR_RUNS_DIR/~/.ashlr-runs exactly as the CLI does. */
  runsDir?: string;
  /** The shared read; tests inject a spy or a bound real read. */
  read?: (options: { runsDir?: string }) => LeaderNetworkStateRead;
}

interface CommsLeaderNetworkMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** One request row: its display text already scrubbed and its route key
 * emitted as the canonical `sha256:<hex>` digest — the only fields the
 * read rewrites. The prefix is what lets the shared output scrubber keep
 * the digest: a bare 64-hex reads as a secret-shaped blob and would
 * redact to `[REDACTED]`, while the labeled form is the same convention
 * `plugins/integrity`, `autofix` and the adapter descriptor already use
 * for known hashes — still a digest, never an owner id. */
export type LeaderNetworkRequestRow = LeaderNetworkRequestFact;

/** One digest row: its key emitted as the canonical `sha256:<hex>` digest for the same reason. */
export type LeaderNetworkDigestRow = LeaderNetworkDigestFact;

/**
 * The leader-network ledger read plus MCP envelope metadata. `requests`
 * and `digests` are the filtered, limit-capped rows newest-first;
 * `matched`/`omitted` report each list's true filtered total before the
 * slice and the rows the slice left out. All four are `null` only when
 * `sourceState` is `unavailable` — an unreadable or unsafe state file
 * is a named unknown, never an invented empty ledger; `missing` is the
 * verified-absent file and reads as honest empty lists with zero counts.
 */
export interface CommsLeaderNetworkResult extends CommsLeaderNetworkMeta {
  sourceState: 'ok' | 'missing' | 'unavailable';
  requests: LeaderNetworkRequestRow[] | null;
  digests: LeaderNetworkDigestRow[] | null;
  matched: { requests: number; digests: number } | null;
  omitted: { requests: number; digests: number } | null;
}

/** The normalized lowercase whitespace-collapsed haystack a `contains` needle is tested against. */
function containsHaystack(parts: readonly (string | null | undefined)[]): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ').toLowerCase().replace(/\s+/g, ' ');
}

function requestMatches(request: LeaderNetworkRequestFact, args: CommsLeaderNetworkArgs): boolean {
  if (args.channel !== undefined && request.channel !== args.channel) return false;
  if (args.to !== undefined && request.to !== args.to) return false;
  if (args.job !== undefined && !request.jobIds.includes(args.job)) return false;
  if (args.sinceMs !== undefined && request.receivedAt < args.sinceMs) return false;
  if (args.beforeMs !== undefined && request.receivedAt >= args.beforeMs) return false;
  if (args.contains !== undefined) {
    const haystack = containsHaystack([request.text === null ? null : scrubSecrets(request.text), request.channel, request.to]);
    if (!haystack.includes(args.contains)) return false;
  }
  return true;
}

function digestMatches(digest: LeaderNetworkDigestFact, args: CommsLeaderNetworkArgs): boolean {
  if (args.channel !== undefined && digest.channel !== args.channel) return false;
  if (args.to !== undefined || args.job !== undefined) return false;
  if (args.sinceMs !== undefined && digest.at < args.sinceMs) return false;
  if (args.beforeMs !== undefined && digest.at >= args.beforeMs) return false;
  if (args.contains !== undefined) {
    const haystack = containsHaystack([digest.channel, digest.day]);
    if (!haystack.includes(args.contains)) return false;
  }
  return true;
}

const byTimeDesc = <T extends { receivedAt?: number; at?: number }>(a: T, b: T): number =>
  (b.receivedAt ?? b.at ?? 0) - (a.receivedAt ?? a.at ?? 0);

/**
 * One leader-network ledger slice through the shared
 * `readLeaderNetworkState` read — the identical bounded anchored
 * projection the unified inbox's `leader-network` source consumes, so
 * the route/digest facts, the missing/unavailable honesty and the
 * server-owned runs root can never diverge between surfaces. Filters
 * narrow each list before the per-list `limit` slice; `matched` reports
 * the true filtered totals and `omitted` the rows the slice left out.
 * Request text is scrubbed before it leaves — the same
 * `scrubSecrets`-then-display rule the unified inbox applies — and a
 * throwing read or state parse degrades to `unavailable`, never an
 * invented empty or complete ledger.
 */
export function readCommsLeaderNetwork(
  args: CommsLeaderNetworkArgs,
  deps: CommsLeaderNetworkDeps = {},
): CommsLeaderNetworkResult {
  const meta: CommsLeaderNetworkMeta = {
    schemaVersion: 1, snapshotKind: 'local-persisted', authority: 'none',
    generatedAt: new Date().toISOString(),
  };
  let state: LeaderNetworkStateRead;
  try {
    state = (deps.read ?? readLeaderNetworkState)(deps.runsDir === undefined ? {} : { runsDir: deps.runsDir });
  } catch {
    return { ...meta, sourceState: 'unavailable', requests: null, digests: null, matched: null, omitted: null };
  }
  if (state.status === 'unavailable') {
    return { ...meta, sourceState: 'unavailable', requests: null, digests: null, matched: null, omitted: null };
  }
  if (state.status === 'missing') {
    return { ...meta, sourceState: 'missing', requests: [], digests: [],
      matched: { requests: 0, digests: 0 }, omitted: { requests: 0, digests: 0 } };
  }
  const limit = args.limit ?? LEADER_NETWORK_MCP_LIMIT_DEFAULT;
  const requests = state.requests
    .filter(request => requestMatches(request, args))
    .sort(byTimeDesc)
    .map(request => ({
      ...request,
      requestId: `sha256:${request.requestId}`,
      text: request.text === null ? null : scrubSecrets(request.text),
    }));
  const digests = state.digests
    .filter(digest => digestMatches(digest, args))
    .sort(byTimeDesc)
    .map(digest => ({ ...digest, key: `sha256:${digest.key}` }));
  const matched = { requests: requests.length, digests: digests.length };
  const shownRequests = requests.slice(0, limit);
  const shownDigests = digests.slice(0, limit);
  return {
    ...meta, sourceState: 'ok',
    requests: shownRequests, digests: shownDigests,
    matched, omitted: { requests: matched.requests - shownRequests.length, digests: matched.digests - shownDigests.length },
  };
}

/**
 * Execute one `ashlr_comms_leader_network` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * leader-network ledger read verbatim — its own `requests`, `digests`,
 * `sourceState`, `matched`/`omitted`, or the fixed `unavailable` verdict
 * a throwing read degrades to, never an invented ledger.
 */
export function handleCommsLeaderNetworkTool(args: Record<string, unknown>): unknown {
  const parsed = parseCommsLeaderNetworkArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsLeaderNetwork(parsed);
}
