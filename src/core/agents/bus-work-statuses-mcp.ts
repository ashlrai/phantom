/**
 * Agent-bus work-statuses registry MCP adapter: the durable per-job
 * status-registry read — `listBusWorkStatuses`, the same read
 * `phm agents bus work statuses` serves. Every other bus tool reports a
 * job's status only inside its own slice — `ashlr_agent_bus_work_feed`'s
 * job rows carry the newest retained `work.status` receipt's citation and
 * `ashlr_agent_bus_work`'s digest joins the same feed projection, while
 * `ashlr_agent_bus_status` counts the registry rows without listing them —
 * none answers "what status did job X last report" once the feed's
 * retained envelopes roll off, because the coordination `statuses` table
 * `setWorkStatus` upserts survives feed retention where the receipts do
 * not. This tool is the registry's own read: one row per job id holding
 * the last recorded status, announcer owner, provider, repo and declared
 * claim keys, narrowed by the same `job` exact-id, `status`
 * WORK_STATUSES-member, `provider` PROVIDERS-member, `repo`
 * owner/name-slug, `key` claim-key-overlap, `owner`/`excludeOwner`
 * identity-label, `holder` claim-holder, `since`/`before` updatedAt window, `contains` row-text
 * search, `open`/`claimable` candidate filters and `limit` honest page
 * the CLI flags apply, with `source`
 * keeping a missing table verified-empty and an unreadable one
 * `unavailable` — never an invented empty registry. `claims` joins the
 * same live coordination holds `fleet_work_feed --claims` annotates —
 * the statuses and claims share the one store read — so a feed-forgotten
 * job's declared scope still answers who holds it and whether any key
 * stays provably free: the result then carries `claims:{source,holds,
 * truncated}` and open-status rows report the feed's `freeKeys`/
 * `heldKeys`/`claimable` per-key coverage. `result` and `diverged`
 * extend the same join idea to the retained `work.result` citations the
 * feed projects: `result` keeps rows whose newest retained result
 * citation carries that one WORK_RESULT_OUTCOMES outcome and
 * `diverged` keeps rows whose newest retained terminal result
 * postdates the last status move while the row still reads
 * non-terminal — the `busWorkDivergedResult` verdict the feed, claim
 * list, claim-next, work mine and the unified inbox share — so "which
 * feed-forgotten jobs reported an outcome but were never reconciled"
 * is one filtered read on the durable registry; both imply the
 * retained-citation join, annotate each surviving row with its newest
 * citation and divergence verdict, and report `results:{source,skipped}`
 * coverage. `to`/`with`/`priority`/`tier`/`channel`/`topic`/`id` extend
 * the same join idea to the announcement evidence the feed projects:
 * they keep rows whose job's retained `work.post` announcement was
 * addressed to the ref (the pending-to rule), forms the named two-way
 * exchange (`with` requires `to`), carried that P0..P3 band or declared
 * dispatch tier, or was posted to that `group:<room>:<topic>` address —
 * plus rows whose job's retained envelope citations include the wire
 * `id` — under the exact match rules `work feed`'s own filters apply,
 * so "which feed-forgotten jobs were announced to me, at this band,
 * tier or group address, or which job does this envelope belong to" is
 * one filtered read on the durable registry; all imply the retained-
 * feed join and report `feed:{skipped}` coverage, a row whose job the
 * retained store no longer projects never matching.
 *
 * Served twice off this one implementation: `fleet_work_statuses` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-work-statuses.ts`
 * shim) and `ashlr_agent_bus_work_statuses` on the native `phm mcp` gateway
 * (`handleAgentBusWorkStatusesTool`), so the two surfaces can never disagree
 * on an argument rule, a filter's meaning or a page's honest counts.
 * Without it an MCP-connected agent that reads the work feed and claims
 * envelopes through `ashlr_agent_bus_work_write` had no read answering
 * "what status did job X last report" after the feed receipts rolled off —
 * the durable registry the `work.status` send itself writes — without
 * shelling out to `phm` or reaching for the isolated fleet server.
 *
 * `status` is the closed WORK_STATUSES enum, `provider` the closed
 * PROVIDERS enum `work feed`'s provider filter shares, `job` the printable
 * routing-label bound feed job ids share, `owner`/`excludeOwner` the
 * claim store's own printable-label bound resolved through the
 * server-side identity registry with exact-label fallback, `repo` the
 * same `owner/name` slug grammar `work feed --repo` and `claim list
 * --repo` apply — normalized through `busWorkFeedRepoKey` — `since`/
 * `before` the shared bus time grammar (15m, 2h, 1d, epoch ms or ISO)
 * resolved to the epoch-ms `updatedAt` window the CLI applies — `since`
 * inclusive, `before` exclusive — `contains` the shared
 * `BUS_READ_CONTAINS_MAX` needle over the row's rendered fields and
 * `limit` an integer page bound of 1..BUS_WORK_STATUSES_LIMIT_MAX — every
 * value is checked before the store is touched, so an MCP client can
 * never disagree with the CLI about what a filter means. Read-only: no
 * caller root, path or cwd is accepted — the coordination root stays
 * server-owned — and the tool never posts a `work.status`, acquires,
 * renews, releases or completes a claim. Every registry field is
 * structured — job id, owner label, provider, repo slug, claim keys, a
 * WORK_STATUSES member and an epoch-ms stamp; the free-text status detail
 * never leaves the store — routing labels are data, never authenticated
 * identity, and the read grants no claim, post, send, dispatch or
 * execution authority.
 */
