/**
 * Agent-bus dead-letters MCP adapter: the transport dead-letter sink's
 * retained delivery-failure reports — `readBusDeadLetters`, the same read
 * `phm agents bus dead-letters` serves. `fleet_bus_status` reports only the
 * pending count by recorded reason and `fleet_comms_inbox` itemizes letters
 * as `bus-dead-letter` items inside its capped mixed page; this tool answers
 * "which sends provably never landed, fleet-wide, and why" with the report's
 * own filter set — the classified `reason`, the ORIGINAL envelope's
 * sender/recipient labels, the `to`↔`with` exchange pairwise, channel/topic,
 * kind, priority, the retained body's job citation, claim-key overlap,
 * thread label, reply citation, result outcome and repo scope and the
 * receipt window —
 * none of which the raw
 * `fleet_bus_inbox` page or the status probe computes, and
 * `fleet_agent_work`'s deadLetters section narrows to one agent's
 * addressed mail only.
 *
 * Served twice off this one implementation: `fleet_bus_dead_letters` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-dead-letters.ts`
 * shim) and `ashlr_agent_bus_dead_letters` on the native `phm mcp` gateway
 * (`handleAgentBusDeadLettersTool`), so the two surfaces can never disagree
 * on an argument rule, a filter's meaning or a page's honest counts. Every
 * other bus read cites the ids dead letters carry — `originalId` values are
 * exactly what `ashlr_agent_bus_show` resolves — and without this tool an
 * MCP-connected agent on the native gateway could list the mail and resolve
 * the citations but had to shell out to `phm` to see which sends provably
 * never landed.
 *
 * Every filter validates before any store read and maps onto the same
 * `BusDeadLettersOptions` fields the CLI flags fill, so an MCP client can
 * never disagree with the CLI about what a value means; `from`, `excludeFrom`,
 * `to` and `with` resolve through the server-owned identity registry under the
 * same fleet root the read derives, `with` additionally requires `to` — the
 * same pairing the CLI's invalid result and every sibling `--with` read
 * enforce — `channel`/`topic` take the channel-name grammar and match on the
 * ORIGINAL recipient's `group:<room>:<topic>` address — never the letter's
 * own `bus.dead-letter` sink address.
 * Read-only: no caller root, path or cwd is accepted — the bus store and
 * registry roots stay server-owned — and the tool never claims, acks,
 * replies, posts, retries or sends. Routing labels are data, never
 * authenticated identity; a missing store is a verified-empty sink while an
 * unreadable or mid-scan store stays `unavailable`/`retryable` — never an
 * invented empty list — `matched` is always the true filtered total and
 * `omitted` the filtered rows beyond the returned page.
 */
import { agentChannelNameSchema } from './bus-identity.js';
import { busReadContains } from './bus-unified.js';
import { BUS_DEAD_LETTER_REASONS, type BusDeadLetterReason } from './bus-dead-letter.js';
import {
  BUS_DEAD_LETTERS_LIMIT_MAX, readBusDeadLetters,
  type BusDeadLettersOptions, type BusDeadLettersResult,
} from './bus-dead-letters.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { parseSince } from '../fleet/agent-messages.js';

/** Largest `limit` the tool accepts — the same bound `phm agents bus dead-letters --limit` keeps. */
export const AGENT_BUS_DEAD_LETTERS_LIMIT_MAX = BUS_DEAD_LETTERS_LIMIT_MAX;
export const AGENT_BUS_DEAD_LETTERS_LIMIT_DEFAULT = 50;

/** The printable-label rule `id`, `from`, `excludeFrom`, `to`, `with`, `bodyKind`, `job`, `thread` and `inReplyTo` share. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const DEAD_LETTER_KEYS = new Set([
  'limit', 'since', 'before', 'contains', 'priority', 'id', 'reason',
  'from', 'excludeFrom', 'to', 'with', 'channel', 'topic', 'bodyKind', 'job', 'key',
  'thread', 'inReplyTo', 'result', 'repo',
]);
const LABEL_KEYS = ['id', 'from', 'excludeFrom', 'to', 'with', 'bodyKind', 'job', 'thread', 'inReplyTo'] as const;

/** The `readBusDeadLetters` option fields the MCP arguments fill. */
export interface AgentBusDeadLettersFilters {
  since?: number;
  before?: number;
  contains?: string;
  priority?: BusPriority;
  id?: string;
  reason?: BusDeadLetterReason;
  from?: string;
  excludeFrom?: string;
  to?: string;
  with?: string;
  channel?: string;
  topic?: string;
  bodyKind?: string;
  job?: string;
  key?: string;
  thread?: string;
  inReplyTo?: string;
  result?: WorkResultOutcome;
  /** Keep only letters whose retained ORIGINAL body provably scopes to this `owner/name` repo — the normalized lowercase key `busWorkFeedRepoKey` returns. */
  repo?: string;
}

