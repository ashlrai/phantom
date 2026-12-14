/**
 * Agent-bus claims-list MCP adapter: the live coordination-claims read —
 * `listBusClaims`, the same read `phm agents bus claim list` and the
 * isolated fleet server's `fleet_bus_claims` serve. Every other bus tool
 * reports claims only inside its own slice — `ashlr_agent_bus_work`'s
 * digest carries the claims one agent holds, `ashlr_agent_bus_work_feed`'s
 * `claims` join annotates the jobs one feed page lists, and
 * `fleet_coordination_claims` reads the separate host advisory ledger —
 * none answers "who holds this claim key" or "what is live across every
 * origin" fleet-wide. This tool is the claim table's own read: the live
 * `resource`/`message`/`team`/`board` leases the one coordination store
 * keeps, narrowed by the same `key` overlap preview, `owner`
 * identity-label match and `excludeOwner` sender-exclusion, `contains`
 * row-text search, `origin` class filter, `repo` repo-scope filter,
 * `since`/`before` start-time
 * window, `job` feed-job scope filter, `diverged` feed-divergence filter,
 * `result` feed-outcome filter, `provider`/`status`/`tier` feed-job
 * attribute filters, `announcer`/`excludeAnnouncer` feed-job
 * announcer-owner filters, `to`/`priority`/`channel`/`topic`/`id`
 * feed-job announcement-envelope filters and `jobs` feed join the
 * CLI flags apply, with `source` keeping a missing table verified-empty
 * and an unreadable one `unavailable` — never an invented empty list.
 *
 * Served twice off this one implementation: `fleet_bus_claims` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-bus-claims.ts`
 * shim) and `ashlr_agent_bus_claims` on the native `phm mcp` gateway
 * (`handleAgentBusClaimsTool`), so the two surfaces can never disagree on
 * an argument rule, a filter's meaning or a page's honest counts. Without
 * it an MCP-connected agent on the native gateway could acquire, renew,
 * release and complete claims through `ashlr_agent_bus_claim` and read
 * the feed, inbox and digest but had no read that answers "who holds this
 * claim key" or "what is live across every origin" without shelling out
 * to `phm` or reaching for the isolated fleet server.
 *
 * `key` validates through the same `parseClaimKey` grammar claim acquire
 * enforces, `owner` takes the claim store's own printable-label bound
 * (wider than the 128-char bus address cap because claim owners are
 * coordination labels, not routing addresses), `origin` is the
 * COORDINATION_ORIGINS enum and `jobs` a JSON boolean — every value is
 * checked before the store is touched, so an MCP client can never
 * disagree with the CLI about what a filter means. Read-only: no caller
 * root, path or cwd is accepted — the coordination and feed roots stay
 * server-owned — and the tool never acquires, renews, releases or
 * completes a claim. Routing labels are data, never authenticated
 * identity; claims coordinate scope and grant no execution, claim, merge,
 * push, spend or dispatch authority, and fencing tokens never leave the
 * store.
 */
import { COORDINATION_ORIGINS, type CoordinationOrigin } from './claim-store.js';
import {
  BUS_CLAIMS_LIST_LIMIT_MAX, listBusClaims,
  type BusClaimsListOptions, type BusClaimsListResult,
} from './bus-claims.js';
import {
  parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome,
} from './bus-v2-schema.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { BUS_READ_CONTAINS_MAX } from './bus-unified.js';
import { parseSince } from '../fleet/agent-messages.js';

/** The claim store's own owner-label bound — printable ASCII, 1–256 chars. */
const CLAIM_OWNER = /^[\x21-\x7e]{1,256}$/;

const CLAIMS_KEYS = new Set(['key', 'owner', 'excludeOwner', 'contains', 'origin', 'repo', 'since', 'before', 'job', 'jobs', 'diverged', 'result', 'provider', 'status', 'tier', 'announcer', 'excludeAnnouncer', 'to', 'priority', 'channel', 'topic', 'id', 'limit']);

