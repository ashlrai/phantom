/**
 * Agent-bus work-claims journal MCP adapter: the durable per-envelope
 * work-claim read — `listBusWorkClaims`, the same read
 * `phm agents bus work claims` and the isolated fleet server's
 * `fleet_work_claims` serve. Every other bus tool reports claims only
 * inside its own slice — `ashlr_agent_bus_claims`/`fleet_bus_claims` lists
 * the live coordination leases the claim store keeps and drops a settled
 * row the moment release or complete splices it, `ashlr_agent_bus_work`'s
 * digest carries the claims one agent holds right now, and
 * `ashlr_agent_bus_inbox`/`fleet_agent_inbox` show the envelopes still
 * awaiting a claim — none answers "which envelopes did this agent claim,
 * and did each one finish" after the coordination mirror is gone. This
 * tool is the journal's own read: the `bus-work-claims` table
 * `mutateBusWorkClaim` writes one row per claimed bus receipt into,
 * retaining `completedAt` completion tombstones and lapsed `expired`
 * leases under the exact `<id>:<cursor>:<receivedAt>` receipt coordinates
 * until the receipt TTL sweeps them, narrowed by the same `state`
 * lifecycle filter, `owner`/`excludeOwner` identity-label match, `id`
 * exact-envelope match, `job` leased-body citation match, `key`
 * leased-body claim-key-overlap match, `bodyKind` leased-body
 * kind-discriminator match, `repo` leased-body repo-scope match, the leased
 * envelope's own `from`/`excludeFrom`/`to`/`with`/`channel`/`topic`
 * routing dims every sibling bus read applies, the leased envelope's own
 * `priority` band and body-citation `thread`/`inReplyTo`/`result` dims
 * the same sibling reads apply, `diverged` the shared feed-reconciliation
 * verdict over the resolved message's `job` annotation, `provider`,
 * `status` and `tier` the cited feed job's own closed-enum attributes
 * under the same verdicts every sibling work read applies,
 * `announcer`/`excludeAnnouncer` the cited feed job's announcer owner
 * under the same `busWorkFeedOwnerMatcher` identity-label resolution
 * `claim list --announcer`/`--exclude-announcer` apply, `since`/`before`
 * receivedAt window, `contains` row-text search and
 * `limit` honest page the CLI flags apply, with `source` keeping a
 * missing table verified-empty and an unreadable one `unavailable` —
 * never an invented empty list. Every row also carries `message`: the
 * live envelope its claim leased, resolved over the read's one bus scan
 * — resolved with the scrubbed summary, routing labels, body kind, job
 * citations and live feed state, `not-found` when the pinned generation
 * is gone, `unavailable` when the store cannot be read — so "which
 * envelopes did I claim, and did I finish them" answers what each claim
 * covered in the same read.
 *
 * Served twice off this one implementation: `fleet_work_claims` on the
 * isolated phantom-fleet server (through the `src/mcp/fleet-work-claims.ts`
 * shim) and `ashlr_agent_bus_work_claims` on the native `phm mcp` gateway
 * (`handleAgentBusWorkClaimsTool`), so the two surfaces can never disagree
 * on an argument rule, a filter's meaning or a page's honest counts.
 * Without it an MCP-connected agent on the native gateway could claim,
 * complete and release envelopes through `ashlr_agent_bus_work_write` and
 * read the live coordination table through `ashlr_agent_bus_claims` but
 * had no read answering "did I finish what I claimed" — the completed and
 * expired history the journal uniquely keeps — without shelling out to
 * `phm` or reaching for the isolated fleet server.
 *
 * `state` is the closed live|completed|expired lifecycle enum computed
 * against the read clock, `owner`/`excludeOwner` take the claim store's
 * own printable-label bound resolved through the server-side identity
 * registry with exact-label fallback, `id`/`job` and the leased-envelope
 * `from`/`excludeFrom`/`to`/`with` refs the printable routing-label
 * bound bus envelope ids share — the routing refs resolving through the
 * same registry under the identity-label rule every bus `--from`/`--to`
 * read applies, `with` additionally requiring `to` for the pairwise
 * exchange — `key` the v2 claim-key grammar `parseClaimKey` owns keeping
 * rows whose leased envelope declares a claim key overlapping it under
 * `claimKeysOverlap`, `channel`/`topic` the channel-name grammar matching the
 * leased recipient's `group:<room>:<topic>` address, `since`/`before` the shared
 * bus time grammar (15m, 2h, 1d, epoch ms or ISO) resolved to the
 * epoch-ms `receivedAt` window the CLI applies — `since` inclusive,
 * `before` exclusive — `contains` the shared `BUS_READ_CONTAINS_MAX`
 * needle over the row's rendered id/owner/state text and resolved
 * summary and `limit` an integer page
 * bound of 1..BUS_WORK_CLAIMS_LIMIT_MAX — every value is checked before
 * the store is touched, so an MCP client can never disagree with the CLI
 * about what a filter means. Read-only: no caller root, path or cwd is
 * accepted — the fleet root stays server-owned — and the tool never
 * claims, renews, completes or releases an envelope. Every journal field
 * is a structured label, stamp or count — the fencing token never leaves
 * `bus-work-claims.ts` — routing labels are data, never authenticated
 * identity, and the read grants no claim, post, send, dispatch or
 * execution authority.
 */
