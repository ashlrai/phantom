/**
 * `agents bus work statuses`: the durable per-job status registry — the
 * coordination `statuses` table every accepted `work.status` post writes
 * through `setWorkStatus`. One row per job id holds the last recorded
 * status, announcer, provider, repo and claim-key scope; unlike the work
 * feed's retained envelopes it survives feed retention, so "what status
 * did job X last report" stays answerable after the receipts roll off.
 * This read is the agent-facing view of that table: the same store
 * `agents bus status` counts and `claim list` joins claims against, but
 * listing the rows themselves. Every field is structured — job id, owner
 * label, provider, repo slug, claim keys, a `WORK_STATUSES` member and an
 * epoch-ms stamp — so a `--contains` match is always visible in the row
 * it selects and no free-text detail ever leaves the store. Rows sort
 * newest `updatedAt` first (job id breaks ties), the recency order a
 * status registry read wants; `source` keeps the store state honest —
 * `missing` is a verified-empty table, `unavailable` means statuses are
 * unknown, not absent. With `claims` the read also joins the live
 * coordination holds the same store read already carries — the
 * `work feed --claims` answer applied to the registry rows the feed no
 * longer projects, so a feed-forgotten job's declared scope still shows
 * who holds it and whether any key stays provably free. With `result` or
 * `diverged` it additionally joins the retained `work.result` citations
 * the feed projects — one `scanBusInbox` read over the same root — so
 * the durable registry answers "which feed-forgotten jobs reported an
 * outcome" (`result`) and "which reported a terminal outcome but were
 * never reconciled into a status" (`diverged`, the same
 * `busWorkDivergedResult` verdict every sibling bus read shares) even
 * after the job's own post and status receipts have rolled off; the
 * `results` coverage field keeps a partial retained scan honest. The
 * announcement-scoped filters — `to`/`with`/`priority`/`tier`/`channel`/
 * `topic`/`id` — join the same retained receipts through `readBusWorkFeed`
 * instead, so the durable registry answers "which feed-forgotten jobs
 * were announced to this agent, at this band, tier or group address, or
 * which job does this envelope id belong to" under the exact match rules
 * the feed's own filters apply; a row whose job the retained store no
 * longer projects never matches, and the `feed` coverage field keeps a
 * partial retained scan honest the same way.
 */
import { COORDINATION_STATUS_MAX_ROWS, listCoordination, type WorkStatusView } from './claim-store.js';
import { agentChannelNameSchema, readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busReadContains, busReadContainsMatch } from './bus-unified.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { busWorkFeedClaimOverlapIndex, busWorkFeedExchangeMatcher, busWorkFeedHoldIndex, busWorkFeedJobCitesEnvelope,
  busWorkFeedJobHold, busWorkJobResultSuffix, busWorkFeedPendingToMatcher, busWorkFeedRepoKey,
  busWorkDivergedResult, busWorkResultCitationIndex, readBusWorkFeed, BUS_FEED_OPEN_STATUSES, BUS_WORK_HOLDS_MAX,
  type BusWorkFeedClaims, type BusWorkFeedHold, type BusWorkFeedHoldCoverage, type BusWorkFeedJob } from './bus-work-feed-read.js';
import type { WorkFeedResultCitation } from './bus-work-feed.js';
import { scanBusInbox } from '../fleet/bus-inbox.js';
import { claimKeysOverlap, parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob } from './bus-v2-schema.js';

