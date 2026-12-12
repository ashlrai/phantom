/**
 * Comms work-board MCP adapter: the one classified work-board read —
 * `listWorkBoard`, the same `phantom` work-board projection `ashlr
 * fleet work-board`, `phm fleet work-board`, the isolated fleet
 * server's `fleet_work_board` and the unified inbox's `work-board`
 * source serve: the recent durable bus requests newest first, each
 * classified RECEIVED / ASSIGNED / RUNNING / BLOCKED / VERIFIED by the
 * shared `classifyWorkItem` evidence rule, never a second classifier.
 * Served twice off this one implementation: `fleet_work_board` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-work-board.ts`
 * shim) and `ashlr_comms_work_board` on the native `phm mcp` gateway
 * (`handleCommsWorkBoardTool`), so the two surfaces can never disagree
 * on the argument rule, the filter semantics or the honest per-store
 * coverage.
 *
 * `ashlr_agent_bus_work_feed` lists the v2 work feed,
 * `ashlr_agent_bus_work` carries one agent's pending digest whose
 * `workBoard` section narrows this same board to requests involving
 * that agent's labels, `ashlr_comms_work_state` answers the reply-state
 * question for one request id and `ashlr_comms_inbox`'s `work-board`
 * source flattens only the pending states into ranked items — none
 * answers "what is the whole classified board right now, newest first,
 * under these filters, with the true matched total" in one call, so an
 * MCP-connected agent on the native gateway had to shell out to `phm
 * fleet work-board` or reach for the isolated fleet server.
 *
 * Every filter takes the same rule its CLI flag and every other bus
 * read applies: `limit` caps returned items (1–100, default 20),
 * `thread` keeps one exact channel_ref scope (not the v2 body thread
 * label the flag name carries elsewhere), `state` keeps one classified
 * state, `since`/`before` bound the request's recorded `receivedAt` on
 * the shared `[since, before)` window resolved from the `15m|2h|1d|
 * epoch-ms|ISO` grammar at parse time, `channel`/`topic`/`id` decide on
 * the request envelope's own `to`/`id` fields with no registry
 * dependence, `to`/`with`/`from`/`excludeFrom` resolve through the
 * server-owned registry under the shared pending-address and
 * identity-label rules with exact-label matching kept on an
 * unresolvable ref, `priority` one P0..P3 band, `job` the shared
 * `busBodyJobMatch` citation rule, `bodyKind` the shared `busBodyKind`
 * own-field match, `result` one WORK_RESULT_OUTCOMES outcome, `key`
 * the shared `busBodyClaimKeyMatch`/`claimKeysOverlap` verdict every
 * bus read's `key` filter applies — a `work.post` body's `claimKeys`
 * entry or a `work.claim`/`work.release`/`work.result` body's own
 * `claimKey`, decided on each request envelope's own body with no feed
 * join and a body declaring no key never matching — `repo` the shared
 * `busBodyRepoMatch`/`busWorkFeedRepoKey` verdict every bus read's repo
 * filter applies, keeping only requests whose body provably scopes to
 * that one `owner/name` repo and a body naming no repo never matching —
 * and `contains` a case-insensitive substring of the scrubbed one-line
 * summary. Unknown keys — including any caller `root`, path, working
 * directory or runs dir — are refused before any store read; the fleet
 * root stays server-owned (`join(ashlrHome(), 'fleet')`, the same root
 * the CLI reads) and the tool never writes, claims, posts, sends or
 * dispatches.
 *
 * The result is the `listWorkBoard` projection plus the MCP envelope
 * metadata every shared comms adapter carries (`schemaVersion`,
 * `snapshotKind` `local-persisted`, `authority` `none`, `generatedAt`)
 * and the read clock stamped as `asOf`: `items` newest first with each
 * request's `state`, `asOf`, `source`, `missing` evidence, `channel`/
 * `channelRef` routing and — for BLOCKED/VERIFIED — the dependency or
 * proof fields, `inbox` `ok`/`unavailable` (an unreadable store reports
 * unavailable, never an invented empty board), `truncated`, the
 * claims/coordination sub-read states, the verified `skipped` count of
 * damaged retained rows the settled inbox scan dropped (absent on an
 * unreadable store — partial coverage never passes as complete), the
 * `state` echo and `matched`, the true filtered total across the whole
 * settled scan before the display cap whenever a narrowing filter
 * applied. The board lists requests only — the reply-citation filter
 * never applies and no message body ever enters the projection;
 * routing labels are untrusted data, never authenticated identity, and
 * states are evidence that grant no dispatch, claim or merge
 * authority.
 */