import {
  BUS_WORK_STATUSES_LIMIT_MAX, listBusWorkStatuses,
  type BusWorkStatusesOptions, type BusWorkStatusesResult,
} from './bus-statuses.js';
import { BUS_READ_CONTAINS_MAX } from './bus-unified.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';
import { parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch } from './bus-v2-schema.js';

/** The claim store's own owner-label bound — printable ASCII, 1–256 chars. */
const CLAIM_OWNER = /^[\x21-\x7e]{1,256}$/;

/** The printable routing-label bound feed job ids and addressed refs share — 1–128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

const WORK_STATUSES_KEYS = new Set(['job', 'owner', 'excludeOwner', 'holder', 'status', 'provider', 'repo', 'key', 'since', 'before', 'contains', 'claims', 'open', 'claimable', 'result', 'diverged', 'to', 'with', 'priority', 'tier', 'channel', 'topic', 'id', 'limit']);

export interface AgentBusWorkStatusesArgs {
  /** Keep only the row recorded for this exact job id. */
  job?: string;
  /** Keep only rows whose announcer owner matches this routing ref — a handle, `agent:<handle>`, stable id or alias resolved through the server-side registry, exact-label fallback when unresolvable. */
  owner?: string;
  /** Drop rows whose announcer owner matches this routing ref — the same identity-label resolution `owner` applies, inverted; composes with `owner`. */
  excludeOwner?: string;
  /** Keep only rows carrying a live coordination hold whose recorded owner matches this routing ref — the same identity-label resolution `owner` applies over the claims join's hold set, the `work feed --holder`/`phm agents bus work statuses --holder` match; implies the claims join. */
  holder?: string;
  /** Keep only rows whose recorded status is this `WORK_STATUSES` member. */
  status?: string;
  /** Keep only rows whose recorded provider is this `PROVIDERS` member — the same closed enum and exact match `work feed`'s provider filter and `phm agents bus work statuses --provider` apply. */
  provider?: string;
  /** Keep only rows whose recorded repo equals this `owner/name` slug — the same lowercase normalization `work feed --repo` and `claim list --repo` apply. */
  repo?: string;
  /** Keep only rows whose declared claim keys overlap this v2 claim key under `claimKeysOverlap` — the same overlap verdict `claim list --key` and `claim acquire` apply; the same `phm agents bus work statuses --key` match. */
  key?: string;
  /** Keep only rows whose `updatedAt` is at or after this cutoff: 15m, 2h, 1d, epoch ms or an ISO time, the same grammar `work statuses --since` takes. */
  since?: number;
  /** Keep only rows whose `updatedAt` is strictly before this cutoff on the same grammar — the exclusive upper bound composing with `since` into one [since, before) window, the same rule `work statuses --before` applies. */
  before?: number;
  /** Keep only rows whose rendered job id, owner, provider, repo, status or claim keys carry this text — the same case-insensitive substring rule every bus read's `--contains` applies. */
  contains?: string;
  /** Join the live coordination holds blocking listed rows' declared claim keys — the same `work statuses --claims`/`fleet_work_feed --claims` join; open-status rows then report `freeKeys`/`heldKeys`/`claimable`. */
  claims?: boolean;
  /** Keep only open-status rows still declaring claim scope — the same `work statuses --open`/`work feed --open` candidate rule; implies the claims join. */
  open?: boolean;
  /** Keep only rows whose `claimable` verdict is provably true — the same `work statuses --claimable`/`work feed --claimable` rule; implies the claims join. */
  claimable?: boolean;
  /** Keep only rows whose newest retained `work.result` citation carries this `WORK_RESULT_OUTCOMES` member — the same `work statuses --result`/`work feed --result` outcome match on the durable registry; implies the retained-citation join and reports `results` coverage. */
  result?: string;
  /** Keep only rows whose newest retained terminal `work.result` citation postdates the last status move while the row still reads non-terminal — the same `work statuses --diverged`/`work feed --diverged` reconciliation verdict on the durable registry; implies the retained-citation join and reports `results` coverage. */
  diverged?: boolean;
  /** Keep only rows whose job's retained `work.post` announcement was addressed to this routing ref — the same pending-to rule `work feed --to`/`phm agents bus work statuses --to` applies; implies the retained-feed join and reports `feed` coverage. */
  to?: string;
  /** Keep only rows whose job's announcement forms the two-way exchange this ref and one peer name — requires `to`, the same `work feed --with`/`--to` rule; implies the retained-feed join and reports `feed` coverage. */
  with?: string;
  /** Keep only rows whose job's announcement envelope carried this P0..P3 band — the same `work feed --priority`/`phm agents bus work statuses --priority` match; implies the retained-feed join and reports `feed` coverage. */
  priority?: string;
  /** Keep only rows whose job's announcement declared this dispatch tier — the same `work feed --tier`/`phm agents bus work statuses --tier` match; implies the retained-feed join and reports `feed` coverage. */
  tier?: string;
  /** Keep only rows whose job's announcement address starts `group:<channel>:` — the same `work feed --channel`/`phm agents bus work statuses --channel` room match; implies the retained-feed join and reports `feed` coverage. */
  channel?: string;
  /** Keep only rows whose job's announcement address is a well-formed `group:<room>:<topic>` carrying this exact topic — the same `work feed --topic`/`phm agents bus work statuses --topic` match; implies the retained-feed join and reports `feed` coverage. */
  topic?: string;
  /** Keep only rows whose job's retained envelope citations include this wire id — the `work.post`/`work.status`/`work.result` receipts the feed job cites, the same `work feed --id`/`phm agents bus work statuses --id` match on the durable registry; implies the retained-feed join and reports `feed` coverage. */
  id?: string;
  /** Keep only the first rows of the filtered order — newest `updatedAt` first — and report `matched`/`omitted`; the same page bound `work statuses --limit` applies. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `job`
 * takes the printable routing-label bound feed job ids share, `owner`,
 * `excludeOwner` and `holder` the claim store's printable-label bound, `status`
 * the WORK_STATUSES enum, `repo` the same `owner/name` slug grammar the
 * work feed's `repo` filter shares — normalized through
 * `busWorkFeedRepoKey` — `key` the same v2 claim-key grammar `claim list
 * --key` and `claim acquire` validate through `parseClaimKey`, keeping
 * rows whose declared claim keys overlap it under `claimKeysOverlap` —
 * `contains` the shared bus `--contains` bound
 * (non-empty, at most `BUS_READ_CONTAINS_MAX`), `since`/`before` the
 * shared bus time grammar resolved through `parseSince` — `since`
 * inclusive and `before` exclusive on the row's `updatedAt`, one
 * [since, before) window — and `limit` an integer page bound of
 * 1..BUS_WORK_STATUSES_LIMIT_MAX. Unknown keys, wrong types, caller
 * roots and malformed values are all refused before the store is
 * touched.
 */