export interface BusWorkStatusesOptions {
  /** Coordination store root; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /** When set, only the row recorded for this exact job id. */
  job?: string;
  /**
   * When set, only rows whose announcer owner matches this routing ref — a
   * handle, `agent:<handle>`, stable id or alias. A ref that resolves
   * through the identity registry matches every label of that identity; an
   * unresolvable ref, or an unreadable registry, matches the exact owner
   * label only — the same rule `claim list --owner` applies.
   */
  owner?: string;
  /**
   * When set, drop rows whose announcer owner matches this routing ref —
   * the same identity-label resolution `owner` applies, inverted. Composes
   * with `owner`: a holder both included and excluded lists nothing.
   */
  excludeOwner?: string;
  /**
   * When set, keep only rows carrying at least one live coordination hold
   * whose recorded owner label matches this routing ref — the same
   * identity-label resolution `owner` applies, decided over the claims
   * join's hold set instead of the row's announcer: a handle,
   * `agent:<handle>`, stable id or alias matches every label of that
   * identity, and an unresolvable ref or unreadable registry keeps
   * exact-label matching, so unknown identity state never widens the
   * filter. This is the `work feed --holder` answer applied to the
   * durable registry — "which feed-forgotten jobs is this agent or seat
   * holding" is one filtered read after the feed's retained receipts roll
   * off. Implies the claims join (the hold verdict needs live holds), so
   * the result carries `claims` and the per-key annotations exactly like
   * `--claims`; a hold scan cut at `BUS_WORK_HOLDS_MAX` lists only the
   * holds it provably saw (`claims.truncated` reports the cut), never a
   * fabricated holder, and a verified-empty claims table is an honest
   * empty match. The match reads each hold's recorded `owner` label —
   * never the row's announcer — so it composes with `owner`/
   * `excludeOwner` as include-then-exclude like every other filter pair.
   */
  holder?: string;
  /** When set, only rows whose recorded status is this `WORK_STATUSES` member. */
  status?: string;
  /**
   * When set, only rows whose recorded provider is this `PROVIDERS` member —
   * the same closed enum and exact match `work feed --provider` validates
   * against, so "what status did one provider's jobs last report" is one
   * filtered read on both surfaces and the flag can never disagree about
   * what a provider name means.
   */
  provider?: string;
  /**
   * When set, only rows whose recorded repo equals this `owner/name` slug —
   * the same lowercase normalization `work feed --repo` and `claim list
   * --repo` apply; the stored repo is already a validated slug, so the
   * comparison is case-insensitive equality.
   */
  repo?: string;
  /**
   * When set, only rows whose declared claim keys overlap this v2 claim key
   * under `claimKeysOverlap` — the same overlap verdict `claim list --key`,
   * `claim list --jobs` and `claim acquire` apply, so "which feed-forgotten
   * jobs declare claim scope colliding with mine" is one filtered read on
   * the durable registry even after the feed's retained receipts roll off.
   * A `repo:` query matches rows declaring `repo:`/`path:` keys in that
   * repo, a `path:` query matches overlapping path globs in that repo plus
   * the covering whole-repo `repo:` claim, and `queue:`/`pr:` queries match
   * same-kind keys only — other kinds never cross, exactly the rule an
   * acquire enforces. The value is a validated claim key (`parseClaimKey`
   * rejects anything else); a well-formed key no row's declared scope
   * overlaps is an honest empty match. Needs no claims join: the match
   * reads each row's recorded `claimKeys`, never live holds.
   */
  claimKey?: string;
  /**
   * When set, only rows whose `updatedAt` lands at or after this epoch-ms
   * cutoff — the inclusive lower bound every bus read's `--since` applies.
   */
  since?: number;
  /**
   * When set, only rows whose `updatedAt` lands strictly before this
   * epoch-ms cutoff — the exclusive upper bound every bus read's `--before`
   * applies.
   */
  before?: number;
  /**
   * When set, keep only rows whose rendered fields carry this needle — the
   * same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, matched over the fields the list renders:
   * `jobId`, `owner`, `provider`, `repo`, `status` and each `claimKeys`
   * entry, so a match is always visible in the row it selects.
   */
  contains?: string;
  /**
   * When set, keep the first rows of the filtered order — newest
   * `updatedAt` first — and report `matched` (the filtered total before
   * the slice) and `omitted` (the rows beyond the shown page): the same
   * honest-truncation pair `claim list --limit` and the work feed's page
   * bound report, so a cut never passes a truncated slice off as the
   * whole registry.
   */
  limit?: number;
  /**
   * When true, join the same live coordination holds `work feed --claims`
   * annotates — the statuses and claims share the one coordination store
   * read, so the join costs no second store access. The result then
   * carries `claims` (`{source, holds, truncated}`: every live lease
   * blocking a listed row's declared claim keys, capped at
   * `BUS_WORK_HOLDS_MAX` with `truncated` marking the cut) and open-status
   * rows (`queued`/`rescheduled`, the `BUS_FEED_OPEN_STATUSES` set the
   * feed shares) report the same `freeKeys`/`heldKeys`/`claimable`
   * per-key coverage a feed job carries, so "which feed-forgotten jobs
   * still have claimable scope" — the question this registry exists to
   * answer after the feed's retained receipts roll off — is one read
   * instead of a `claim list --key` pass per declared key. Hold coverage
   * is complete whenever the table reads: `missing` is a verified-empty
   * claims table and `unavailable` never reaches an ok result (statuses
   * would be unknown too), so the per-key verdicts are never the
   * feed's `unknown` state — `truncated` still nulls `freeKeys` and can
   * null `claimable`. Rows of every other status keep only the raw holds:
   * `claimable` has no meaning off the open set, the same rule the feed
   * applies. Holds regroup under the shown page, so a hold never names a
   * row `--limit` hid.
   */
  claims?: boolean;
  /**
   * When true, keep only open-status rows that still declare claim scope —
   * the same `work feed --open` candidate rule applied to the durable
   * registry: `queued`/`rescheduled` rows (`BUS_FEED_OPEN_STATUSES`) with at
   * least one declared claim key, minus rows whose every declared key a
   * complete hold set provably blocks — incomplete hold coverage keeps the
   * candidate visible rather than guessing it free. Implies the claims
   * join (the coverage verdict needs live holds), so the result carries
   * `claims` and the per-key annotations exactly like `--claims`.
   */
  open?: true;
  /**
   * When true, keep only rows whose `claimable` verdict is provably true —
   * the same `work feed --claimable` rule: a declared claim key with no
   * shown live hold under complete coverage. Unknown or incomplete
   * coverage never counts as claimable, and a row off the open set never
   * carries the field, so it never matches — the same rule the feed
   * applies. Implies the claims join for the same reason `--open` does.
   */
  claimable?: true;
  /**
   * When set, keep only rows whose newest retained `work.result` citation
   * carries this `WORK_RESULT_OUTCOMES` member — the same outcome match
   * `work feed --result` applies to a feed job's `result` citation,
   * extended to the durable registry: a feed-forgotten job's dispatch can
   * still have reported an outcome the retained store proves. The match
   * reads each job's newest result in cursor order — the same citation
   * the feed records — never live holds, so it implies the retained-
   * envelope citation join (one `scanBusInbox` read beside the
   * coordination store) exactly like `--claims` implies the holds join.
   * A row with no retained result citation never matches: unknown stays
   * out of a positive filter, never counted as any outcome. The value is
   * a `WORK_RESULT_OUTCOMES` member; anything else answers `invalid`.
   */
  result?: string;
  /**
   * When true, keep only rows whose newest retained `work.result`
   * citation reports a terminal outcome (`complete`/`failed`) NEWER than
   * the row's last recorded status move while the row still reads
   * non-terminal — the same `busWorkDivergedResult` verdict `work feed
   * --diverged`, `claim list --diverged`, `claim-next --diverged`,
   * `work mine`'s jobs/announced markers and the unified inbox's
   * reconciliation items share, applied to the registry rows the feed no
   * longer projects: the dispatch already answered and only the
   * announcer can post the `work.status` that reconciles it. Implies the
   * same citation join `result` does. The verdict is evidence only — it
   * moves no status and grants no authority — and under partial retained
   * coverage (`results.skipped > 0`) a skipped row could have held a
   * newer report, so the answer is a proven floor the count qualifies,
   * the same convention every sibling bus read keeps.
   */
  diverged?: true;
  /**
   * When set, keep only rows whose job's retained `work.post` announcement
   * was addressed to this routing ref — the same pending-to rule `work
   * feed --to` applies: the literal label, every label of the identity it
   * resolves to, and `group:<channel>:<topic>` addresses of registry
   * channels that identity belongs to, minus that identity's own channel
   * posts. The match reads the retained feed job the row's job id names,
   * so it implies the feed join exactly like `result` implies the
   * citation join: a row whose announcement already rolled off the
   * retained store can never prove the match and never matches — unknown
   * stays out of a positive filter, never counted as addressed.
   */
  to?: string;
  /**
   * When set, keep only rows whose job's announcement forms the two-way
   * exchange this routing ref and one peer name — either direction on the
   * announcement's `to`/`owner` labels, the same `work feed --with` rule
   * every bus `--with` read shares. Requires `to` (with no addressed agent
   * there is no exchange for the peer to pair with); the exchange matcher
   * replaces the plain `to` match exactly like the feed's, so the pair
   * reads one filtered list. Implies the same feed join `to` does.
   */
  with?: string;
  /**
   * When set, keep only rows whose job's announcement envelope carried
   * this exact P0..P3 band — the same `envelope.priority` equality every
   * bus read's `--priority` applies, decided on the feed job's own
   * priority field. A `work.post` is the only body kind that announces a
   * job, so the band is always the announcement's own — a later status
   * posted at another band never rewrites it. Implies the feed join.
   */
  priority?: BusPriority;
  /**
   * When set, keep only rows whose job's announcement declared this
   * dispatch tier — the same `work feed --tier` match on the feed job's
   * `dispatch.tier`: a job whose announcement carried no dispatch spec
   * declares none and never matches. Implies the feed join.
   */
  tier?: WorkDispatch['tier'];
  /**
   * When set, keep only rows whose job's announcement address starts
   * `group:<channel>:` — the room's traffic under every topic, the same
   * raw-prefix match `work feed --channel` and `agents bus inbox
   * --channel` apply; the strict channel-name grammar validates the
   * value. Implies the feed join.
   */
  channel?: string;
  /**
   * When set, keep only rows whose job's announcement address is a
   * well-formed `group:<room>:<topic>` carrying this exact topic
   * component — the same `groupAddressTopicOf` match `work feed --topic`
   * and `work next --topic` apply, composing with `channel` into one room
   * AND one topic. Implies the feed join.
   */
  topic?: string;
  /**
   * When set, keep only rows whose job's retained envelope citations
   * include this wire id — the `work.post` announcement (`postId`), the
   * newest `work.status` receipt (`statusId`) or the newest `work.result`
   * receipt (`result.id`) the feed job cites, the same
   * `busWorkFeedJobCitesEnvelope` match `work feed --id` and the `work
   * mine` digest's job sections apply, extended to the durable registry:
   * "which feed-forgotten job does envelope X belong to" is one filtered
   * read after the receipts the feed page would hide have rolled off.
   * The match is exact wire-id equality, never a substring; a row whose
   * job the retained store no longer projects never matches — unknown
   * stays out of a positive filter. Implies the feed join.
   */
  id?: string;
}