import { join } from 'node:path';
import { ashlrHome } from '../cloud/store.js';
import {
  listWorkBoard, WORK_BOARD_DEFAULT_LIMIT, WORK_BOARD_MAX_LIMIT,
  type WorkBoardResult,
} from './work-board.js';
import { WORK_ITEM_STATES, type WorkItemState } from './work-item-state.js';
import { agentChannelNameSchema } from '../agents/bus-identity.js';
import { parseSince } from '../fleet/agent-messages.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseClaimKey, WORK_RESULT_OUTCOMES, type WorkResultOutcome } from '../agents/bus-v2-schema.js';
import { busReadContains } from '../agents/bus-unified.js';
import { busWorkFeedRepoKey } from '../agents/bus-work-feed-read.js';

export interface CommsWorkBoardArgs {
  /** Cap on returned board items, applied newest-first after filtering. */
  limit: number;
  /** Exact channel_ref filter; omitted keeps every channel. */
  thread?: string;
  /** Classified-state filter; omitted keeps every state. */
  state?: WorkItemState;
  /** Epoch-ms floor on the request's recorded receivedAt (inclusive), resolved
   * from the shared `15m|2h|1d|epoch-ms|ISO` grammar at parse time. */
  since?: number;
  /** Epoch-ms ceiling on the request's recorded receivedAt (exclusive),
   * composing with `since` into one `[since, before)` window. */
  before?: number;
  /** Bus channel name whose `group:<name>:*` traffic is kept; every topic. */
  channel?: string;
  /** Exact topic component a well-formed `group:<room>:<topic>` `to` must carry. */
  topic?: string;
  /** Keep only the request whose own wire id is strictly equal. */
  id?: string;
  /** Keep only requests addressed to this agent under the shared
   * pending-address rule `bus next` claims by. */
  to?: string;
  /** Keep only the two-way exchange the `to` agent and this peer name —
   * either direction on the request's to/from labels, requiring `to`. */
  with?: string;
  /** Keep only requests whose `from` label the ref matches under the shared
   * identity-label rule. */
  from?: string;
  /** Drop requests whose `from` label the ref matches under the same rule. */
  excludeFrom?: string;
  /** Keep only requests stamped with this exact P0..P3 band. */
  priority?: BusPriority;
  /** Keep only requests whose body names this one job (the shared
   * `busBodyJobMatch` rule). */
  job?: string;
  /** Keep only requests whose body carries this exact kind discriminator
   * (the shared `busBodyKind` own-field match), case-sensitive. */
  bodyKind?: string;
  /** Keep only requests whose body is a `work.result` receipt reporting
   * this one outcome. */
  result?: WorkResultOutcome;
  /** Keep only requests whose body declares a claim key overlapping this
   * v2 claim key under the shared `busBodyClaimKeyMatch`/`claimKeysOverlap`
   * verdict — decided on the request envelope's own body, a body declaring
   * no key never matching. */
  key?: string;
  /** Keep only requests whose body provably scopes to this one
   * `owner/name` repo under the shared `busBodyRepoMatch` verdict — the
   * normalized lowercase key `busWorkFeedRepoKey` returns, a body naming
   * no repo never matching. */
  repo?: string;
  /** Keep only requests whose scrubbed one-line summary carries this
   * needle as a case-insensitive substring. */
  contains?: string;
}

const WORK_BOARD_ARG_KEYS = new Set(['limit', 'thread', 'state', 'since', 'before', 'channel', 'topic', 'id',
  'to', 'with', 'from', 'excludeFrom', 'priority', 'job', 'bodyKind', 'result', 'key', 'repo', 'contains']);
