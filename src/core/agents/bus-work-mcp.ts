/**
 * Agent-bus work-mine MCP adapter: the per-agent pending-work digest —
 * `readBusWorkMineWithSeats`, the same read `phm agents bus work mine`
 * serves. `fleet_agent_inbox`/`ashlr_comms_inbox` answer "what mail is
 * addressed to me" and `fleet_work_feed` answers "what jobs exist"; this
 * tool answers the question an MCP-connected agent actually asks first —
 * "what is pending for me" — with the projection's own join of live claims
 * (message-id leases resolved to the retained envelope they cover), open
 * and announced work-feed jobs with per-key hold coverage — each blocked
 * key's shown holders (owner label, lease expiry, claim class) named
 * inline — plus the durable work-status registry rows those announcements
 * left behind once their retained receipts rolled off, so a feed-forgotten
 * job's last recorded status and live claim coverage still answer "where
 * does my announced work stand" — claimable work
 * envelopes and worker-handoff assignments in bus-next order, the
 * conversation threads waiting on its answer, its own unanswered asks,
 * blocked threads it is party to, wake hints, the next inbox page,
 * legacy `phm bus` mailbox mail, the shared task board digest, the
 * coordination work board's requests still needing a decision that
 * involve the agent — addressed to it, sent by it or naming it claim
 * owner, each carrying the board's own RECEIVED/ASSIGNED/BLOCKED
 * classification, claim receipt and missing evidence —
 * the fleet's open session-handoff checkpoints awaiting resume or failover,
 * the advisory fleet coordination ledger's pending surface addressed to
 * or owed by the agent — live messages, assignment proposals and
 * unpublished RESULT intents through the same
 * `readFleetCoordinationPending` read `phm fleet coordination inbox`
 * serves — its registry channels, the outbound send-gate verdict every
 * bus write verb passes through (`probeLocalWriteGate`, the same read
 * `agents bus status`'s `sendGate` section serves), the org-plane
 * outbox's pending `org.membership` bus deliveries (`readAgentPlane`'s
 * undelivered ledger, the same read `phm fleet org-sync`/`org-board`,
 * `agents bus status`'s `orgOutbox` probe and the unified inbox's
 * `org-outbox` source serve) and its bot-seat
 * handoff records. Every
 * section
 * reports its own read state, so one unreadable store degrades only its
 * own section and unknown stays unknown — never an empty list passed
 * off as fact.
 *
 * Served twice off this one implementation: `fleet_agent_work` on the
 * isolated phantom-fleet server and `ashlr_agent_bus_work` on the native
 * `phm mcp` gateway (`handleAgentBusWorkTool`), so the two surfaces can
 * never disagree on an argument rule or a section's read state.
 *
 * `agent` is required and resolves through the server-owned identity
 * registry with the same handle/`agent:`/stable-id/alias refs
 * `resolveAgent` accepts; `job`, `since`, `before`, `contains`,
 * `priority`, `channel`, `topic`, `from`, `excludeFrom`, `with`, `id`,
 * `inReplyTo`, `bodyKind`, `result`, `thread`, `key`, `repo`,
 * `status`, `provider`, `tier` and
 * `diverged`
 * apply the same rules the
 * `phm agents bus work mine` flags share and are validated before any
 * store read. `repo` is the `--repo` flag's argument form — the
 * owner/name slug every bus read's repo filter validates, normalized
 * to the lowercase key inside the shared read. `status`/`provider`/`tier`
 * are the feed-job attribute filters the `jobs`/`announced`/`statuses`
 * sections share with `work feed`, `work statuses`, `claim list`,
 * `work claims` and `claim-next` — the closed WORK_STATUSES, PROVIDERS
 * and WORK_TIERS enums, `tier` matching only the announcement's
 * `dispatch.tier` so the statuses section, whose registry row keeps no
 * dispatch spec, stays whole under it. `diverged` is the `--diverged` flag's boolean form — the
 * same `busWorkJobDivergedResult` verdict `work feed --diverged`,
 * `claim list --diverged`, `claim-next --diverged` and the unified
 * inbox's reconciliation items share — narrowing the jobs and announced
 * sections to feed jobs whose newest terminal `work.result` postdates
 * the last status move while every other section stays whole, and the
 * items it flags carry `diverged: true` on every read, filter or not.
 * `seats` is the one non-filter key: `phm agents bus work
 * mine --no-seats`'s opt-out — `seats: false` maps onto the shared
 * read's `includeSeats: false`, leaving the `seats` section absent and
 * skipping the seat plan's roster scan, coordination join and
 * quota-evidence reads, while absent or true keeps the full digest.
 * Read-only: no caller
 * root, path or cwd is
 * accepted — the store, registry, hold table, feed, mailbox, board,
 * wake-queue and seat roots stay server-owned — and the tool never
 * claims, acks, replies, posts, releases or writes. Routing labels are
 * data, never authenticated identity; claims coordinate scope and grant
 * no execution, claim, merge, push, spend or dispatch authority.
 */