export function parseAgentBusWorkStatusesArgs(args: Record<string, unknown>): AgentBusWorkStatusesArgs | null {
  if (Object.keys(args).some(key => !WORK_STATUSES_KEYS.has(key))) return null;
  const parsed: AgentBusWorkStatusesArgs = {};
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
  const holder = args.holder;
  if (holder !== undefined) {
    if (typeof holder !== 'string' || !CLAIM_OWNER.test(holder)) return null;
    parsed.holder = holder;
  }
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
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    parsed.repo = normalized;
  }
  const key = args.key;
  if (key !== undefined) {
    if (typeof key !== 'string' || parseClaimKey(key) === undefined) return null;
    parsed.key = key;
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
  const contains = args.contains;
  if (contains !== undefined) {
    if (typeof contains !== 'string' || contains.trim() === '' || contains.length > BUS_READ_CONTAINS_MAX) return null;
    parsed.contains = contains;
  }
  const claims = args.claims;
  if (claims !== undefined) {
    if (typeof claims !== 'boolean') return null;
    if (claims) parsed.claims = true;
  }
  const open = args.open;
  if (open !== undefined) {
    if (typeof open !== 'boolean') return null;
    if (open) parsed.open = true;
  }
  const claimable = args.claimable;
  if (claimable !== undefined) {
    if (typeof claimable !== 'boolean') return null;
    if (claimable) parsed.claimable = true;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result;
  }
  const diverged = args.diverged;
  if (diverged !== undefined) {
    if (typeof diverged !== 'boolean') return null;
    if (diverged) parsed.diverged = true;
  }
  const to = args.to;
  if (to !== undefined) {
    if (typeof to !== 'string' || !JOB_LABEL.test(to)) return null;
    parsed.to = to;
  }
  const withPeer = args.with;
  if (withPeer !== undefined) {
    // `with`+`to` is the exchange read: with no addressed agent there is no
    // exchange for the peer to pair with — the same rule every bus `--with`
    // surface enforces before any store read.
    if (typeof withPeer !== 'string' || !JOB_LABEL.test(withPeer) || parsed.to === undefined) return null;
    parsed.with = withPeer;
  }
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority;
  }
  const tier = args.tier;
  if (tier !== undefined) {
    if (typeof tier !== 'string' || !(WORK_TIERS as readonly string[]).includes(tier)) return null;
    parsed.tier = tier;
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
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > BUS_WORK_STATUSES_LIMIT_MAX) return null;
    parsed.limit = limit;
  }
  return parsed;
}