const WORK_BOARD_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

/** Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so unknown keys — including any caller `root` —,
 * out-of-range limits, oversized or non-string threads, and since/before
 * values outside the shared time grammar are rejected before the store is
 * touched. The board always reads the server-owned default fleet root. */
export function parseCommsWorkBoardArgs(args: Record<string, unknown>): CommsWorkBoardArgs | null {
  const limit = args['limit'] ?? WORK_BOARD_DEFAULT_LIMIT, thread = args['thread'], state = args['state'],
    sinceRaw = args['since'], beforeRaw = args['before'],
    channel = args['channel'], topic = args['topic'], id = args['id'],
    to = args['to'], withRef = args['with'], from = args['from'], excludeFrom = args['excludeFrom'],
    priority = args['priority'], job = args['job'], bodyKind = args['bodyKind'],
    result = args['result'], key = args['key'], repo = args['repo'], containsRaw = args['contains'];
  const contains = containsRaw === undefined ? undefined : busReadContains(containsRaw);
  if (Object.keys(args).some(key => !WORK_BOARD_ARG_KEYS.has(key)) ||
    args['limit'] === null || args['thread'] === null || args['state'] === null ||
    args['since'] === null || args['before'] === null ||
    args['channel'] === null || args['topic'] === null || args['id'] === null ||
    args['to'] === null || args['with'] === null || args['from'] === null || args['excludeFrom'] === null ||
    args['priority'] === null || args['job'] === null || args['bodyKind'] === null ||
    args['result'] === null || args['key'] === null || args['repo'] === null || args['contains'] === null ||
    typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > WORK_BOARD_MAX_LIMIT ||
    thread !== undefined && (typeof thread !== 'string' || thread.length > 512) ||
    state !== undefined && (typeof state !== 'string' || !(WORK_ITEM_STATES as readonly string[]).includes(state)) ||
    sinceRaw !== undefined && typeof sinceRaw !== 'string' ||
    beforeRaw !== undefined && typeof beforeRaw !== 'string' ||
    channel !== undefined && (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) ||
    topic !== undefined && (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) ||
    id !== undefined && (typeof id !== 'string' || !WORK_BOARD_ID_PATTERN.test(id)) ||
    to !== undefined && (typeof to !== 'string' || !WORK_BOARD_ID_PATTERN.test(to)) ||
    withRef !== undefined && (typeof withRef !== 'string' || !WORK_BOARD_ID_PATTERN.test(withRef)) ||
    // `with`+`to` is the exchange read: with no addressed agent there is no
    // exchange for the peer to pair with — the same rule every bus `--with`
    // surface enforces before any store read.
    withRef !== undefined && to === undefined ||
    from !== undefined && (typeof from !== 'string' || !WORK_BOARD_ID_PATTERN.test(from)) ||
    excludeFrom !== undefined && (typeof excludeFrom !== 'string' || !WORK_BOARD_ID_PATTERN.test(excludeFrom)) ||
    priority !== undefined && (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) ||
    job !== undefined && (typeof job !== 'string' || !WORK_BOARD_ID_PATTERN.test(job)) ||
    bodyKind !== undefined && (typeof bodyKind !== 'string' || !WORK_BOARD_ID_PATTERN.test(bodyKind)) ||
    result !== undefined && (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) ||
    // `key` takes the wider v2 claim-key grammar `parseClaimKey` owns —
    // the same validation `--key` on every bus read and the work-claims
    // and message MCP parsers apply.
    key !== undefined && (typeof key !== 'string' || parseClaimKey(key) === undefined) ||
    // `repo` takes the same owner/name slug grammar every other bus read's
    // repo filter applies — `busWorkFeedRepoKey` owns the normalization and
    // a value outside the grammar is refused, never a widened match.
    repo !== undefined && (typeof repo !== 'string' || busWorkFeedRepoKey(repo) === undefined) ||
    contains === null) return null;
  const since = sinceRaw === undefined ? undefined : parseSince(sinceRaw as string);
  const before = beforeRaw === undefined ? undefined : parseSince(beforeRaw as string);
  if (since !== undefined && (since === null || !Number.isSafeInteger(since) || since < 0)) return null;
  if (before !== undefined && (before === null || !Number.isSafeInteger(before) || before < 0)) return null;
  return { limit, thread: thread as string | undefined, state: state as WorkItemState | undefined,
    since: since ?? undefined, before: before ?? undefined,
    channel: channel as string | undefined, topic: topic as string | undefined, id: id as string | undefined,
    to: to as string | undefined, with: withRef as string | undefined,
    from: from as string | undefined, excludeFrom: excludeFrom as string | undefined,
    priority: priority as BusPriority | undefined, job: job as string | undefined,
    bodyKind: bodyKind as string | undefined, result: result as WorkResultOutcome | undefined,
    key: key as string | undefined,
    repo: repo === undefined ? undefined : busWorkFeedRepoKey(repo as string),
    contains: contains ?? undefined };
}