/** The statuses registry's own row bound — a page can cover the whole table. */
export const BUS_WORK_STATUSES_LIMIT_MAX = COORDINATION_STATUS_MAX_ROWS;

/** How an `owner`/`excludeOwner`/`holder` filter resolved, so a label match is never mistaken for identity proof. */
export interface BusWorkStatusesOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means rows matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

/**
 * A status-registry row plus the per-key hold coverage a claims-joined
 * read annotates — the same tri-state fields a `work feed --claims` job
 * carries, present only on open-status rows (`queued`/`rescheduled`).
 */
export interface BusWorkStatusRow extends WorkStatusView {
  /** Present only on open-status rows when the read joined claims: declared claim keys with no shown live hold — null unless hold coverage is complete. */
  freeKeys?: string[] | null;
  /** Present only on open-status rows when the read joined claims: declared claim keys with at least one shown live hold — null when the hold set itself is unknown. */
  heldKeys?: string[] | null;
  /** Present only on open-status rows when the read joined claims: true — a declared key is provably free; false — every declared key is provably held; null — coverage cannot prove either way. */
  claimable?: boolean | null;
  /** Present only when the read joined retained `work.result` citations and the job has one: the newest result report in cursor order — the same citation a feed job's `result` carries. */
  result?: WorkFeedResultCitation;
  /** Present only when the read joined retained `work.result` citations and the `busWorkDivergedResult` verdict holds: the newest terminal result is newer than the row's last status move while the row still reads non-terminal — the `work feed --diverged` marker applied to the durable registry. */
  diverged?: true;
}