import { busReadContains } from './bus-unified.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { parseClaimKey, providerSchema, repoSlugSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from './bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import type { BusWorkMineOptions, BusWorkMineResult } from './bus-work-mine.js';
import { readBusWorkMineWithSeats } from './bus-work-mine-seats.js';
import { parseSince } from '../fleet/agent-messages.js';

/** The printable-label rule `agent` and `job` share — the same bound every bus read applies. */
const BUS_LABEL = /^[\x21-\x7e]{1,128}$/;

const WORK_KEYS = new Set(['agent', 'job', 'contains', 'since', 'before', 'priority', 'channel', 'topic', 'from', 'excludeFrom', 'with', 'id', 'inReplyTo', 'bodyKind', 'result', 'thread', 'key', 'repo', 'status', 'provider', 'tier', 'diverged', 'seats']);

export interface AgentBusWorkArgs {
  /** Agent ref — handle, `agent:<handle>`, stable `agt_` id or alias — resolved through the server-side registry. */
  agent: string;
  /** Keep only pending work that names this job id — the same citation rule `work mine --job` applies. */
  job?: string;
  /** Keep only pending items whose displayed text carries this needle — the same `--contains` rule every bus read shares. */
  contains?: string;
  /** Keep only pending items whose recorded time reaches this epoch-ms cutoff — the shared `since` grammar resolved once. */
  since?: number;
  /** Keep only pending items whose recorded time is strictly before this epoch-ms cutoff — the shared `before` grammar resolved once, exclusive like every bus read's upper bound. */
  before?: number;
  /** Keep only pending items stamped with this exact P0..P3 band — the same `--priority` rule every bus read shares. */
  priority?: BusPriority;
  /** Keep only pending items provably addressed to `group:<name>:*` of one bus channel — the same `--channel` rule every bus read shares. */
  channel?: string;
  /** Keep only pending items provably addressed under one `group:<room>:<topic>` topic — the same `--topic` rule every bus read shares. */
  topic?: string;
  /** Keep only pending items provably sent by this agent ref — the same `--from` rule every bus read shares. */
  from?: string;
  /** Keep only pending items NOT provably sent by this agent ref — the same `--exclude-from` rule every bus read shares. */
  excludeFrom?: string;
  /** Keep only pending items that ARE the two-way exchange this agent and one peer name — the same `--with` rule every bus read shares. */
  with?: string;
  /** Keep only pending items that ARE the retained envelope this wire id names — the same `--id` rule every bus read shares. */
  id?: string;
  /** Keep only pending items whose body cites this envelope id through its own `inReplyTo` field — the same `--in-reply-to` rule every bus read shares. */
  inReplyTo?: string;
  /** Keep only pending items whose body carries this exact kind discriminator — the same `--body-kind` rule every bus read shares. */
  bodyKind?: string;
  /** Keep only pending items tied to a `work.result` receipt reporting this outcome — the same `--result` rule every bus read shares. */
  result?: WorkResultOutcome;
  /** Keep only pending items tied to one v2 conversation thread label — the same `--thread` rule every bus read shares. */
  thread?: string;
  /** Keep only pending items provably touching this v2 claim key — the same `--key` overlap rule every bus read shares. */
  key?: string;
  /** Keep only pending items provably scoped to this `owner/name` repo — the same `--repo` rule every bus read shares. */
  repo?: string;
  /** Keep only the feed-job and registry rows whose recorded work status is this `WORK_STATUSES` member — the same `--status` rule `work feed`, `work statuses`, `claim list`, `work claims` and `claim-next` share; the jobs/announced/statuses sections apply it, every other section stays whole. */
  status?: string;
  /** Keep only the feed-job and registry rows announced for this `PROVIDERS` member — the same `--provider` rule `work feed`, `work statuses`, `claim list`, `work claims` and `claim-next` share; the jobs/announced/statuses sections apply it, every other section stays whole. */
  provider?: string;
  /** Keep only the feed jobs whose `work.post` announcement declared this `WORK_TIERS` dispatch tier — the same `--tier` rule `work feed`, `work statuses`, `claim list`, `work claims` and `claim-next` share; the jobs/announced sections apply it (a job announcing no dispatch spec never matches), the statuses section keeps no dispatch spec and stays whole. */
  tier?: string;
  /** Keep only the jobs and announced sections' feed jobs whose newest terminal `work.result` postdates the last status move — the `--diverged` flag's boolean form; absent or false leaves the digest unfiltered. */
  diverged?: boolean;
  /**
   * Include the bot-seat handoff section — the same seat plan read
   * `phm agents bus work mine` runs unless `--no-seats` is passed. Absent
   * or true keeps the full digest; false maps onto the shared read's
   * `includeSeats: false`, leaving `seats` absent and skipping the seat
   * plan's roster scan, coordination join and quota-evidence reads
   * entirely — the cheaper digest for a caller that does not need
   * seat-handoff work. Seat handoffs stay reachable through
   * `fleet_seat_handoffs`, `fleet_bot_seats` and `fleet_comms_inbox`'s
   * seats source.
   */
  seats?: boolean;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `agent`
 * is required — the digest has no meaningful default — and every other
 * key takes the same value rules `phm agents bus work mine` flags share:
 * `job` a printable routing label, `contains` the bounded free-text
 * needle `busReadContains` normalizes, `since` the shared `15m`/`2h`/`1d`/
 * epoch-ms/ISO grammar resolved to a safe non-negative epoch-ms integer,
 * `priority` one exact P0..P3 band, `channel` and `topic` the strict
 * channel-name grammar every bus `--channel`/`--topic` read validates —
 * the topic value being the segment a `group:<room>:<topic>` label
 * carries — `from`/`excludeFrom`/`with`/`id`/
 * `inReplyTo`/`bodyKind`/`thread` the same printable-label bound every bus
 * `--from`/`--exclude-from`/`--with`/`--id`/`--in-reply-to`/`--body-kind`/`--thread` read
 * validates, and `result` one exact `WORK_RESULT_OUTCOMES` code — the
 * same vocabulary `phm agents bus work mine --result` and every other
 * bus read's `--result` flag shares — `status`/`provider`/`tier` the
 * closed WORK_STATUSES/PROVIDERS/WORK_TIERS enums every sibling work
 * read's feed-job filters share, while `diverged` takes a plain
 * boolean, the `--diverged` flag's form. Unknown
 * keys, wrong
 * types, caller roots and malformed values are all refused before the
 * store is touched.
 */
export function parseAgentBusWorkArgs(args: Record<string, unknown>): AgentBusWorkArgs | null {
  if (Object.keys(args).some(key => !WORK_KEYS.has(key))) return null;
  const agent = args.agent;
  if (typeof agent !== 'string' || !BUS_LABEL.test(agent)) return null;

  const parsed: AgentBusWorkArgs = { agent };
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !BUS_LABEL.test(job)) return null;
    parsed.job = job;
  }
  const contains = busReadContains(args.contains);
  if (contains === null) return null;
  if (contains !== undefined) parsed.contains = contains;
  const seats = args.seats;
  if (seats !== undefined) {
    if (typeof seats !== 'boolean') return null;
    parsed.seats = seats;
  }
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null || !Number.isSafeInteger(resolved) || resolved < 0) return null;
    parsed.before = resolved;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority as BusPriority;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result as WorkResultOutcome;
  }
  const channel = args.channel;
  if (channel !== undefined) {
    if (typeof channel !== 'string' || !agentChannelNameSchema.safeParse(channel).success) return null;
    parsed.channel = channel;
  }
  const topic = args.topic;
  if (topic !== undefined) {
    if (typeof topic !== 'string' || !agentChannelNameSchema.safeParse(topic).success) return null;
    parsed.topic = topic;
  }
  for (const key of ['from', 'excludeFrom', 'with', 'id', 'inReplyTo', 'bodyKind', 'thread'] as const) {
    const value = args[key];
    if (value !== undefined) {
      if (typeof value !== 'string' || !BUS_LABEL.test(value)) return null;
      parsed[key] = value;
    }
  }
  const claimKey = args.key;
  if (claimKey !== undefined) {
    // The v2 claim-key grammar `parseClaimKey` owns — wider than the
    // printable-label bound a `path:` glob needs — the same rule every
    // bus read's `key` argument validates.
    if (typeof claimKey !== 'string' || parseClaimKey(claimKey) === undefined) return null;
    parsed.key = claimKey;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    // The owner/name slug grammar `repoSlugSchema` owns — the same rule
    // every bus read's `repo` argument validates; the core read
    // normalizes the lowercase key.
    if (typeof repo !== 'string' || !repoSlugSchema.safeParse(repo).success) return null;
    parsed.repo = repo;
  }
  // `status`/`provider`/`tier` are the closed-enum feed-job attributes —
  // WORK_STATUSES, PROVIDERS and WORK_TIERS, the same vocabularies every
  // sibling work read's feed-job filters validate.
  const status = args.status;
  if (status !== undefined) {
    if (typeof status !== 'string' || !(WORK_STATUSES as readonly string[]).includes(status)) return null;
    parsed.status = status;
  }
  const provider = args.provider;
  if (provider !== undefined) {
    if (typeof provider !== 'string' || !providerSchema.safeParse(provider).success) return null;
    parsed.provider = provider;
  }
  const tier = args.tier;
  if (tier !== undefined) {
    if (typeof tier !== 'string' || !(WORK_TIERS as readonly string[]).includes(tier)) return null;
    parsed.tier = tier;
  }
  const diverged = args.diverged;
  if (diverged !== undefined) {
    if (typeof diverged !== 'boolean') return null;
    parsed.diverged = diverged;
  }
  return parsed;
}