export interface CommsWorkBoardDeps {
  /** Fleet store root the board read joins; default the server-owned `join(ashlrHome(), 'fleet')`. */
  root?: string;
  /** Clock for the board read's `now`, `asOf` and `generatedAt`; defaults to Date.now. */
  now?: () => number;
  /** Board reader seam; defaults to `listWorkBoard` over `root`/`now` (test seam). */
  list?: typeof listWorkBoard;
}

interface CommsWorkBoardMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared work-board projection with the MCP envelope metadata on it. */
export type CommsWorkBoardResult = CommsWorkBoardMeta & WorkBoardResult & { asOf: string };

/**
 * One classified work-board read through the shared `listWorkBoard`
 * projection — the identical read `ashlr fleet work-board`, `phm fleet
 * work-board`, `fleet_work_board` and `ashlr_comms_work_board` run, so
 * the newest-first ordering, the per-request classification, the
 * `[since, before)` window, the matched total and the honest
 * inbox/claims/coordination/skipped coverage can never diverge between
 * the CLIs and either MCP surface. `listWorkBoard` never throws on an
 * unreadable store — the projection degrades inside the result to
 * `inbox:'unavailable'` — so this adapter reports whatever the
 * projection reports, never an invented board. The fleet root stays
 * server-owned; no caller root, path or cwd is accepted.
 */
export async function readCommsWorkBoard(
  input: CommsWorkBoardArgs,
  deps: CommsWorkBoardDeps = {},
): Promise<CommsWorkBoardResult> {
  const now = (deps.now ?? Date.now)();
  const list = deps.list ?? listWorkBoard;
  const board = list({
    root: deps.root ?? join(ashlrHome(), 'fleet'), now,
    limit: input.limit, channelRef: input.thread,
    state: input.state,
    ...(input.since === undefined ? {} : { since: input.since }),
    ...(input.before === undefined ? {} : { before: input.before }),
    ...(input.channel === undefined ? {} : { channel: input.channel }),
    ...(input.topic === undefined ? {} : { topic: input.topic }),
    ...(input.id === undefined ? {} : { id: input.id }),
    ...(input.to === undefined ? {} : { to: input.to }),
    ...(input.with === undefined ? {} : { with: input.with }),
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.excludeFrom === undefined ? {} : { excludeFrom: input.excludeFrom }),
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.job === undefined ? {} : { job: input.job }),
    ...(input.bodyKind === undefined ? {} : { bodyKind: input.bodyKind }),
    ...(input.result === undefined ? {} : { result: input.result }),
    ...(input.key === undefined ? {} : { key: input.key }),
    ...(input.repo === undefined ? {} : { repo: input.repo }),
    ...(input.contains === undefined ? {} : { contains: input.contains }),
  });
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date(now).toISOString(),
    ...board,
    asOf: new Date(now).toISOString(),
  };
}

/**
 * Execute one `ashlr_comms_work_board` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload
 * (the native pipeline flags it `isError`); a well-formed call returns
 * the work-board projection verbatim — its own verdict and honest
 * per-store coverage, never an invented board.
 */
export async function handleCommsWorkBoardTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseCommsWorkBoardArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readCommsWorkBoard(parsed);
}