/** The retained-envelope citation join's coverage report — present only when `result`/`diverged` was given. */
export interface BusWorkStatusesResults {
  /** `missing` is a verified-empty retained store, `available` rows were scanned; `unavailable` never reaches an ok result since the filtered question cannot be proven. */
  source: 'missing' | 'available';
  /** Damaged retained rows the citation scan skipped — a skipped row could have held a newer report, so every result/divergence verdict is a proven floor the count qualifies. */
  skipped: number;
}

/** The retained work-feed join's coverage report — present only when an announcement-scoped filter (`to`/`with`/`priority`/`tier`/`channel`/`topic`/`id`) ran it. */
export interface BusWorkStatusesFeed {
  /** Damaged retained rows the feed scan skipped — a skipped `work.post`/`work.status`/`work.result` could have held the matching announcement or citation, so every announcement verdict is a proven floor the count qualifies, the same convention `results.skipped` keeps. */
  skipped: number;
}

export type BusWorkStatusesResult =
  | { status: 'ok'; source: 'missing' | 'available'; statuses: BusWorkStatusRow[]; asOf: string;
      owner?: BusWorkStatusesOwnerMatch; excludeOwner?: BusWorkStatusesOwnerMatch;
      /** Present only when `holder` was given: how the claim-holder ref resolved — the same `{ref, identity, registry}` report `owner`/`excludeOwner` carry. */
      holder?: BusWorkStatusesOwnerMatch;
      /** Present only when the read joined claims: the live coordination holds blocking listed rows' declared claim keys — `source` is the same store state the statuses report (`missing` verified-empty, `available` rows listed; `unavailable` never reaches an ok result since statuses share the store), `truncated` marks the `BUS_WORK_HOLDS_MAX` cut. */
      claims?: BusWorkFeedClaims;
      /** Present only when `result`/`diverged` was given: the retained-envelope citation join's coverage — `source` and the damaged-row `skipped` count, so a partial scan is never passed off as complete. */
      results?: BusWorkStatusesResults;
      /** Present only when an announcement-scoped filter (`to`/`with`/`priority`/`tier`/`channel`/`topic`/`id`) was given: the retained work-feed join's coverage — the damaged-row `skipped` count, so a partial scan is never passed off as complete. */
      feed?: BusWorkStatusesFeed;
      /** Rows the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched rows beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids share — the feed `--job` grammar: 1-128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

/** The status-row fields `contains` searches: the row's own rendered text, never a field the list hides. */
function busWorkStatusRowContains(row: WorkStatusView, needle: string): boolean {
  return busReadContainsMatch(row.jobId, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.provider, needle) ||
    busReadContainsMatch(row.repo, needle) ||
    busReadContainsMatch(row.status, needle) ||
    row.claimKeys.some(key => busReadContainsMatch(key, needle));
}

export function listBusWorkStatuses(options: BusWorkStatusesOptions = {}): BusWorkStatusesResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const job = options.job;
  if (job !== undefined && !JOB_LABEL.test(job)) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const holder = options.holder;
  if (holder !== undefined && !OWNER_LABEL.test(holder)) return { status: 'invalid', asOf };
  const status = options.status;
  if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) return { status: 'invalid', asOf };
  const provider = options.provider;
  if (provider !== undefined && !providerSchema.safeParse(provider).success) return { status: 'invalid', asOf };
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return { status: 'invalid', asOf };
  const claimKey = options.claimKey;
  if (claimKey !== undefined && parseClaimKey(claimKey) === undefined) return { status: 'invalid', asOf };
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_WORK_STATUSES_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  const resultOutcome = options.result;
  if (resultOutcome !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultOutcome)) {
    return { status: 'invalid', asOf };
  }
  // The announcement-scoped filters share the feed's grammars: `to`/`with`/
  // `id` take the printable routing-label bound feed job ids and addressed
  // refs share, `with` requires `to` like every bus `--with` read, `priority`
  // the BUS_PRIORITIES band, `tier` the WORK_TIERS enum and `channel`/`topic`
  // the strict bus channel-name grammar — a malformed value is invalid
  // before any store read, never a silently widened match.
  const to = options.to;
  if (to !== undefined && !JOB_LABEL.test(to)) return { status: 'invalid', asOf };
  const withPeer = options.with;
  if (withPeer !== undefined && (to === undefined || !JOB_LABEL.test(withPeer))) {
    return { status: 'invalid', asOf };
  }
  const priority = options.priority;
  if (priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priority)) {
    return { status: 'invalid', asOf };
  }
  const tier = options.tier;
  if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
    return { status: 'invalid', asOf };
  }
  const channel = options.channel;
  if (channel !== undefined && !agentChannelNameSchema.safeParse(channel).success) {
    return { status: 'invalid', asOf };
  }
  const topic = options.topic;
  if (topic !== undefined && !agentChannelNameSchema.safeParse(topic).success) {
    return { status: 'invalid', asOf };
  }
  const envelopeId = options.id;
  if (envelopeId !== undefined && !JOB_LABEL.test(envelopeId)) return { status: 'invalid', asOf };
  const listed = listCoordination(options.root, now);
  if (listed.source === 'unavailable') return { status: 'unavailable', asOf };
  let rows = [...listed.statuses];
  let ownerMatch: BusWorkStatusesOwnerMatch | undefined;
  let excludeOwnerMatch: BusWorkStatusesOwnerMatch | undefined;
  let holderMatch: BusWorkStatusesOwnerMatch | undefined;
  // One registry read serves all three owner-label filters; each reports how its ref resolved.
  const registryRead = owner === undefined && excludeOwner === undefined && holder === undefined ? undefined : readAgentRegistry({ root: options.root });
  const registry: AgentRegistry | undefined = registryRead?.status === 'ok' ? registryRead.registry : undefined;
  const registryState = registryRead === undefined ? 'missing' : registryRead.status === 'ok' ? registryRead.source : 'unavailable';
  const resolved = new Map<string, string | undefined>();
  const ownerId = (label: string): string | undefined => {
    if (!resolved.has(label)) resolved.set(label, registry === undefined ? undefined : resolveAgent(registry, label)?.id);
    return resolved.get(label);
  };
  // A ref that resolves through the registry matches every label of that
  // identity; an unresolvable ref or unreadable registry keeps exact-label
  // matching, so unknown identity state never widens or narrows a filter.
  const identityOf = (ref: string): string | undefined =>
    registry === undefined ? undefined : resolveAgent(registry, ref)?.id;
  if (owner !== undefined) {
    const identity = identityOf(owner);
    ownerMatch = { ref: owner, identity: identity ?? null, registry: registryState };
    rows = rows.filter(row => identity === undefined ? row.owner === owner : ownerId(row.owner) === identity);
  }
  if (excludeOwner !== undefined) {
    const identity = identityOf(excludeOwner);
    excludeOwnerMatch = { ref: excludeOwner, identity: identity ?? null, registry: registryState };
    rows = rows.filter(row => !(identity === undefined ? row.owner === excludeOwner : ownerId(row.owner) === identity));
  }
  // The holder ref resolves the same way but applies post-join — its verdict
  // reads live hold owner labels, not the row's announcer, so the filter runs
  // after the claims join below like --open/--claimable.
  const holderIdentity = holder === undefined ? undefined : identityOf(holder);
  if (holder !== undefined) {
    holderMatch = { ref: holder, identity: holderIdentity ?? null, registry: registryState };
  }
  if (job !== undefined) rows = rows.filter(row => row.jobId === job);
  if (status !== undefined) rows = rows.filter(row => row.status === status);
  if (provider !== undefined) rows = rows.filter(row => row.provider === provider);
  if (repo !== undefined) rows = rows.filter(row => row.repo.toLowerCase() === repo);
  if (claimKey !== undefined) rows = rows.filter(row => row.claimKeys.some(declared => claimKeysOverlap(claimKey, declared)));
  if (containsNeedle !== undefined) rows = rows.filter(row => busWorkStatusRowContains(row, containsNeedle));
  if (since !== undefined || before !== undefined) {
    rows = rows.filter(row =>
      (since === undefined || row.updatedAt >= since) && (before === undefined || row.updatedAt < before));
  }
  // The announcement-scoped filters (`to`/`with`/`priority`/`tier`/
  // `channel`/`topic`/`id`) read the retained work feed the same way
  // `result`/`diverged` read retained citations: one `readBusWorkFeed`
  // join over the same root, matched on the feed job the row's job id
  // names — the same `to`/`owner`/`priority`/`dispatch`/citation fields
  // the feed's own filters decide on, so the two surfaces can never
  // disagree about what an announcement filter means. A row whose job
  // the retained store no longer projects can never prove an
  // announcement match, so it never matches — unknown stays out of a
  // positive filter, never counted as addressed, urgent, tiered or
  // cited. A feed that cannot complete leaves the filtered question
  // unproven, so the whole read answers `unavailable` rather than a
  // statuses list that silently ignored the filter — the same honesty
  // the citation join keeps — and `feed.skipped` qualifies partial
  // coverage: a skipped retained row could have held the matching
  // announcement or citation, so every verdict is a proven floor the
  // count qualifies, the same convention `results.skipped` keeps.
  const wantsFeed = to !== undefined || withPeer !== undefined || priority !== undefined ||
    tier !== undefined || channel !== undefined || topic !== undefined || envelopeId !== undefined;
  let feed: BusWorkStatusesFeed | undefined;
  if (wantsFeed) {
    const read = readBusWorkFeed({ root: options.root, now: () => now });
    if (read.status !== 'ok') return { status: 'unavailable', asOf };
    feed = { skipped: read.skipped };
    const jobs = new Map<string, BusWorkFeedJob>(read.jobs.map(job => [job.id, job]));
    const toMatch = to === undefined ? undefined : busWorkFeedPendingToMatcher(to, { root: options.root });
    const withMatch = withPeer === undefined || to === undefined ? undefined
      : busWorkFeedExchangeMatcher(to, withPeer, { root: options.root });
    const channelPrefix = channel === undefined ? undefined : `group:${channel}:`;
    rows = rows.filter(row => {
      const job = jobs.get(row.jobId);
      return job !== undefined &&
        (withMatch !== undefined ? withMatch(job.to, job.owner)
          : toMatch === undefined || toMatch(job.to, job.owner)) &&
        (priority === undefined || job.priority === priority) &&
        (tier === undefined || job.dispatch?.tier === tier) &&
        (channelPrefix === undefined || job.to.startsWith(channelPrefix)) &&
        (topic === undefined || groupAddressTopicOf(job.to) === topic) &&
        (envelopeId === undefined || busWorkFeedJobCitesEnvelope(job, envelopeId));
    });
  }
  // Newest recorded status first — the recency order a status registry read
  // wants — with the job id breaking ties so the order is deterministic.
  rows.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 :
    a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
  // The claims join runs over every filtered row before the page slice —
  // the same hold build `work feed --claims` runs over its jobs — so the
  // coverage verdicts the annotations report never depend on where a
  // `--limit` page cut fell. Statuses and claims share this one
  // `listCoordination` read, so `listed.claims` is already in hand: `missing`
  // is a verified-empty claims table and `unavailable` returned above, which
  // is why the join's `source` can never be `unavailable` here the way the
  // feed's can (its claims live in a different store than its receipts).
  // `--open`/`--claimable`/`--holder` need the same join for their coverage
  // verdicts — the same `claims || open || claimable || holder` implication
  // `work feed` applies.
  const wantsClaims = options.claims === true || options.open === true || options.claimable === true
    || options.holder !== undefined;
  let claims: BusWorkFeedClaims | undefined;
  let annotated: BusWorkStatusRow[] = rows;
  let coverage: BusWorkFeedHoldCoverage = 'unknown';
  let heldByJob: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  if (wantsClaims) {
    const holds: BusWorkFeedHold[] = [];
    const emitted = new Set<string>();
    let truncated = false;
    // The shared overlap index buckets live rows once and memoizes each
    // distinct claim key's blocking rows — `coordinationRowBlocks` stays
    // the per-candidate oracle inside it, the same join the feed runs.
    const blockingRows = busWorkFeedClaimOverlapIndex(listed.claims.filter(row => row.live));
    outer: for (const row of rows) {
      for (const claimKey of row.claimKeys) {
        for (const claim of blockingRows(claimKey)) {
          // A damaged duplicate job id can list the same declared key twice;
          // the hold it produces is one live lease, so identical entries
          // emit once rather than double-counting the same blocker.
          const dedup = JSON.stringify([row.jobId, claimKey, claim.owner, claim.leaseUntil, claim.origin, claim.sourceId]);
          if (emitted.has(dedup)) continue;
          if (holds.length >= BUS_WORK_HOLDS_MAX) { truncated = true; break outer; }
          emitted.add(dedup);
          holds.push({ jobId: row.jobId, claimKey, owner: claim.owner, leaseUntil: claim.leaseUntil,
            origin: claim.origin, sourceId: claim.sourceId });
        }
      }
    }
    claims = { source: listed.source, holds, truncated };
    const index = busWorkFeedHoldIndex(claims);
    coverage = index.coverage;
    heldByJob = index.heldByJob;
    // Open rows carry the same per-key hold coverage a feed job reports;
    // every other status keeps only the raw holds — claimable has no
    // meaning there, the rule the feed applies to non-open jobs.
    annotated = rows.map(row => BUS_FEED_OPEN_STATUSES.has(row.status as WorkJob['status'])
      ? { ...row, ...busWorkFeedJobHold(row, heldByJob.get(row.jobId), coverage) }
      : row);
  }
  // `--open`/`--claimable`/`--holder` apply over the annotated rows — the
  // same candidate rules `work feed --open`/`--claimable`/`--holder` filter
  // feed jobs under, decided on the same coverage/heldByJob/hold-set
  // verdicts the claims join just computed (coverage is never 'unknown'
  // here since statuses share the claims store, but the rule keeps the
  // feed's shape so the two surfaces can never disagree). `--holder` keeps
  // rows carrying at least one live hold whose recorded owner label
  // satisfies the resolved identity — decided over the same bounded hold
  // set the join emitted, so a truncated scan lists only the holds it
  // provably saw and a verified-empty claims table is an honest empty
  // match, never a guessed holder.
  if (options.open === true || options.claimable === true || options.holder !== undefined) {
    const holderJobs = holder === undefined ? undefined : new Set(
      (claims?.holds ?? [])
        .filter(hold => holderIdentity === undefined ? hold.owner === holder : ownerId(hold.owner) === holderIdentity)
        .map(hold => hold.jobId));
    annotated = annotated.filter(row =>
      (options.open !== true || (BUS_FEED_OPEN_STATUSES.has(row.status as WorkJob['status'])
        && row.claimKeys.length > 0
        && (coverage !== 'complete' || row.claimKeys.some(key => !heldByJob.get(row.jobId)?.has(key))))) &&
      (options.claimable !== true || row.claimable === true) &&
      (holderJobs === undefined || holderJobs.has(row.jobId)));
  }
  // `result`/`diverged` join the retained `work.result` citations the feed
  // projects — one `scanBusInbox` read over the same root — so the durable
  // registry answers the outcome questions for jobs whose post/status
  // receipts already rolled off feed retention. `unavailable` means the
  // citation scan could not complete: the filtered question is unproven,
  // so the whole read reports unavailable rather than a statuses list
  // that silently ignored the filter — the same honesty `claim list
  // --diverged` keeps when its feed read cannot complete. `missing` is a
  // verified-empty retained store: no row can carry a citation, so the
  // filters honestly match nothing. The join annotates every surviving
  // row with its newest citation and divergence verdict before the
  // filters apply, so `matched`/`omitted` count them like every other
  // filter, and `results.skipped` qualifies a partial scan the same way
  // `claims.truncated` qualifies a partial hold set.
  let results: BusWorkStatusesResults | undefined;
  if (resultOutcome !== undefined || options.diverged === true) {
    const scan = scanBusInbox({ root: options.root, now: () => now });
    if (scan.source === 'unavailable') return { status: 'unavailable', asOf };
    const citations = busWorkResultCitationIndex(scan.rows);
    results = { source: scan.source, skipped: scan.skipped };
    annotated = annotated.map(row => {
      const citation = citations.get(row.jobId);
      const diverged = busWorkDivergedResult(citation, row.status, row.updatedAt);
      return { ...row,
        ...(citation === undefined ? {} : { result: citation }),
        ...(diverged ? { diverged: true as const } : {}) };
    }).filter(row =>
      (resultOutcome === undefined || row.result?.outcome === resultOutcome) &&
      (options.diverged !== true || row.diverged === true));
  }
  // The page bound applies last, over the fully filtered list, so `matched`/
  // `omitted` count exactly what the other filters kept — the same
  // honest-truncation pair `claim list --limit` reports.
  const page = limit === undefined ? { statuses: annotated } :
    { statuses: annotated.slice(0, limit), matched: annotated.length, omitted: annotated.length - Math.min(limit, annotated.length) };
  // Holds regroup under the shown page like `sliceBusWorkFeedView` does for
  // the feed: a hold never names a row `--limit` hid. The coverage verdicts
  // the annotations already carry stay computed over the full join — only
  // the displayed hold rows narrow.
  const shown = new Set(page.statuses.map(row => row.jobId));
  const resultClaims = claims === undefined ? undefined :
    { ...claims, holds: claims.holds.filter(hold => shown.has(hold.jobId)) };
  return { status: 'ok', source: listed.source, statuses: page.statuses, asOf,
    ...(resultClaims === undefined ? {} : { claims: resultClaims }),
    ...(results === undefined ? {} : { results }),
    ...(feed === undefined ? {} : { feed }),
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }),
    ...(holderMatch === undefined ? {} : { holder: holderMatch }) };
}