export interface AgentBusWorkDeps {
  mine?: (agent: string, options: BusWorkMineOptions) => Promise<BusWorkMineResult>;
}

/**
 * The full pending-work digest through the shared
 * `readBusWorkMineWithSeats` projection — the identical read
 * `phm agents bus work mine` runs, seats section included, so sections,
 * counts, read states and filter echoes can never diverge between the
 * CLI and this tool. Non-ok results pass through untouched: an
 * `invalid` agent or filter ref keeps its own status and reason, never
 * an invented empty digest, and every section's `missing`/`unavailable`/
 * `refused`/`degraded` state stays itself.
 */
export async function readAgentBusWork(
  args: AgentBusWorkArgs,
  deps: AgentBusWorkDeps = {},
): Promise<BusWorkMineResult> {
  const mine = deps.mine ?? readBusWorkMineWithSeats;
  return mine(args.agent, {
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.since === undefined ? {} : { since: args.since }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.topic === undefined ? {} : { topic: args.topic }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.with === undefined ? {} : { with: args.with }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.inReplyTo === undefined ? {} : { inReplyTo: args.inReplyTo }),
    ...(args.bodyKind === undefined ? {} : { bodyKind: args.bodyKind }),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.key === undefined ? {} : { key: args.key }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.status === undefined ? {} : { status: args.status as WorkJob['status'] }),
    ...(args.provider === undefined ? {} : { provider: args.provider as WorkJob['provider'] }),
    ...(args.tier === undefined ? {} : { tier: args.tier as WorkDispatch['tier'] }),
    ...(args.diverged === true ? { diverged: true } : {}),
    ...(args.seats === false ? { includeSeats: false } : {}),
  });
}

/**
 * Execute one `ashlr_agent_bus_work` call on the native gateway. Malformed
 * arguments come back as an `{ error }` refusal payload (the native
 * pipeline flags it `isError`); a well-formed call returns the digest
 * verbatim — an `invalid` agent or filter ref keeps its own status and
 * reason rather than an invented empty digest.
 */
export async function handleAgentBusWorkTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusWorkArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusWork(parsed);
}