/** The feed `--job` grammar `claim list --job` shares: a printable routing label of 1-128 characters. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

export interface AgentBusClaimsArgs {
  /** Keep only live claims that would block an acquire of this v2 claim key — the same overlap rule `claim list --key` applies. */
  key?: string;
  /** Keep only live claims owned by this routing ref — a handle, `agent:<handle>`, stable id or alias resolved through the server-side registry, exact-label fallback when unresolvable. */
  owner?: string;
  /** Drop live claims owned by this routing ref — the same identity-label resolution `owner` applies, inverted; composes with `owner`. */
  excludeOwner?: string;
  /** Keep only live claims whose key, sourceId or repo/branch/path target fields carry this text — the same case-insensitive substring rule every bus read's `--contains` applies. */
  contains?: string;
  /** Keep only live claims of this origin class — resource, message, team or board. */
  origin?: CoordinationOrigin;
  /** Keep only live claims scoped to this repo — the lowercase `owner/name` key `claim list --repo` applies: a `repo:`/`path:`/`pr:` claim key naming it, or a team claim whose recorded repo target equals it case-insensitively; `queue:` keys, `board:` claims and rows recording no repo never match. */
  repo?: string;
  /** Keep only live claims whose recorded `started` is at or after this cutoff — 15m, 2h, 1d, epoch ms or an ISO time, the same grammar `claim list --since` takes; claims keeping no start stamp never match. */
  since?: number;
  /** Keep only live claims whose recorded `started` is strictly before this cutoff on the same grammar — the exclusive upper bound composing with `since` into one [since, before) window, the same rule `claim list --before` applies. */
  before?: number;
  /** Keep only live claims that block the named feed job — the same declared-claim-key overlap `claim list --job` applies, resolved through the server-side work-feed read. */
  job?: string;
  /** Also join each claim with the announced feed jobs its keys block and report the feed read state. */
  jobs?: boolean;
  /** Keep only live claims that block at least one diverged feed job — the same `busWorkJobDivergedResult` verdict `claim list --diverged` and `work feed --diverged` apply, resolved through the same server-side work-feed read `job` shares; the ok result's `divergedJobs` counts how many feed jobs the verdict flagged. */
  diverged?: boolean;
  /** Keep only live claims that block at least one feed job whose newest retained `work.result` citation carries this outcome — the same status-blind outcome match `claim list --result` and every sibling bus read's `--result` apply, resolved through the same server-side work-feed read `job` shares; the ok result's `resultJobs` counts how many feed jobs carry a newest result with the outcome. */
  result?: WorkResultOutcome;
  /** Keep only live claims that block at least one feed job announced for this provider — the same provider verdict `claim list --provider` and every sibling work read's `--provider` apply, resolved through the same server-side work-feed read `job` shares; the ok result's `providerJobs` counts how many feed jobs carry the provider. */
  provider?: WorkJob['provider'];
  /** Keep only live claims that block at least one feed job sitting in this status — the same status verdict `claim list --status` and every sibling work read's `--status` apply, resolved through the same server-side work-feed read `job` shares; the ok result's `statusJobs` counts how many feed jobs carry the status. */
  status?: WorkJob['status'];
  /** Keep only live claims that block at least one feed job whose `work.post` announcement declared this dispatch tier — the same tier verdict `claim list --tier` and every sibling work read's `--tier` apply, resolved through the same server-side work-feed read `job` shares; a job announcing no dispatch spec never matches; the ok result's `tierJobs` counts how many feed jobs declared the tier. */
  tier?: WorkDispatch['tier'];
  /** Keep only live claims that block at least one feed job announced by this routing ref — the same announcer-owner verdict `claim list --announcer`, `work feed --owner` and `work claim-next --announcer` apply through the server-side `busWorkFeedOwnerMatcher` identity-label resolution; named `announcer` because `owner`/`excludeOwner` already name the claim holder on this read; the ok result's `announcerJobs` counts how many feed jobs the ref announced. */
  announcer?: string;
  /** Keep only live claims that block at least one feed job announced by a ref other than this one — the negative counterpart of `announcer`, the same `busWorkFeedOwnerMatcher` identity-label rule applied inverted `claim list --exclude-announcer` and `work feed --exclude-owner` keep; the ok result's `excludeAnnouncerJobs` counts how many feed jobs the ref did not announce. */
  excludeAnnouncer?: string;
  /** Keep only live claims that block at least one feed job whose announcement was addressed to this routing ref — the same `busWorkFeedPendingToMatcher` pending-to rule `claim list --to`, `work feed --to`, `work statuses --to` and `work claims --to` apply; the ok result's `toJobs` counts how many feed jobs the addressed rule matched. */
  to?: string;
  /** Keep only live claims that block at least one feed job whose announcement envelope carried this P0..P3 band — the same `envelope.priority` equality `claim list --priority` and every sibling work read's `--priority` apply; the ok result's `priorityJobs` counts how many feed jobs carry the band. */
  priority?: BusPriority;
  /** Keep only live claims that block at least one feed job announced to `group:<channel>:*` — the same room-prefix match `claim list --channel`, `work feed --channel`, `work statuses --channel` and `work claims --channel` apply; the ok result's `channelJobs` counts how many feed jobs the room prefix matched. */
  channel?: string;
  /** Keep only live claims that block at least one feed job announced under this exact `group:<room>:<topic>` topic — the same `groupAddressTopicOf` match `claim list --topic`, `work feed --topic`, `work statuses --topic` and `work claims --topic` apply, composing with `channel` into one room and one topic; the ok result's `topicJobs` counts how many feed jobs the topic matched. */
  topic?: string;
  /** Keep only live claims that block at least one feed job whose retained envelope citations include this wire id — the same `busWorkFeedJobCitesEnvelope` postId/statusId/result.id match `claim list --id`, `work feed --id`, `work statuses --id` and `work claims --id` apply; the ok result's `idJobs` counts how many feed jobs cite the envelope. */
  id?: string;
  /** Keep only the first `limit` claims of the filtered list in the store's own order; the result then reports `matched` (the filtered total before the slice) and `omitted` (the claims beyond the shown page) — the same page bound `phm agents bus claim list --limit` applies. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `key`
 * takes the same `parseClaimKey` grammar `work.claim` bodies and
 * `claim list --key` enforce, `owner` and `excludeOwner` the claim
 * store's printable-label bound, `contains` the shared bus `--contains`
 * bound (non-empty, at most `BUS_READ_CONTAINS_MAX`), `origin` the
 * COORDINATION_ORIGINS enum, `repo` the same `owner/name` slug grammar
 * `claim list --repo` and the work feed's `repo` filter share — normalized
 * through `busWorkFeedRepoKey` — `job` the feed `--job` printable-label
 * grammar, `since`/`before` the shared bus time grammar
 * resolved through `parseSince` — `since` inclusive and `before` exclusive
 * on the claim's recorded `started`, one [since, before) window — `jobs` and
 * `diverged` JSON booleans, `result` one WORK_RESULT_OUTCOMES member,
 * `provider` one PROVIDERS member, `status` one WORK_STATUSES member, `tier`
 * one WORK_TIERS member, `announcer` and `excludeAnnouncer` the feed
 * routing-label grammar `claim list --announcer`/`--exclude-announcer`
 * and `work claim-next --announcer`/`--exclude-announcer` share, `to` and
 * `id` the same feed routing-label grammar `claim list --to`/`--id` and
 * every sibling work read's `--to`/`--id` share, `priority` one
 * BUS_PRIORITIES member, `channel` and `topic` the bus channel-name grammar
 * `claim list --channel`/`--topic` and every sibling work read's
 * `--channel`/`--topic` share, and `limit` an integer page bound of
 * 1..BUS_CLAIMS_LIST_LIMIT_MAX.
 * Unknown keys, wrong types, caller roots and malformed values are all
 * refused before the store is touched.
 */