export interface AgentBusWorkStatusesDeps {
  list?: (options: BusWorkStatusesOptions) => BusWorkStatusesResult;
}

interface AgentBusWorkStatusesMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared list union with the MCP envelope metadata on every member. */
export type AgentBusWorkStatusesResult = AgentBusWorkStatusesMeta & BusWorkStatusesResult;

/**
 * One work-status registry listing through the shared `listBusWorkStatuses`
 * read — the identical read `phm agents bus work statuses`,
 * `fleet_work_statuses` and `ashlr_agent_bus_work_statuses` run, so
 * job/status/repo filtering, owner identity matching, the `updatedAt`
 * window, the `contains` row-field rule, the newest-first order and the
 * `missing`/`available`/`unavailable` source honesty can never diverge
 * between the surfaces. Non-ok results pass through untouched:
 * `invalid` and `unavailable` keep their own status and `asOf`, never an
 * invented empty registry, and `ok` keeps `statuses`, the resolved
 * `owner`/`excludeOwner` matches and the `matched`/`omitted` page counts
 * exactly as the projection reports them.
 */
export async function readAgentBusWorkStatuses(
  args: AgentBusWorkStatusesArgs,
  deps: AgentBusWorkStatusesDeps = {},
): Promise<AgentBusWorkStatusesResult> {
  const list = deps.list ?? listBusWorkStatuses;
  const result = list({
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.owner === undefined ? {} : { owner: args.owner }),
    ...(args.excludeOwner === undefined ? {} : { excludeOwner: args.excludeOwner }),
    ...(args.holder === undefined ? {} : { holder: args.holder }),
    ...(args.status === undefined ? {} : { status: args.status }),
    ...(args.provider === undefined ? {} : { provider: args.provider }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.key === undefined ? {} : { claimKey: args.key }),
    ...(args.since === undefined ? {} : { since: args.since }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.claims === undefined ? {} : { claims: args.claims }),
    ...(args.open === true ? { open: true as const } : {}),
    ...(args.claimable === true ? { claimable: true as const } : {}),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.diverged === true ? { diverged: true as const } : {}),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.with === undefined ? {} : { with: args.with }),
    ...(args.priority === undefined ? {} : { priority: args.priority as BusPriority }),
    ...(args.tier === undefined ? {} : { tier: args.tier as WorkDispatch['tier'] }),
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
 * Execute one `ashlr_agent_bus_work_statuses` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * registry listing verbatim — `missing` and `unavailable` keep their own
 * source rather than an invented empty registry.
 */
export async function handleAgentBusWorkStatusesTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusWorkStatusesArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusWorkStatuses(parsed);
}