import {
  BUS_WORK_CLAIM_STATES, BUS_WORK_CLAIMS_LIMIT_MAX, listBusWorkClaims,
  type BusWorkClaimsListOptions, type BusWorkClaimsListResult,
} from './bus-work-claims-list.js';
import { agentChannelNameSchema } from './bus-identity.js';
import { BUS_READ_CONTAINS_MAX } from './bus-unified.js';
import { busWorkFeedRepoKey } from './bus-work-feed-read.js';
import { WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS, parseClaimKey, providerSchema,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from './bus-v2-schema.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { parseSince } from '../fleet/agent-messages.js';

/** The claim store's own owner-label bound — printable ASCII, 1–256 chars. */
const CLAIM_OWNER = /^[\x21-\x7e]{1,256}$/;

/** The printable routing-label bound bus envelope ids share — 1–128 chars;
 * `id`, `job` and the leased-envelope `from`/`excludeFrom`/`to`/`with`
 * refs all validate under it. */
const ENVELOPE_ID = /^[\x21-\x7e]{1,128}$/;

const WORK_CLAIMS_KEYS = new Set(['state', 'owner', 'excludeOwner', 'id', 'job', 'key', 'bodyKind', 'repo', 'from', 'excludeFrom', 'to', 'with',
  'channel', 'topic', 'priority', 'thread', 'inReplyTo', 'result', 'diverged', 'provider', 'status', 'tier', 'announcer', 'excludeAnnouncer',
  'since', 'before', 'contains', 'limit']);

export interface AgentBusWorkClaimsArgs {
  /** Keep only journal rows in this lifecycle state — live (lease still held), completed (settled with completedAt) or expired (lease lapsed unsettled); absent lists every retained row. */
  state?: string;
  /** Keep only rows whose claim owner matches this routing ref — a handle, `agent:<handle>`, stable id or alias resolved through the server-side registry, exact-label fallback when unresolvable. */
  owner?: string;
  /** Drop rows whose claim owner matches this routing ref — the same identity-label resolution `owner` applies, inverted; composes with `owner`. */
  excludeOwner?: string;
  /** Keep only the row journaled for this exact bus envelope id. */
  id?: string;
  /** Keep only rows whose leased envelope cites this job under the shared busBodyJobMatch citation rule — the feed jobId/taskId citation or the job:<id> thread bucket; a row whose message cannot be resolved names no provable citation and never matches. */
  job?: string;
  /** Keep only rows whose leased envelope declares a claim key overlapping this v2 claim key under `claimKeysOverlap` — the same overlap verdict `claim list --key` and claim acquire apply; a row whose message cannot be resolved names no provable claim keys and never matches. */
  key?: string;
  /** Keep only rows whose leased envelope's body carries this exact kind discriminator under the shared `busBodyKind` match every bus read's `--body-kind` applies — the v2 `kind` field, a worker-handoff assignment, a notice kind, a bus-transport v1 `protocol.kind` or a `type`/`schema` notice discriminator, exact and case-sensitive; a row whose message cannot be resolved or whose body carries no discriminator names no provable kind and never matches. */
  bodyKind?: string;
  /** Keep only rows whose leased envelope provably scopes to this `owner/name` repo — the same `busBodyRepoMatch` verdict every bus read's `--repo` applies: a `work.post` body's own `repo` slug equal case-insensitively, or any claim key the body declares repo-scoped to it (`repo:`/`path:`/`pr:` — `queue:` never matches); a row whose message cannot be resolved or whose body names no repo never matches. */
  repo?: string;
  /** Keep only rows whose leased envelope's `from` routing label matches this ref — a handle, agent:<handle>, stable id or alias resolved through the server-side registry into every label of that identity, exact-label fallback when unresolvable; a row whose message cannot be resolved names no provable sender and never matches. */
  from?: string;
  /** Drop rows whose leased envelope's `from` routing label matches this ref — the same identity-label resolution `from` applies, inverted; composes with `from`. */
  excludeFrom?: string;
  /** Keep only rows whose leased envelope's `to` routing label matches this ref — the same identity-label rule `from` applies on the recipient side; a group:<room>:<topic> address resolves to no identity so room-addressed mail never matches — `channel`/`topic` are its filters. */
  to?: string;
  /** Keep only the two-way exchange the `to` ref and this peer name — one endpoint a label of the `to` identity, the other a label of the peer, in either direction; requires `to` and replaces the `to` recipient predicate so both legs of the exchange list. */
  with?: string;
  /** Keep only rows whose leased envelope's `to` label carries `group:<name>:` — the same raw room prefix every bus read's channel filter matches. */
  channel?: string;
  /** Keep only rows whose leased envelope's `to` label is a well-formed `group:<room>:<topic>` address carrying this exact topic — the same groupAddressTopicOf match every bus read's topic filter applies, composing with `channel` into one room AND one topic. */
  topic?: string;
  /** Keep only rows whose leased envelope reports this exact P0..P3 band — the resolved message's own priority, the same envelope-band equality every bus read's priority filter applies; a row whose message cannot be resolved names no provable band and never matches. */
  priority?: BusPriority;
  /** Keep only rows whose leased envelope's body carries this exact v2 thread label under the kind-scoped `busBodyThread` match every bus read's thread filter applies — a note/context body's thread field; every other body kind and a note declaring none never matches. */
  thread?: string;
  /** Keep only rows whose leased envelope's body cites this envelope id through its own `inReplyTo` field — the same own-property exact match every bus read's in-reply-to filter applies, never the replyTo alias or a substring. */
  inReplyTo?: string;
  /** Keep only rows whose leased envelope's body is a work.result reporting this outcome — the same kind-scoped `busBodyResultOutcome` match every bus read's result filter applies; every other body kind and a work.result carrying no outcome never matches. */
  result?: WorkResultOutcome;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports `feed:'ok'` with a job `busWorkJobDivergedResult` flags diverged — the same reconciliation verdict `work feed --diverged`, `work statuses --diverged`, `claim list --diverged`, `work claim-next --diverged` and `work mine --diverged` apply, decided over the primary job citation's live feed state the row already carries; a row whose message cannot be resolved, names no primary job citation, or whose feed state cannot prove the verdict never matches. */
  diverged?: boolean;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports feed:'ok' with a job whose provider is this PROVIDERS member — the same verdict `work feed --provider`/`work statuses --provider` apply over the primary job citation's live feed state; a row whose message cannot be resolved, names no primary job citation, or whose feed state cannot prove the provider never matches. */
  provider?: string;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports feed:'ok' with a job whose status is this WORK_STATUSES member — the same verdict `work feed --status`/`work statuses --status` apply over the primary job citation's live feed state; a row whose message cannot be resolved, names no primary job citation, or whose feed state cannot prove the status never matches. */
  status?: string;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports feed:'ok' with a job whose announcement declared this WORK_TIERS dispatch tier — the same verdict `work feed --tier`/`work statuses --tier` apply; a job announcing no dispatch spec declares no tier and never matches, and a row whose message cannot be resolved, names no primary job citation, or whose feed state cannot prove the tier never matches either. */
  tier?: string;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports feed:'ok' with a job whose `owner` — the work.post announcement's sender, the job's announcer — matches this routing ref under the same `busWorkFeedOwnerMatcher` identity-label resolution `claim list --announcer`, `work claim-next --announcer` and the feed `--owner` apply, decided over the primary job citation's live feed state; named announcer because owner/excludeOwner already name the claim holder on this read, and a row whose message cannot be resolved, names no primary job citation, or whose feed state cannot prove the announcer never matches. */
  announcer?: string;
  /** Keep only rows whose leased envelope's resolved `job` feed annotation reports feed:'ok' with a job whose `owner` announcer label does NOT match this routing ref under the same `busWorkFeedOwnerMatcher` identity-label resolution `announcer` applies, inverted — the `claim list --exclude-announcer`/`work claim-next --exclude-announcer`/feed `--exclude-owner` counterpart; composes conjunctively with `announcer`, and a row naming no provable job satisfies neither verdict and never matches. */
  excludeAnnouncer?: string;
  /** Keep only rows whose `receivedAt` — the claimed envelope's arrival stamp — is at or after this cutoff: 15m, 2h, 1d, epoch ms or an ISO time, the same grammar `work claims --since` takes. */
  since?: number;
  /** Keep only rows whose `receivedAt` is strictly before this cutoff on the same grammar — the exclusive upper bound composing with `since` into one [since, before) window, the same rule `work claims --before` applies. */
  before?: number;
  /** Keep only rows whose rendered id, owner, state or resolved message summary carries this text — the same case-insensitive substring rule every bus read's `--contains` applies. */
  contains?: string;
  /** Keep only the first rows of the filtered order — newest `receivedAt` first — and report `matched`/`omitted`; the same page bound `work claims --limit` applies. */
  limit?: number;
}

/**
 * Runtime argument validation: low-level SDK servers never check the
 * tools/list schema, so the server re-validates on every call. `state`
 * takes the BUS_WORK_CLAIM_STATES lifecycle enum, `owner` and
 * `excludeOwner` the claim store's printable-label bound, `id`, `job`,
 * `bodyKind`, `thread`, `inReplyTo` and the leased-envelope
 * `from`/`excludeFrom`/`to`/`with` refs the printable routing-label
 * bound bus envelope ids share, `priority` the closed P0..P3 band enum,
 * `result` the WORK_RESULT_OUTCOMES vocabulary, `contains` the
 * shared bus `--contains` bound (non-empty, at most `BUS_READ_CONTAINS_MAX`),
 * `since`/`before` the shared bus time grammar resolved through
 * `parseSince` — `since` inclusive and `before` exclusive on the row's
 * `receivedAt`, one [since, before) window — and `limit` an integer page
 * bound of 1..BUS_WORK_CLAIMS_LIMIT_MAX. Unknown keys, wrong types, caller
 * roots and malformed values are all refused before the store is touched.
 */
export function parseAgentBusWorkClaimsArgs(args: Record<string, unknown>): AgentBusWorkClaimsArgs | null {
  if (Object.keys(args).some(key => !WORK_CLAIMS_KEYS.has(key))) return null;
  const parsed: AgentBusWorkClaimsArgs = {};
  const state = args.state;
  if (state !== undefined) {
    if (typeof state !== 'string' || !(BUS_WORK_CLAIM_STATES as readonly string[]).includes(state)) return null;
    parsed.state = state;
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
  const id = args.id;
  if (id !== undefined) {
    if (typeof id !== 'string' || !ENVELOPE_ID.test(id)) return null;
    parsed.id = id;
  }
  const job = args.job;
  if (job !== undefined) {
    if (typeof job !== 'string' || !ENVELOPE_ID.test(job)) return null;
    parsed.job = job;
  }
  // The leased-envelope routing refs share the printable routing-label
  // bound `id`/`job` validate under; `channel`/`topic` take the
  // channel-name grammar every bus read's room filters share.
  for (const key of ['from', 'excludeFrom', 'to', 'with'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !ENVELOPE_ID.test(value)) return null;
    parsed[key] = value;
  }
  // `with` binds the `to` ref into the pairwise exchange — with no
  // addressed agent there is no exchange for the peer to pair with, the
  // same refusal `listBusWorkClaims` returns `invalid` for on the CLI
  // path and every sibling `--with` read applies.
  if (parsed.with !== undefined && parsed.to === undefined) return null;
  for (const key of ['channel', 'topic'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !agentChannelNameSchema.safeParse(value).success) return null;
    parsed[key] = value;
  }
  // `key` takes the wider v2 claim-key grammar `parseClaimKey` owns — the
  // same validation `claim list --key` and `work statuses --key` apply —
  // not the printable routing-label bound `id`/`job` validate under.
  const claimKey = args.key;
  if (claimKey !== undefined) {
    if (typeof claimKey !== 'string' || parseClaimKey(claimKey) === undefined) return null;
    parsed.key = claimKey;
  }
  // `bodyKind` takes the same printable routing-label bound `id`/`job`
  // validate under — the kind discriminator is matched verbatim, never
  // parsed into a closed enum, so any printable value is a legal needle.
  const bodyKind = args.bodyKind;
  if (bodyKind !== undefined) {
    if (typeof bodyKind !== 'string' || !ENVELOPE_ID.test(bodyKind)) return null;
    parsed.bodyKind = bodyKind;
  }
  // `repo` takes the same owner/name slug grammar every bus read's `--repo`
  // validates through `busWorkFeedRepoKey`, normalized to the lowercase key
  // the match compares — the same rule `claim list --repo` parses under.
  const repo = args.repo;
  if (repo !== undefined) {
    if (typeof repo !== 'string') return null;
    const normalized = busWorkFeedRepoKey(repo);
    if (normalized === undefined) return null;
    parsed.repo = normalized;
  }
  // `priority` takes the closed P0..P3 band enum every bus read's
  // priority filter validates; `thread`/`inReplyTo` the printable
  // routing-label bound `id`/`job` validate under; `result` the
  // WORK_RESULT_OUTCOMES vocabulary the work feed's result filter
  // validates — a bad value is refused before the store is touched.
  const priority = args.priority;
  if (priority !== undefined) {
    if (typeof priority !== 'string' || !(BUS_PRIORITIES as readonly string[]).includes(priority)) return null;
    parsed.priority = priority as BusPriority;
  }
  for (const key of ['thread', 'inReplyTo'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !ENVELOPE_ID.test(value)) return null;
    parsed[key] = value;
  }
  const result = args.result;
  if (result !== undefined) {
    if (typeof result !== 'string' || !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) return null;
    parsed.result = result as WorkResultOutcome;
  }
  // `diverged` is the shared boolean reconciliation filter every sibling
  // work read takes — a non-boolean is refused before the store is touched.
  const diverged = args.diverged;
  if (diverged !== undefined) {
    if (typeof diverged !== 'boolean') return null;
    parsed.diverged = diverged;
  }
  // `provider`/`status`/`tier` are the cited feed job's closed-enum
  // attributes — PROVIDERS, WORK_STATUSES and WORK_TIERS, the same
  // vocabularies every sibling work read's feed-job filters validate.
  const provider = args.provider;
  if (provider !== undefined) {
    if (typeof provider !== 'string' || !providerSchema.safeParse(provider).success) return null;
    parsed.provider = provider;
  }
  const status = args.status;
  if (status !== undefined) {
    if (typeof status !== 'string' || !(WORK_STATUSES as readonly string[]).includes(status)) return null;
    parsed.status = status;
  }
  const tier = args.tier;
  if (tier !== undefined) {
    if (typeof tier !== 'string' || !(WORK_TIERS as readonly string[]).includes(tier)) return null;
    parsed.tier = tier;
  }
  // `announcer`/`excludeAnnouncer` are the cited feed job's announcer
  // routing refs — the printable routing-label bound `id`/`job` validate
  // under; they resolve through `busWorkFeedOwnerMatcher` inside the
  // shared read, never a closed enum.
  for (const key of ['announcer', 'excludeAnnouncer'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !ENVELOPE_ID.test(value)) return null;
    parsed[key] = value;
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
  const limit = args.limit;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > BUS_WORK_CLAIMS_LIMIT_MAX) return null;
    parsed.limit = limit;
  }
  return parsed;
}

export interface AgentBusWorkClaimsDeps {
  list?: (options: BusWorkClaimsListOptions) => BusWorkClaimsListResult;
}

interface AgentBusWorkClaimsMeta {
  schemaVersion: 1;
  snapshotKind: 'local-persisted';
  authority: 'none';
  generatedAt: string;
}

/** The shared list union with the MCP envelope metadata on every member. */
export type AgentBusWorkClaimsResult = AgentBusWorkClaimsMeta & BusWorkClaimsListResult;

/**
 * One work-claim journal listing through the shared `listBusWorkClaims`
 * read — the identical read `phm agents bus work claims`,
 * `fleet_work_claims` and `ashlr_agent_bus_work_claims` run, so
 * lifecycle-state filtering, owner identity matching, the `receivedAt`
 * window, the `contains` row-text rule, the newest-first order and the
 * `missing`/`available`/`unavailable` source honesty can never diverge
 * between the surfaces. Non-ok results pass through untouched:
 * `invalid` and `unavailable` keep their own status and `asOf`, never an
 * invented empty claim list, and `ok` keeps `claims`, the resolved
 * `owner`/`excludeOwner` matches and the `matched`/`omitted` page counts
 * exactly as the projection reports them.
 */
export async function readAgentBusWorkClaims(
  args: AgentBusWorkClaimsArgs,
  deps: AgentBusWorkClaimsDeps = {},
): Promise<AgentBusWorkClaimsResult> {
  const list = deps.list ?? listBusWorkClaims;
  const result = list({
    ...(args.state === undefined ? {} : { state: args.state }),
    ...(args.owner === undefined ? {} : { owner: args.owner }),
    ...(args.excludeOwner === undefined ? {} : { excludeOwner: args.excludeOwner }),
    ...(args.id === undefined ? {} : { id: args.id }),
    ...(args.job === undefined ? {} : { job: args.job }),
    ...(args.key === undefined ? {} : { key: args.key }),
    ...(args.bodyKind === undefined ? {} : { bodyKind: args.bodyKind }),
    ...(args.repo === undefined ? {} : { repo: args.repo }),
    ...(args.from === undefined ? {} : { from: args.from }),
    ...(args.excludeFrom === undefined ? {} : { excludeFrom: args.excludeFrom }),
    ...(args.to === undefined ? {} : { to: args.to }),
    ...(args.with === undefined ? {} : { with: args.with }),
    ...(args.channel === undefined ? {} : { channel: args.channel }),
    ...(args.topic === undefined ? {} : { topic: args.topic }),
    ...(args.priority === undefined ? {} : { priority: args.priority }),
    ...(args.thread === undefined ? {} : { thread: args.thread }),
    ...(args.inReplyTo === undefined ? {} : { inReplyTo: args.inReplyTo }),
    ...(args.result === undefined ? {} : { result: args.result }),
    ...(args.diverged === undefined ? {} : { diverged: args.diverged }),
    ...(args.provider === undefined ? {} : { provider: args.provider as WorkJob['provider'] }),
    ...(args.status === undefined ? {} : { status: args.status as WorkJob['status'] }),
    ...(args.tier === undefined ? {} : { tier: args.tier as WorkDispatch['tier'] }),
    ...(args.announcer === undefined ? {} : { announcer: args.announcer }),
    ...(args.excludeAnnouncer === undefined ? {} : { excludeAnnouncer: args.excludeAnnouncer }),
    ...(args.since === undefined ? {} : { since: args.since }),
    ...(args.before === undefined ? {} : { before: args.before }),
    ...(args.contains === undefined ? {} : { contains: args.contains }),
    ...(args.limit === undefined ? {} : { limit: args.limit }),
  });
  return {
    schemaVersion: 1 as const, snapshotKind: 'local-persisted' as const,
    authority: 'none' as const, generatedAt: new Date().toISOString(),
    ...result,
  };
}

/**
 * Execute one `ashlr_agent_bus_work_claims` call on the native gateway.
 * Malformed arguments come back as an `{ error }` refusal payload (the
 * native pipeline flags it `isError`); a well-formed call returns the
 * journal listing verbatim — `missing` and `unavailable` keep their own
 * source rather than an invented empty list.
 */
export async function handleAgentBusWorkClaimsTool(args: Record<string, unknown>): Promise<unknown> {
  const parsed = parseAgentBusWorkClaimsArgs(args);
  if (parsed === null) return { error: 'invalid' };
  return readAgentBusWorkClaims(parsed);
}