export function parseAgentBusClaimsArgs(args: Record<string, unknown>): AgentBusClaimsArgs | null {
  if (Object.keys(args).some(key => !CLAIMS_KEYS.has(key))) return null;
  const parsed: AgentBusClaimsArgs = {};
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
  }
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !JOB_LABEL.test(job)) return null;
    parsed.job = job;
  }
  const owner = args.owner;
  if (owner !== undefined) {
    if (typeof owner !== 'string' || !CLAIM_OWNER.test(owner)) return null;
    parsed.owner = owner;
  }
  const excludeOwner = args.excludeOwner;
  if (excludeOwner !== undefined) {
    if (typeof excludeOwner !== 'string' || !CLAIM_OWNER.test(excludeOwner)) return null;
    parsed.excludeOwner = excludeOwner;
  }
  const contains = args.contains;
  if (contains !== undefined) {
    if (typeof contains !== 'string' || contains.trim() === '' || contains.length > BUS_READ_CONTAINS_MAX) return null;
    parsed.contains = contains;
  }
  const origin = args.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string' || !(COORDINATION_ORIGINS as readonly string[]).includes(origin)) return null;
    parsed.origin = origin as CoordinationOrigin;
  }
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    parsed.repo = normalized;
  }
  const since = args.since;
  if (since !== undefined) {
    if (typeof since !== 'string') return null;
    const resolved = parseSince(since);
    if (resolved === null) return null;
    parsed.since = resolved;
  }
  const before = args.before;
  if (before !== undefined) {
    if (typeof before !== 'string') return null;
    const resolved = parseSince(before);
    if (resolved === null) return null;
    parsed.before = resolved;
  }
  const jobs = args.jobs;
  if (jobs !== undefined) {
    if (typeof jobs !== 'boolean') return null;
    parsed.jobs = jobs;
  }
  const diverged = args.diverged;
  if (diverged !== undefined) {
    if (typeof diverged !== 'boolean') return null;
    parsed.diverged = diverged;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result as WorkResultOutcome;
  }
  const provider = args.provider;
  if (provider !== undefined) {
    if (typeof provider !== 'string' || !providerSchema.safeParse(provider).success) return null;
    parsed.provider = provider as WorkJob['provider'];
  }
  const status = args.status;
  if (status !== undefined) {
    if (typeof status !== 'string' || !(WORK_STATUSES as readonly string[]).includes(status)) return null;
    parsed.status = status as WorkJob['status'];
  }
  const tier = args.tier;
  if (tier !== undefined) {
    if (typeof tier !== 'string' || !(WORK_TIERS as readonly string[]).includes(tier)) return null;
    parsed.tier = tier as WorkDispatch['tier'];
  }
  const announcer = args.announcer;
  if (announcer !== undefined) {
    if (typeof announcer !== 'string' || !JOB_LABEL.test(announcer)) return null;
    parsed.announcer = announcer;
  }
  const excludeAnnouncer = args.excludeAnnouncer;
  if (excludeAnnouncer !== undefined) {
    if (typeof excludeAnnouncer !== 'string' || !JOB_LABEL.test(excludeAnnouncer)) return null;
    parsed.excludeAnnouncer = excludeAnnouncer;
  }
  const to = args.to;
  if (to !== undefined) {
    if (typeof to !== 'string' || !JOB_LABEL.test(to)) return null;
    parsed.to = to;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority as BusPriority;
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
  const id = args.id;
  if (id !== undefined) {
    if (typeof id !== 'string' || !JOB_LABEL.test(id)) return null;
    parsed.id = id;
  }
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > BUS_CLAIMS_LIST_LIMIT_MAX) return null;
    parsed.limit = limit;
  }
  return parsed;
}