export interface AgentBusDeadLettersArgs {
  /** Cap on returned letters after filtering; `matched` still reports the true total and `omitted` the rows beyond the page. */
  limit: number;
  filters: AgentBusDeadLettersFilters;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. Every key is
 * optional — the fleet-wide read has no required narrowing — and each takes
 * the same value rules `phm agents bus dead-letters` flags and the other bus
 * reads share: printable routing labels, the P0–P3 priority enum, the closed
 * dead-letter reason set, the channel-name grammar for `channel`/`topic`,
 * the shared `since`/`before` grammar, the bounded `contains` needle
 * normalized by `busReadContains` and the `owner/name` repo slug `repo`
 * normalizes through `busWorkFeedRepoKey`. Unknown keys, caller roots,
 * paths, working directories and malformed values are all refused before
 * the store is touched.
 */
export function parseAgentBusDeadLettersArgs(args: Record<string, unknown>): AgentBusDeadLettersArgs | null {
  if (Object.keys(args).some(key => !DEAD_LETTER_KEYS.has(key))) return null;
  const limit = args.limit === undefined && !('limit' in args) ? AGENT_BUS_DEAD_LETTERS_LIMIT_DEFAULT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > AGENT_BUS_DEAD_LETTERS_LIMIT_MAX) {
    return null;
  }

  const filters: AgentBusDeadLettersFilters = {};
  for (const key of LABEL_KEYS) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
    filters[key] = value;
  }
  // `with` binds the `to` ref into the pairwise exchange — with no
  // addressed agent there is no exchange for the peer to pair with, the
  // same refusal `readBusDeadLetters` returns `invalid` for on the CLI
  // path and every sibling `--with` read applies.
  if (filters.with !== undefined && filters.to === undefined) return null;
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    filters.priority = priority as BusPriority;
  }
  const reason = args.reason;
  if (reason !== undefined) {
    if (typeof reason !== 'string' || !(BUS_DEAD_LETTER_REASONS as readonly string[]).includes(reason)) return null;
    filters.reason = reason as BusDeadLetterReason;
  }
  for (const key of ['channel', 'topic'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !agentChannelNameSchema.safeParse(value).success) return null;
    filters[key] = value;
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
  // `key` takes the v2 claim-key grammar every bus read's `--key` shares —
  // wider than the printable-label bound (a path glob may carry spaces and
  // run to 256 chars), so it validates through `parseClaimKey`, never
  // BUS_LABEL, before the store is touched.
  const claimKey = args.key;
  if (claimKey !== undefined) {
    if (typeof claimKey !== 'string' || parseClaimKey(claimKey) === undefined) return null;
    filters.key = claimKey;
  }
  // `result` takes the WORK_RESULT_OUTCOMES vocabulary the work feed's
  // `--result` and every sibling bus read validate — wider than nothing
  // but narrower than a label, so it validates against the closed enum,
  // never BUS_LABEL.
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    filters.result = result as WorkResultOutcome;
  }
  // `repo` takes the owner/name slug grammar every bus read's `--repo`
  // shares, normalized through `busWorkFeedRepoKey` to the lowercase key
  // `busBodyRepoMatch` compares — wider than nothing but narrower than a
  // label, so a value outside the slug grammar is refused before the
  // store is touched, never an empty page.
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    filters.repo = normalized;
  }

  return { limit, filters };
}

export interface AgentBusDeadLettersDeps {
  read?: typeof readBusDeadLetters;
}

interface AgentBusDeadLettersMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared read union with the MCP envelope metadata on every member. */
export type AgentBusDeadLettersResult =
  | (AgentBusDeadLettersMeta & Extract<BusDeadLettersResult, { status: 'ok' }>)
  | (AgentBusDeadLettersMeta & Exclude<BusDeadLettersResult, { status: 'ok' }>);

/**
 * One dead-letter page through the shared `readBusDeadLetters` read — the
 * identical projection `phm agents bus dead-letters` and `fleet_bus_dead_letters`
 * run, so report parsing, classified reasons, original-recipient matching,
 * claim order and the matched/omitted/truncated honesty fields can never
 * diverge between the CLI, the fleet tool and this one. Non-ok results pass
 * through untouched with their own status and reason: `invalid`,
 * `unavailable` and `retryable` each stay themselves, never an invented
 * empty list, and `ok` keeps `source` (missing is a verified-empty sink,
 * available is real), `matched` the true filtered total, `omitted` the
 * filtered rows beyond the page, `truncated` the capped-page flag,
 * `skipped` the tolerant scan's verified damaged-row count and `asOf` the
 * read's own clock beside the envelope's `generatedAt`.
 */
export async function readAgentBusDeadLetters(
  args: AgentBusDeadLettersArgs,
  deps: AgentBusDeadLettersDeps = {},
): Promise<AgentBusDeadLettersResult> {
  const read = deps.read ?? readBusDeadLetters;
  const options: BusDeadLettersOptions = { ...args.filters, limit: args.limit };
  const result = read(options);
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_dead_letters` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * dead-letter page verbatim — an `invalid`, `unavailable` or `retryable`
 * read keeps its own status and reason rather than an invented empty list.
 */
export async function handleAgentBusDeadLettersTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusDeadLettersArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusDeadLetters(parsed);
}