/** Human-readable status-registry lines shared by `phm agents bus work statuses` and `phm fleet work-statuses`: one line per row — job id, status, announcer owner, provider, repo, updated stamp, declared claim keys, the open-row `claimable` verdict, the newest retained `work.result` citation suffix and the `diverged` marker — then one `held` line per live coordination hold the claims join reported (regrouped under the shown page), then the `statuses=… source=…` summary carrying the claims/results/feed join coverage, the owner/excludeOwner/holder resolution reports, the matched/omitted page counts and the as-of stamp, so every surface renders the same registry identically. A non-ok result prints its own state line — `invalid` callers print their flag-specific usage message instead, the same split the agents bus dispatcher keeps. */
export function formatBusWorkStatuses(result: BusWorkStatusesResult): string[] {
  if (result.status !== 'ok') {
    return [`${result.status} statuses=unknown as-of=${result.asOf}`];
  }
  const lines = result.statuses.map(row =>
    `${row.jobId} status=${row.status} owner=${row.owner} provider=${row.provider} repo=${row.repo}` +
    ` updated=${new Date(row.updatedAt).toISOString()} keys=${row.claimKeys.length === 0 ? 'none' : row.claimKeys.join(',')}` +
    (row.claimable === undefined ? '' :
      ` claimable=${row.claimable === null ? 'unknown' : row.claimable ? 'yes' : 'no'}`) +
    (row.result === undefined ? '' : busWorkJobResultSuffix({ result: row.result })) +
    (row.diverged === true ? ' diverged' : ''));
  for (const hold of result.claims?.holds ?? []) {
    lines.push(`held ${hold.jobId} ${hold.claimKey} owner=${hold.owner} until=${new Date(hold.leaseUntil).toISOString()} origin=${hold.origin}`);
  }
  const ownerNote = result.owner === undefined ? '' :
    ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
  const excludeNote = result.excludeOwner === undefined ? '' :
    ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
  const holderNote = result.holder === undefined ? '' :
    ` holder=${result.holder.ref} identity=${result.holder.identity ?? 'label'} registry=${result.holder.registry}`;
  const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
  const claimsNote = result.claims === undefined ? '' :
    ` claims=${result.claims.source}${result.claims.truncated ? ':truncated' : ''}`;
  const resultsNote = result.results === undefined ? '' :
    ` results=${result.results.source}${result.results.skipped > 0 ? `:skipped=${result.results.skipped}` : ''}`;
  const feedNote = result.feed === undefined ? '' :
    ` feed=ok${result.feed.skipped > 0 ? `:skipped=${result.feed.skipped}` : ''}`;
  lines.push(`statuses=${result.statuses.length} source=${result.source}${claimsNote}${resultsNote}${feedNote}${ownerNote}${excludeNote}${holderNote}${pageNote} as-of=${result.asOf}`);
  return lines;
}