export interface AgentBusClaimsDeps {
  list?: (options: BusClaimsListOptions) => BusClaimsListResult;
}

interface AgentBusClaimsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared list union with the MCP envelope metadata on every member. */
export type AgentBusClaimsResult = AgentBusClaimsMeta & BusClaimsListResult;

/**
 * One claims listing through the shared `listBusClaims` read — the
 * identical read `phm agents bus claim list`, `fleet_bus_claims` and
 * `ashlr_agent_bus_claims` run, so live-row filtering, owner identity
 * matching, origin classes, the `repo` scope filter, the `started` time
 * window,
 * the `job` feed-job scope filter, the `diverged` feed-divergence filter,
 * the `result` feed-outcome filter, the `provider`/`status`/`tier`
 * feed-job attribute filters, the `announcer`/`excludeAnnouncer`
 * feed-job announcer-owner filters, the `to`/`priority`/`channel`/`topic`/
 * `id` feed-job announcement-envelope filters, the `jobs` feed join and the
 * `missing`/`available`/`unavailable` source honesty can never diverge
 * between the surfaces. Non-ok results pass through untouched:
 * `invalid` and `unavailable` keep their own status, `asOf` and `feed`
 * state, never an
 * invented empty claim list, and `ok` keeps `claims`, the resolved `owner`
 * match, the `feed` read state and the `job` resolution exactly as the
 * projection reports them.
 */
export async function readAgentBusClaims(
  args: AgentBusClaimsArgs,
  deps: AgentBusClaimsDeps = {},
): Promise<AgentBusClaimsResult> {
  const list = deps.list ?? listBusClaims;
  const result = list({
    ...(args.key === undefined ? {} : { key: args.key }),
    ...(args.owner === undefined ? {} : { owner: args.owner }),
    ...(args.excludeOwner === undefined ? {} : { excludeOwner: args.excludeOwner }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.origin === undefined ? {} : { origin: args.origin }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.since === undefined ? {} : { since: args.since }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.jobs === undefined ? {} : { jobs: args.jobs }),
    ...(args.diverged === undefined ? {} : { diverged: args.diverged }),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.provider === undefined ? {} : { provider: args.provider }),
    ...(args.status === undefined ? {} : { status: args.status }),
    ...(args.tier === undefined ? {} : { tier: args.tier }),
    ...(args.announcer === undefined ? {} : { announcer: args.announcer }),
    ...(args.excludeAnnouncer === undefined ? {} : { excludeAnnouncer: args.excludeAnnouncer }),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.topic === undefined ? {} : { topic: args.topic }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.limit === undefined ? {} : { limit: args.limit }),
  });
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_claims` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * claims listing verbatim — `missing` and `unavailable` keep their own
 * source rather than an invented empty list.
 */
export async function handleAgentBusClaimsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusClaimsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusClaims(parsed);
}
