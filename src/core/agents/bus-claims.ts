/**
 * Agent Bus v2 resource claims (docs/AGENT-BUS.md, "Claim protocol").
 * `work.claim` and `work.release` bodies are operations, not mail: they run
 * against the one coordination table (claim-store.ts) so overlap with
 * message-id, team and board leases is decided in one place. Claims coordinate
 * only; they grant no execution authority. The 64-hex fencing token is returned
 * to its acquirer and never appears in a conflict holder.
 */
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { z } from 'zod';
import { acquireCoordination, COORDINATION_MAX_ROWS, COORDINATION_ORIGINS, coordinationRowBlocks, listCoordination, renewCoordination, settleCoordination, type CoordinationOrigin, type CoordinationView } from './claim-store.js';
import { CLAIM_MAX_LEASE_MS, claimKeyRepoMatch, claimKeysOverlap, parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  workClaimBodySchema, workReleaseBodySchema,
  type Participant, type WorkDispatch, type WorkJob, type WorkResultOutcome } from './bus-v2-schema.js';
import { agentChannelNameSchema, readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { busReadContains, busReadContainsMatch } from './bus-unified.js';
import { BUS_FEED_OPEN_STATUSES, busWorkFeedExchangeMatcher, busWorkFeedHoldIndex, busWorkFeedJobCitesEnvelope, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey, busWorkJobDispatch,
  BUS_WORK_FEED_CONTAINS_MAX, busWorkJobDivergedResult, projectBusWorkFeedView, readBusWorkFeed,
  type BusWorkFeedHold, type BusWorkFeedJob, type BusWorkFeedReadResult } from './bus-work-feed-read.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { scrubSecrets } from '../util/scrub.js';

export interface BusClaimOptions {
  /** Coordination store root; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
}

export interface BusClaimsListOptions {
  /** Coordination store root; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /** When set, only live claims that would block an acquire of this key. */
  key?: string;
  /**
   * When set, only live claims owned by this routing ref — a handle,
   * `agent:<handle>`, stable id or alias. A ref that resolves through the
   * identity registry matches every label of that identity; an unresolvable
   * ref, or an unreadable registry, matches the exact owner label only.
   */
  owner?: string;
  /**
   * When set, drop live claims owned by this routing ref — the same
   * identity-label resolution `owner` applies, inverted: a handle,
   * `agent:<handle>`, stable id or alias that resolves through the identity
   * registry excludes every label of that identity; an unresolvable ref or
   * unreadable registry excludes the exact owner label only. Composes with
   * `owner` — a holder both included and excluded lists nothing.
   */
  excludeOwner?: string;
  /**
   * When set, keep only live claims whose row text carries this needle — the
   * same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, matched over every text field the claim row
   * renders: `key`, `owner`, `origin`, `sourceId` and the
   * `repo`/`branch`/`path` target fields — the same all-text-fields rule
   * `work claims --contains` (id, owner, state) and `work statuses
   * --contains` apply, so the holder label and claim class are searchable
   * here exactly as they are there, and a match is always visible in the
   * row it selects. The lease's numeric stamps stay out, the same
   * timestamp exclusion every sibling keeps.
   */
  contains?: string;
  /**
   * When set, keep only live claims whose recorded `started` — the lease's
   * ISO acquisition time, stable across renewals — is at or after this
   * epoch-ms cutoff: the same inclusive `>=` rule every bus read's `--since`
   * applies and the same field `work mine`'s claims section bounds. A claim
   * whose `started` is null or unparseable is unknown and never matches —
   * the same "unknown stays out" rule every other section's missing
   * timestamp follows.
   */
  since?: number;
  /**
   * When set, keep only live claims whose recorded `started` is strictly
   * before this epoch-ms cutoff — the exclusive upper bound composing with
   * `since` into one `[since, before)` window, the same rule every bus
   * read's `--before` applies. A null or unparseable `started` never
   * matches, and a claim still held but started inside the window stays
   * listed.
   */
  before?: number;
  /**
   * When set, only live claims of this origin class — `resource` for v2
   * work.claim leases, `message` for bus message-id claims, `team` for
   * team leases and `board` for board task claims. Queue path
   * observations are never live and never list. Anything outside
   * `COORDINATION_ORIGINS` answers `invalid`.
   */
  origin?: CoordinationOrigin;
  /**
   * When set, keep only live claims scoped to this repo — an `owner/name`
   * slug normalized through `busWorkFeedRepoKey`, the same lowercase key
   * the work feed's `--repo` and `work claim-next --repo` filters apply:
   * a `repo:`, `path:` or `pr:` claim key naming it, or a `team` claim
   * whose recorded repo target equals it case-insensitively — the same
   * comparison `teamHitsKey` applies between a team target and a bus
   * claim key. `queue:` keys, `board:` keys and claims recording no repo
   * name no provable repo and never match — a claim whose scope cannot be
   * proven to sit inside the repo stays out rather than being guessed in.
   * A value that is not an `owner/name` slug answers `invalid`.
   */
  repo?: string;
  /**
   * When true, join each returned claim with the announced work-feed jobs its
   * keys block (the reverse of `work feed --claims`). Read-only; an
   * unreadable feed reports its state and leaves `jobs` absent — blocked work
   * stays unknown, never an empty list.
   */
  jobs?: boolean;
  /**
   * When set, keep only live claims that block the named feed job — the same
   * `coordinationRowBlocks` overlap the feed's holds join and `key` apply,
   * decided over every claim key the job's `work.post` announcement declared.
   * The job's declared scope resolves through the same work-feed read `jobs`
   * performs, and the read's state is always reported as `feed` when `job` is
   * given. A feed read that cannot complete leaves the job's scope unknown:
   * while claims remain listed the read answers `unavailable` with `feed`
   * carrying the feed's own state — never an unfiltered list or an invented
   * empty one — and a claim table already empty keeps its proven-empty list
   * under the reported `feed` state. A feed that reads ok but announces no
   * such job leaves the list provably empty (`job.announced:false`) — nothing
   * announced declares no scope a claim could block.
   */
  job?: string;
  /**
   * When true, keep only live claims that block at least one DIVERGED feed
   * job — a job whose newest retained `work.result` citation reports a
   * terminal outcome (`complete`/`failed`) newer than the job's last status
   * move while the job still reads open, the same `busWorkJobDivergedResult`
   * verdict `work feed --diverged` and the unified inbox's reconciliation
   * items apply: reported evidence the announcer never turned into a
   * `work.status`, so the job still reads open while its dispatch already
   * answered. The filter narrows through the same `coordinationRowBlocks`
   * overlap `job` applies, decided over every claim key every diverged
   * job's `work.post` announcement declared — "which live claims may be
   * holding work that already reported an outcome" is one read instead of
   * a `work feed --diverged` page followed by a `claim list --job` per
   * hit. It composes conjunctively with `job`: a claim must block the
   * named job AND a diverged one, so `--job` on a job that never diverged
   * lists nothing. The same work-feed read serves `jobs`, `job` and
   * `diverged`, so `feed` reports its state whenever any was requested;
   * a feed that cannot complete while claims remain listed answers
   * `unavailable` with `feed` carrying the feed's own state — the diverged
   * set is as unknown as the named job's scope — and a claim table already
   * empty keeps its proven-empty list. A feed that reads ok with no
   * diverged jobs leaves the list provably empty: no announced job carries
   * the pending-reconciliation verdict, so no claim can block one. The ok
   * result's `divergedJobs` reports how many feed jobs the verdict flagged,
   * so an empty page distinguishes "nothing diverged" from "diverged work
   * no live claim blocks".
   */
  diverged?: boolean;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * NEWEST retained `work.result` citation carries this `WORK_RESULT_OUTCOMES`
   * member — the same outcome match `work feed --result`, `work statuses
   * --result`, `work claims --result`, `work claim-next --result` and
   * `work mine --result` apply, decided here over the announced jobs the
   * feed read already joins: "which live claims are still holding work
   * that already reported an outcome" is one read instead of a
   * `work feed --result` page followed by a `claim list --job` per hit —
   * the stale-hold audit `--diverged` cannot answer, since the outcome
   * match is status-blind: a reconciled terminal result (a `done` status
   * already posted) and an unreconciled one both match, and the
   * in-flight `reserved`/`admitted` outcomes match too. It composes
   * conjunctively with `job` and `diverged`: a claim must block the named
   * job AND a diverged one AND a job reporting this outcome, so each
   * filter narrows the same overlap scope the others apply. The same
   * work-feed read serves `jobs`, `job`, `diverged` and `result`, so
   * `feed` reports its state whenever any was requested; a feed that
   * cannot complete while claims remain listed answers `unavailable` with
   * `feed` carrying the feed's own state — the outcome set is as unknown
   * as the named job's scope — and a claim table already empty keeps its
   * proven-empty list. A feed that reads ok with no job reporting the
   * outcome leaves the list provably empty: no announced job carries the
   * citation, so no claim can block one — a job with no retained result
   * never matches, unknown staying out of a positive filter. The ok
   * result's `resultJobs` reports how many feed jobs carry a newest
   * result with this outcome, so an empty page distinguishes "nothing
   * reported that outcome" from "reported work no live claim blocks". The
   * value is a `WORK_RESULT_OUTCOMES` member; anything else answers
   * `invalid`.
   */
  result?: WorkResultOutcome;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * provider is this PROVIDERS member — the provider the job's `work.post`
   * announcement resolved to (the post's own value or the announcer's
   * newest registered runtime), the same verdict `work feed --provider`,
   * `work statuses --provider` and `work claims --provider` apply,
   * decided over the announced jobs the feed read already joins: "which
   * live claims are still holding work announced for provider X" is one
   * read instead of a `work feed --provider` page followed by a
   * `claim list --job` per hit. It composes conjunctively with `job`,
   * `diverged` and `result`: each feed filter an independent "blocks at
   * least one job in its set" predicate over the same
   * `coordinationRowBlocks` overlap scope the others narrow. The same
   * work-feed read serves `jobs`, `job`, `diverged`, `result`,
   * `provider`, `status` and `tier`, so `feed` reports its state whenever
   * any was requested; a feed that cannot complete while claims remain
   * listed answers `unavailable` with `feed` carrying the feed's own
   * state — the provider set is as unknown as the named job's scope — and
   * a claim table already empty keeps its proven-empty list. A feed that
   * reads ok with no job announced for the provider leaves the list
   * provably empty: nothing announced carries the provider, so no claim
   * can block one — an ok feed projects a provider for every job, so the
   * match is never a guess. The ok result's `providerJobs` reports how
   * many feed jobs carry the provider, so an empty page distinguishes
   * "nothing announced for that provider" from "announced work no live
   * claim blocks". The value is a PROVIDERS member; anything else answers
   * `invalid`.
   */
  provider?: WorkJob['provider'];
  /**
   * When set, keep only live claims that block at least one feed job whose
   * status is this WORK_STATUSES member — the job's newest accepted
   * `work.status` receipt's state, the same verdict `work feed --status`,
   * `work statuses --status` and `work claims --status` apply, decided
   * over the announced jobs the feed read already joins: "which live
   * claims are still holding work currently blocked, failed or still
   * queued" is one read instead of a `work feed --status` page followed
   * by a `claim list --job` per hit — the stale-hold and stuck-work audit
   * the attribute joins exist for. It composes conjunctively with `job`,
   * `diverged`, `result` and `provider`: each feed filter an independent
   * "blocks at least one job in its set" predicate over the same
   * `coordinationRowBlocks` overlap scope the others narrow. The same
   * work-feed read serves `jobs`, `job`, `diverged`, `result`,
   * `provider`, `status` and `tier`, so `feed` reports its state whenever
   * any was requested; a feed that cannot complete while claims remain
   * listed answers `unavailable` with `feed` carrying the feed's own
   * state — the status set is as unknown as the named job's scope — and a
   * claim table already empty keeps its proven-empty list. A feed that
   * reads ok with no job in the status leaves the list provably empty:
   * nothing announced sits in that state, so no claim can block one. The
   * ok result's `statusJobs` reports how many feed jobs carry the status,
   * so an empty page distinguishes "nothing announced in that state" from
   * "work in that state no live claim blocks". The value is a
   * WORK_STATUSES member; anything else answers `invalid`.
   */
  status?: WorkJob['status'];
  /**
   * When set, keep only live claims that block at least one feed job whose
   * announcement declared this dispatch tier — the `work.post` body's own
   * `dispatch.tier`, the same verdict `work feed --tier`, `work statuses
   * --tier` and `work claims --tier` apply, decided over the announced
   * jobs the feed read already joins: "which live claims are still holding
   * frontier-tier or fast-lane work" is one read instead of a `work feed
   * --tier` page followed by a `claim list --job` per hit. A job
   * announcing no dispatch spec declares no tier and never matches, the
   * same "unknown stays out" rule the feed keeps. It composes
   * conjunctively with `job`, `diverged`, `result`, `provider` and
   * `status`: each feed filter an independent "blocks at least one job in
   * its set" predicate over the same `coordinationRowBlocks` overlap scope
   * the others narrow. The same work-feed read serves `jobs`, `job`,
   * `diverged`, `result`, `provider`, `status` and `tier`, so `feed`
   * reports its state whenever any was requested; a feed that cannot
   * complete while claims remain listed answers `unavailable` with `feed`
   * carrying the feed's own state — the tier set is as unknown as the
   * named job's scope — and a claim table already empty keeps its
   * proven-empty list. A feed that reads ok with no job declaring the
   * tier leaves the list provably empty: nothing announced carries the
   * tier, so no claim can block one. The ok result's `tierJobs` reports
   * how many feed jobs declared the tier, so an empty page distinguishes
   * "nothing announced at that tier" from "tier-declared work no live
   * claim blocks". The value is a WORK_TIERS member; anything else
   * answers `invalid`.
   */
  tier?: WorkDispatch['tier'];
  /**
   * When set, keep only live claims that block at least one feed job
   * announced by this routing ref — the announcer-owner verdict
   * `work feed --owner`, `work statuses --owner` and `work claim-next
   * --announcer` apply through the same `busWorkFeedOwnerMatcher`
   * identity-label rule, decided over the announced jobs the feed read
   * already joins: "which live claims are still holding work agent X
   * announced" is one read instead of a `work feed --owner` page followed
   * by a `claim list --job` per hit. It composes conjunctively with `job`,
   * `diverged`, `result`, `provider`, `status` and `tier`: each feed
   * filter an independent "blocks at least one job in its set" predicate
   * over the same `coordinationRowBlocks` overlap scope the others
   * narrow. The same work-feed read serves `jobs`, `job`, `diverged`,
   * `result`, `provider`, `status`, `tier`, `announcer` and
   * `excludeAnnouncer`, so `feed` reports its state whenever any was
   * requested; a feed that cannot complete while claims remain listed
   * answers `unavailable` with `feed` carrying the feed's own state —
   * the announcer set is as unknown as the named job's scope — and a
   * claim table already empty keeps its proven-empty list. A feed that
   * reads ok with no job announced by the ref leaves the list provably
   * empty: nothing announced carries the announcer, so no claim can block
   * one. The ok result's `announcerJobs` reports how many feed jobs the
   * ref announced, so an empty page distinguishes "nothing announced by
   * that agent" from "announced work no live claim blocks". Named
   * `announcer`, not `owner`, because `owner`/`excludeOwner` already name
   * the claim holder on this read — the same disambiguation
   * `work claim-next --announcer` keeps against its lease `--owner`. The
   * value takes the feed routing-label bound `work claim-next
   * --announcer` and the feed `--owner` filter share; anything else
   * answers `invalid`.
   */
  announcer?: string;
  /**
   * When set, keep only live claims that block at least one feed job
   * announced by a ref OTHER than this one — the negative counterpart of
   * `announcer`, the same `busWorkFeedOwnerMatcher` identity-label rule
   * applied inverted exactly as the feed `--exclude-owner` filter
   * inverts `ownerMatch`: "which live claims hold work agent X did NOT
   * announce" is one filtered read, so an agent auditing stale holds can
   * exclude its own announcements and see only the work others posted.
   * It composes conjunctively with `announcer` and every other feed
   * filter: each is an independent "blocks at least one job in its set"
   * predicate over the same `coordinationRowBlocks` overlap scope, so a
   * claim blocking both an X-announced and a non-X-announced job lists
   * under both. The same work-feed read serves `jobs`, `job`, `diverged`,
   * `result`, `provider`, `status`, `tier`, `announcer` and
   * `excludeAnnouncer`, so `feed` reports its state whenever any was
   * requested; a feed that cannot complete while claims remain listed
   * answers `unavailable` with `feed` carrying the feed's own state — the
   * excluded-announcer set is as unknown as the named job's scope — and a
   * claim table already empty keeps its proven-empty list. A feed that
   * reads ok with every job announced by the ref leaves the list provably
   * empty: no announced job sits outside the exclusion, so no claim can
   * block one. The ok result's `excludeAnnouncerJobs` reports how many
   * feed jobs the ref did NOT announce, so an empty page distinguishes
   * "everything announced was theirs" from "others' announced work no
   * live claim blocks". The value takes the feed routing-label bound
   * `work claim-next --exclude-announcer` and the feed `--exclude-owner`
   * filter share; anything else answers `invalid`.
   */
  excludeAnnouncer?: string;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * `work.post` announcement was addressed to this routing ref — the
   * pending-to verdict `work feed --to`, `work statuses --to` and `work
   * claims --to` apply through the same `busWorkFeedPendingToMatcher`
   * identity-label rule, decided over the announced jobs the feed read
   * already joins: "which live claims are still holding work addressed to
   * me or my channels" is one read instead of a `work feed --to` page
   * followed by a `claim list --job` per hit. It composes conjunctively
   * with every other feed filter — each is an independent "blocks at least
   * one job in its set" predicate over the same `coordinationRowBlocks`
   * overlap scope the others narrow. The same work-feed read serves every
   * feed filter, so `feed` reports its state whenever any was requested; a
   * feed that cannot complete while claims remain listed answers
   * `unavailable` with `feed` carrying the feed's own state — the
   * addressed set is as unknown as the named job's scope — and a claim
   * table already empty keeps its proven-empty list. A feed that reads ok
   * with no job addressed to the ref leaves the list provably empty:
   * nothing announced carries the address, so no claim can block one. The
   * ok result's `toJobs` reports how many feed jobs the ref was addressed
   * on, so an empty page distinguishes "nothing addressed to that agent"
   * from "addressed work no live claim blocks". The value takes the feed
   * routing-label bound `work claim-next --to` shares; anything else
   * answers `invalid`.
   */
  to?: string;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * `work.post` announcement envelope carried this exact P0..P3 band — the
   * same `envelope.priority` equality `work feed --priority`, `work
   * statuses --priority` and `work claims --priority` apply, decided over
   * the announced jobs the feed read already joins: "which live claims are
   * still holding urgent work" is one read instead of a `work feed
   * --priority` page followed by a `claim list --job` per hit. It
   * composes conjunctively with every other feed filter — each is an
   * independent "blocks at least one job in its set" predicate over the
   * same `coordinationRowBlocks` overlap scope the others narrow. A job
   * record carrying no priority never matches a positive filter — unknown
   * stays out, never counted as any band. The same work-feed read serves
   * every feed filter, so `feed` reports its state whenever any was
   * requested; a feed that cannot complete while claims remain listed
   * answers `unavailable` with `feed` carrying the feed's own state — the
   * band set is as unknown as the named job's scope — and a claim table
   * already empty keeps its proven-empty list. A feed that reads ok with
   * no job at the band leaves the list provably empty: nothing announced
   * carries the priority, so no claim can block one. The ok result's
   * `priorityJobs` reports how many feed jobs carry the band, so an empty
   * page distinguishes "nothing announced at that priority" from
   * "priority work no live claim blocks". The value is a BUS_PRIORITIES
   * member; anything else answers `invalid`.
   */
  priority?: BusPriority;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * `work.post` announcement `to` carries `group:<channel>:` — the room's
   * whole traffic under every topic, the same raw-prefix match `work feed
   * --channel`, `work statuses --channel`, `work claims --channel` and
   * `agents bus inbox --channel` apply, decided over the announced jobs
   * the feed read already joins: "which live claims are still holding work
   * posted to this channel" is one read instead of a `work feed --channel`
   * page followed by a `claim list --job` per hit. It composes
   * conjunctively with every other feed filter — each is an independent
   * "blocks at least one job in its set" predicate over the same
   * `coordinationRowBlocks` overlap scope the others narrow. The value
   * takes the strict channel-name grammar every bus `--channel` filter
   * validates; matching is a raw `to`-prefix on the routing label, so it
   * needs no registry and never widens on unknown state. The same
   * work-feed read serves every feed filter, so `feed` reports its state
   * whenever any was requested; a feed that cannot complete while claims
   * remain listed answers `unavailable` with `feed` carrying the feed's
   * own state — the channel set is as unknown as the named job's scope —
   * and a claim table already empty keeps its proven-empty list. A feed
   * that reads ok with no job addressed into the room leaves the list
   * provably empty: nothing announced carries the prefix, so no claim can
   * block one. The ok result's `channelJobs` reports how many feed jobs
   * the room's prefix matched, so an empty page distinguishes "nothing
   * announced to that channel" from "channel work no live claim blocks".
   */
  channel?: string;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * `work.post` announcement `to` is a well-formed `group:<room>:<topic>`
   * address carrying this exact topic component — the same
   * `groupAddressTopicOf` match `work feed --topic`, `work statuses
   * --topic`, `work claims --topic` and `agents bus inbox --topic` apply,
   * decided over the announced jobs the feed read already joins: "which
   * live claims are still holding work posted under this topic" is one
   * read instead of a `work feed --topic` page followed by a
   * `claim list --job` per hit. It composes conjunctively with `channel`
   * into one room AND one topic and with every other feed filter — each
   * is an independent "blocks at least one job in its set" predicate over
   * the same `coordinationRowBlocks` overlap scope the others narrow. A
   * `to` that is no well-formed group address — an agent address, a bare
   * label, a `group:<room>` without a topic — never matches. The value
   * takes the strict channel-name grammar every bus `--topic` filter
   * validates; matching needs no registry and never widens on unknown
   * state. The same work-feed read serves every feed filter, so `feed`
   * reports its state whenever any was requested; a feed that cannot
   * complete while claims remain listed answers `unavailable` with `feed`
   * carrying the feed's own state — the topic set is as unknown as the
   * named job's scope — and a claim table already empty keeps its
   * proven-empty list. A feed that reads ok with no job addressed under
   * the topic leaves the list provably empty: nothing announced carries
   * the component, so no claim can block one. The ok result's `topicJobs`
   * reports how many feed jobs the topic matched, so an empty page
   * distinguishes "nothing announced under that topic" from "topic work no
   * live claim blocks".
   */
  topic?: string;
  /**
   * When set, keep only live claims that block at least one feed job whose
   * retained envelope citations include this wire id — the `work.post`
   * announcement (`postId`), the newest `work.status` receipt
   * (`statusId`) or the newest `work.result` receipt (`result.id`) the
   * job's state cites, the same `busWorkFeedJobCitesEnvelope` match `work
   * feed --id`, `work statuses --id` and `work claims --id` apply,
   * decided over the announced jobs the feed read already joins: "which
   * live claims block the job envelope X belongs to" is one read instead
   * of a `work feed --id` lookup followed by a `claim list --job` per hit.
   * It composes conjunctively with every other feed filter — each is an
   * independent "blocks at least one job in its set" predicate over the
   * same `coordinationRowBlocks` overlap scope the others narrow. The
   * match is exact wire-id equality, never a substring or a body citation,
   * so an id nothing on the feed cites is an honest empty match. The same
   * work-feed read serves every feed filter, so `feed` reports its state
   * whenever any was requested; a feed that cannot complete while claims
   * remain listed answers `unavailable` with `feed` carrying the feed's
   * own state — the cited set is as unknown as the named job's scope —
   * and a claim table already empty keeps its proven-empty list. A feed
   * that reads ok with no job citing the id leaves the list provably
   * empty: nothing announced carries the citation, so no claim can block
   * one. The ok result's `idJobs` reports how many feed jobs cite the id,
   * so an empty page distinguishes "nothing cites that envelope" from
   * "cited work no live claim blocks". The value takes the feed `--job`
   * printable-label grammar; anything else answers `invalid`.
   */
  id?: string;
  /**
   * When set, keep only the first `limit` claims of the filtered list in the
   * store's own order — the same page bound every other bus list read's
   * `--limit` applies. `matched` then reports the filtered total before the
   * slice and `omitted` the claims beyond the shown page, so a cut page
   * never passes a truncated slice off as the whole table. Absent means the
   * whole filtered list, exactly as before.
   */
  limit?: number;
}

/**
 * The largest `limit` page `claim list` accepts: the coordination table's own
 * row bound, so a page can always cover the whole live claim set — the same
 * "page bound never smaller than the store" rule the other bus reads keep.
 */
export const BUS_CLAIMS_LIST_LIMIT_MAX = COORDINATION_MAX_ROWS;

export type BusClaimResult =
  | { v: 2; status: 'acquired'; claim: { claimKey: string; owner: string; leaseMs: number; token: string; leaseUntil: number } }
  | { v: 2; status: 'renewed'; claim: { claimKey: string; leaseUntil: number } }
  | { v: 2; status: 'released' | 'completed'; claimKey: string }
  | { v: 2; status: 'conflict'; holder: { owner: string; claimKey: string; leaseUntil: number } }
  | { v: 2; status: 'mismatched-token' | 'expired' | 'lost' | 'invalid' | 'unavailable' | 'full' };

type WorkClaimBody = z.infer<typeof workClaimBodySchema>;
type AcquireBody = Extract<WorkClaimBody, { op: 'acquire' }>;
type RenewBody = Extract<WorkClaimBody, { op: 'renew' }>;
type ReleaseBody = z.infer<typeof workReleaseBodySchema>;

/**
 * Deterministic lease source id: a retried operation on the same claim key
 * replaces its own row instead of conflicting with it, while the same operation
 * id reused on a different key cannot silently relocate the first lease. The
 * store binds that row to the acquiring owner, so a different owner presenting
 * the same id conflicts with the live holder rather than replacing it.
 */
function sourceIdFor(opId: string, claimKey: string): string {
  const digest = createHash('sha256').update(claimKey, 'utf8').digest('hex').slice(0, 16);
  return `agentbus:${opId}:${digest}`;
}

function acquire(body: AcquireBody, opId: string, options: BusClaimOptions, now: number): BusClaimResult {
  const gate = acquireCoordination({
    root: options.root, origin: 'resource', key: body.claimKey, owner: body.owner,
    leaseMs: body.leaseMs, leaseUntil: now + body.leaseMs,
    sourceId: sourceIdFor(opId, body.claimKey), now,
    started: Number.isFinite(now) ? new Date(now).toISOString() : null,
  });
  if (gate.status === 'acquired' && gate.token !== undefined && gate.leaseUntil !== undefined) {
    return { v: 2, status: 'acquired', claim: { claimKey: body.claimKey, owner: body.owner,
      leaseMs: body.leaseMs, token: gate.token, leaseUntil: gate.leaseUntil } };
  }
  if (gate.status === 'conflict') {
    return { v: 2, status: 'conflict', holder: { owner: gate.holder.owner,
      claimKey: gate.holder.key, leaseUntil: gate.holder.leaseUntil } };
  }
  if (gate.status === 'invalid' || gate.status === 'full' || gate.status === 'unavailable') {
    return { v: 2, status: gate.status };
  }
  return { v: 2, status: 'unavailable' };
}

function renew(body: RenewBody, options: BusClaimOptions, now: number): BusClaimResult {
  const gate = renewCoordination({ root: options.root, origin: 'resource', key: body.claimKey, token: body.token,
    leaseUntil: now + body.leaseMs, now });
  if (gate.status === 'renewed' && gate.leaseUntil !== undefined) {
    return { v: 2, status: 'renewed', claim: { claimKey: body.claimKey, leaseUntil: gate.leaseUntil } };
  }
  if (gate.status === 'mismatched-token' || gate.status === 'expired' || gate.status === 'lost' ||
      gate.status === 'invalid' || gate.status === 'unavailable') {
    return { v: 2, status: gate.status };
  }
  return { v: 2, status: 'unavailable' };
}

function release(body: ReleaseBody, options: BusClaimOptions, now: number): BusClaimResult {
  const gate = settleCoordination({ root: options.root, origin: 'resource', key: body.claimKey, token: body.token,
    outcome: body.outcome, now });
  if (gate.status === 'released' || gate.status === 'completed') {
    return { v: 2, status: gate.status, claimKey: body.claimKey };
  }
  if (gate.status === 'mismatched-token' || gate.status === 'expired' || gate.status === 'lost' ||
      gate.status === 'invalid' || gate.status === 'unavailable') {
    return { v: 2, status: gate.status };
  }
  return { v: 2, status: 'unavailable' };
}

/**
 * Execute one envelope body as a v2 claim operation. Returns undefined for any
 * other body kind so opaque v1 mail still appends unchanged. `opId` is the
 * envelope id (or a caller-chosen operation id) and only feeds lease source
 * ids; renew and release are addressed by claim key and fencing token.
 */
export function executeBusClaimBody(body: unknown, opId: string, options: BusClaimOptions = {}): BusClaimResult | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const kind = (body as { kind?: unknown }).kind;
  if (kind !== 'work.claim' && kind !== 'work.release') return undefined;
  const now = options.now ?? Date.now();
  if (kind === 'work.release') {
    const parsed = workReleaseBodySchema.safeParse(body);
    return parsed.success ? release(parsed.data, options, now) : { v: 2, status: 'invalid' };
  }
  const parsed = workClaimBodySchema.safeParse(body);
  if (!parsed.success) return { v: 2, status: 'invalid' };
  return parsed.data.op === 'acquire' ? acquire(parsed.data, opId, options, now) : renew(parsed.data, options, now);
}

/** HTTP status for each claim result; the conflict holder shape is the v2 contract. */
export const BUS_CLAIM_HTTP_STATUS: Record<BusClaimResult['status'], number> = {
  acquired: 201, renewed: 200, released: 200, completed: 200,
  conflict: 409, 'mismatched-token': 409, expired: 409, lost: 404,
  invalid: 400, unavailable: 503, full: 507,
};

/** CLI exit code: success 0, invalid arguments 2, every other refusal 1. */
export function busClaimExitCode(result: BusClaimResult): number {
  return result.status === 'acquired' || result.status === 'renewed' ||
    result.status === 'released' || result.status === 'completed' ? 0
    : result.status === 'invalid' ? 2 : 1;
}

/** Fresh operation id for CLI callers that do not pass --id. */
export function newBusClaimOpId(): string {
  return `busclaim-${randomUUID()}`;
}

/** How an `owner` filter resolved, so a label match is never mistaken for identity proof. */
export interface BusClaimsOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means claims matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

/** An announced work-feed job a claim's keys overlap; the job's own status and title, never a guess. */
export interface BusClaimJobRef { id: string; owner: string; status: WorkJob['status']; title: string;
  /** The feed job's newest status detail, when it carries one. */
  detail?: string;
  /** Wire id of the `work.post` receipt that announced the job — `agents bus show <postId>` reads it. */
  postId: string;
  /** Wire id of the newest accepted `work.status` receipt; null while no status has moved the job. */
  statusId: string | null }

/** A live claim plus, when `jobs` was requested and the feed read ok, the jobs it blocks. */
export type BusClaimsListClaim = CoordinationView & { jobs?: BusClaimJobRef[] };

/**
 * The claim-view projection of one announced feed job: id, announcer,
 * status, title and newest detail plus the retained `postId`/`statusId`
 * receipt citations — shared by `claim list --jobs` and `work mine`'s
 * claims section so both name the same `agents bus show` handles.
 */
export function busClaimJobRef(job: BusWorkFeedJob): BusClaimJobRef {
  return { id: job.id, owner: job.owner, status: job.status, title: job.title,
    ...(job.detail === undefined ? {} : { detail: job.detail }),
    postId: job.postId, statusId: job.statusId };
}

/** Feed read state behind a `jobs` or `job` request; a non-ok state means blocked jobs are unknown, not absent. */
export type BusClaimsFeedState = 'ok' | 'refused' | 'unavailable' | 'retryable' | 'invalid';

/** How a `job` filter resolved the named feed job once the feed read completed. */
export interface BusClaimsJobMatch {
  /** The job id the filter named. */
  id: string;
  /** false: the feed read ok but announces no job with this id — the filtered list is then provably empty. */
  announced: boolean;
  /** How many claim keys the job's announcement declared — the scope the filter matched against; 0 when unannounced. */
  claimKeys: number;
}

/**
 * Read-side companion to `executeBusClaimBody`: the live coordination claims
 * every bus participant shares, before it acquires or checks overlap. `source`
 * keeps the store state honest — `missing` is a verified-empty table,
 * `unavailable` means holds are unknown, not free. Expired rows are not holds.
 * Fencing tokens never leave the store. With `key`, the list narrows through
 * the same overlap rule an acquire applies, so it previews current blockers.
 * With `owner`, the list narrows to one holder: a ref that resolves through
 * the identity registry matches every label of that identity, while an
 * unresolvable ref or unreadable registry falls back to the exact owner label.
 * With `origin`, the list narrows to one claim class — the same rows the
 * claim's own `origin` field reports — so "which message-id claims do I
 * hold" is one filtered read instead of paging every team's leases and
 * board claims. With `repo`, the list narrows to claims scoped to one
 * repo — the same lowercase `owner/name` key the work feed's `--repo`
 * filter applies, matched against each claim's own scope: a `repo:`,
 * `path:` or `pr:` claim key naming it, or a team claim whose recorded
 * repo target equals it case-insensitively, while `queue:` keys, `board:`
 * keys and claims recording no repo name no provable repo and never
 * match. With `excludeOwner`, the list drops one holder under the
 * same identity-label rule `owner` applies, inverted — "what do the other
 * seats hold" is one read. With `contains`, the list keeps claims whose
 * rendered text fields carry the needle under the shared bus `--contains`
 * rule — `key`, `owner`, `origin`, `sourceId` and the `repo`/`branch`/`path`
 * targets, every text field the row reports, the same all-text-fields rule
 * `work claims --contains` and `work statuses --contains` keep.
 * With `since`/`before`, the list keeps claims whose recorded `started`
 * lands inside the `[since, before)` window — the same inclusive/exclusive
 * bounds every bus read's time filters apply, on the same field
 * `work mine`'s claims section already bounds — so "which claims started
 * lately" or "what was held before time T" is one filtered read of the
 * claim table itself. With `jobs`, each claim also names the announced feed jobs
 * it blocks and `feed` reports the read state; a non-ok feed leaves
 * `jobs` absent. With `job`, the list narrows to the live claims that block
 * the one named feed job and `job` reports how the id resolved; the same
 * feed read serves both, so `feed` reports its state whenever either was
 * requested, and a feed that cannot complete while claims remain listed
 * answers `unavailable` — the job's declared scope, and so the filtered
 * list, stays unknown rather than guessed. Whenever that feed read ran far
 * enough to prove its scan coverage the result also carries `feedSkipped`,
 * the tolerant scan's verified damaged-row count (0 on a clean or
 * verified-missing store) — a `job`/`jobs` resolution decided on partial
 * coverage, where a skipped `work.post`/`work.status` could have changed
 * the answer, says how complete its verdict was; a feed that never scanned
 * leaves it absent, never an invented zero. With `diverged`, the list keeps
 * only claims blocking a job whose newest retained `work.result` citation
 * reports a terminal outcome newer than the job's last status move while
 * the job still reads open — the same `busWorkJobDivergedResult` verdict
 * `work feed --diverged` applies — and `divergedJobs` counts the flagged
 * jobs so an empty page says whether anything diverged. With `result`,
 * the list keeps only claims blocking a job whose newest retained
 * `work.result` citation carries that outcome — the same outcome match
 * every sibling bus read's `--result` applies, status-blind so a
 * reconciled terminal result and the in-flight `reserved`/`admitted`
 * outcomes match too — and `resultJobs` counts the matching jobs the same
 * way. With `provider`, `status` or `tier`, the list keeps only claims
 * blocking a job carrying that feed-job attribute — the announced job's
 * resolved provider, its newest accepted `work.status` state, or the
 * `work.post` dispatch spec's declared tier — the same verdict every
 * sibling work read's `--provider`/`--status`/`--tier` applies, decided
 * over the announced jobs the feed read already joins, and `providerJobs`,
 * `statusJobs` and `tierJobs` count the matching jobs the same way. With
 * `announcer`/`excludeAnnouncer`, the list keeps only claims blocking a
 * job announced by a ref (or by a ref other than the excluded one) under
 * the same `busWorkFeedOwnerMatcher` identity-label rule the feed's
 * `--owner`/`--exclude-owner` apply, and `announcerJobs`/`excludeAnnouncerJobs`
 * count the matching jobs the same way. With `to`, `priority`, `channel`,
 * `topic` or `id`, the list keeps only claims blocking a job whose
 * announcement envelope carries that attribute — the addressed `to`/`owner`
 * pair under the `busWorkFeedPendingToMatcher` pending-to rule, the
 * announcement's own P0..P3 `priority` band, the `group:<channel>:` prefix
 * or exact `groupAddressTopicOf` topic component on its `to` label, or a
 * retained `postId`/`statusId`/`result.id` citation equal to the id — the
 * same verdict `work feed`, `work statuses` and `work claims` apply to
 * their own announcement-envelope filters, decided over the announced jobs
 * the feed read already joins, and `toJobs`, `priorityJobs`, `channelJobs`,
 * `topicJobs` and `idJobs` count the matching jobs the same way. With `limit`, the list keeps
 * the first claims of the filtered order in the store's own sequence and
 * reports `matched` (the filtered total before the slice) and `omitted`
 * (the claims beyond the shown page) — the same honest-truncation pair
 * the work feed's page bound reports, so a cut never passes a truncated
 * slice off as the whole table.
 */
export type BusClaimsListResult =
  | { status: 'ok'; source: 'missing' | 'available'; claims: BusClaimsListClaim[]; asOf: string;
      owner?: BusClaimsOwnerMatch; excludeOwner?: BusClaimsOwnerMatch; feed?: BusClaimsFeedState;
      /** The work-feed scan's verified damaged-row count behind the `feed`/`job`/`jobs` resolution — present whenever the feed read ran far enough to prove one (an ok or refused scan, 0 on a clean or verified-missing store); absent when no feed read ran or the scan could not finish, so a scope resolved on partial coverage never passes as complete. */
      feedSkipped?: number;
      /** Claims the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched claims beyond the shown page — present only when `limit` was given. */
      omitted?: number;
      /** Present when `job` was given and the feed read completed: how the named job resolved. */
      job?: BusClaimsJobMatch;
      /** How many feed jobs the diverged verdict flagged — present only when `diverged` was given and the feed read completed ok, so an empty page distinguishes "nothing diverged" from "diverged work no live claim blocks". */
      divergedJobs?: number;
      /** How many feed jobs carry a newest retained `work.result` citation with the `result` outcome — present only when `result` was given and the feed read completed ok, so an empty page distinguishes "nothing reported that outcome" from "reported work no live claim blocks". */
      resultJobs?: number;
      /** How many feed jobs carry the `provider` provider — present only when `provider` was given and the feed read completed ok, so an empty page distinguishes "nothing announced for that provider" from "announced work no live claim blocks". */
      providerJobs?: number;
      /** How many feed jobs sit in the `status` status — present only when `status` was given and the feed read completed ok, so an empty page distinguishes "nothing announced in that state" from "work in that state no live claim blocks". */
      statusJobs?: number;
      /** How many feed jobs declared the `tier` dispatch tier — present only when `tier` was given and the feed read completed ok, so an empty page distinguishes "nothing announced at that tier" from "tier-declared work no live claim blocks". */
      tierJobs?: number;
      /** How many feed jobs the `announcer` ref announced — present only when `announcer` was given and the feed read completed ok, so an empty page distinguishes "nothing announced by that agent" from "announced work no live claim blocks". */
      announcerJobs?: number;
      /** How many feed jobs the `excludeAnnouncer` ref did NOT announce — present only when `excludeAnnouncer` was given and the feed read completed ok, so an empty page distinguishes "everything announced was theirs" from "others' announced work no live claim blocks". */
      excludeAnnouncerJobs?: number;
      /** How many feed jobs the `to` addressed rule matched — present only when `to` was given and the feed read completed ok, so an empty page distinguishes "nothing addressed that way" from "addressed work no live claim blocks". */
      toJobs?: number;
      /** How many feed jobs carry the `priority` P0..P3 band — present only when `priority` was given and the feed read completed ok, so an empty page distinguishes "nothing announced at that band" from "band work no live claim blocks". */
      priorityJobs?: number;
      /** How many feed jobs the `channel` room prefix matched — present only when `channel` was given and the feed read completed ok, so an empty page distinguishes "nothing announced to that room" from "room work no live claim blocks". */
      channelJobs?: number;
      /** How many feed jobs the `topic` component matched — present only when `topic` was given and the feed read completed ok, so an empty page distinguishes "nothing announced under that topic" from "topic work no live claim blocks". */
      topicJobs?: number;
      /** How many feed jobs cite the `id` envelope — present only when `id` was given and the feed read completed ok, so an empty page distinguishes "nothing cites that envelope" from "cited work no live claim blocks". */
      idJobs?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string; feed?: BusClaimsFeedState; feedSkipped?: number };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound job ids share — the feed `--job` grammar: 1-128 chars. */
const JOB_LABEL = /^[\x21-\x7e]{1,128}$/;

/** The claim fields `contains` searches: every text field the row renders —
 * `key`, `owner`, `origin`, `sourceId` and the `repo`/`branch`/`path`
 * targets — never a field the list hides, the same all-text-fields rule
 * `work claims --contains` and `work statuses --contains` keep (the lease's
 * numeric stamps and the `live` flag carry no searchable text). */
function busClaimRowContains(row: CoordinationView, needle: string): boolean {
  return busReadContainsMatch(row.key, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.origin, needle) ||
    busReadContainsMatch(row.sourceId, needle) ||
    (row.repo !== null && busReadContainsMatch(row.repo, needle)) ||
    (row.branch !== null && busReadContainsMatch(row.branch, needle)) ||
    (row.path !== null && busReadContainsMatch(row.path, needle));
}

/**
 * The `repo` filter's verdict for one claim row: true when the claim's own
 * scope provably sits inside the named repo — a `repo:`/`path:`/`pr:` claim
 * key whose parsed repo equals the normalized slug (`parseClaimKey` already
 * lowercases it), or a team claim whose recorded `repo` target equals it
 * case-insensitively, the same comparison `teamHitsKey` applies between a
 * team target and a bus claim key. `queue:` keys, `board:` keys and claims
 * recording no repo name no provable repo and never match. Exported for
 * the `work mine` digest's claims section, which re-applies the same
 * verdict to retained claim rows the shared list already filtered.
 */
export function busClaimRepoMatch(row: CoordinationView, repo: string): boolean {
  return claimKeyRepoMatch(row.key, repo) ||
    (row.repo !== null && row.repo.toLowerCase() === repo);
}

export function listBusClaims(options: BusClaimsListOptions = {}): BusClaimsListResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const key = options.key;
  if (key !== undefined && parseClaimKey(key) === undefined) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const origin = options.origin;
  if (origin !== undefined && !COORDINATION_ORIGINS.includes(origin)) return { status: 'invalid', asOf };
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return { status: 'invalid', asOf };
  const job = options.job;
  if (job !== undefined && !JOB_LABEL.test(job)) return { status: 'invalid', asOf };
  const resultOutcome = options.result;
  if (resultOutcome !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(resultOutcome)) {
    return { status: 'invalid', asOf };
  }
  const provider = options.provider;
  if (provider !== undefined && !providerSchema.safeParse(provider).success) return { status: 'invalid', asOf };
  const status = options.status;
  if (status !== undefined && !(WORK_STATUSES as readonly string[]).includes(status)) return { status: 'invalid', asOf };
  const tier = options.tier;
  if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) return { status: 'invalid', asOf };
  const announcer = options.announcer;
  if (announcer !== undefined && !JOB_LABEL.test(announcer)) return { status: 'invalid', asOf };
  const excludeAnnouncer = options.excludeAnnouncer;
  if (excludeAnnouncer !== undefined && !JOB_LABEL.test(excludeAnnouncer)) return { status: 'invalid', asOf };
  // The announcement-envelope filters share the feed's grammars: `to` and
  // `id` take the printable routing-label bound feed job ids and addressed
  // refs share, `priority` the BUS_PRIORITIES band and `channel`/`topic`
  // the strict bus channel-name grammar — a malformed value is invalid
  // before any store read, never a silently widened match.
  const to = options.to;
  if (to !== undefined && !JOB_LABEL.test(to)) return { status: 'invalid', asOf };
  const priority = options.priority;
  if (priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priority)) {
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
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_CLAIMS_LIST_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  const listed = listCoordination(options.root, now);
  if (listed.source === 'unavailable') return { status: 'unavailable', asOf };
  let live = listed.claims.filter(row => row.live);
  let ownerMatch: BusClaimsOwnerMatch | undefined;
  let excludeOwnerMatch: BusClaimsOwnerMatch | undefined;
  // One registry read serves both owner filters; each reports how its ref resolved.
  const registryRead = owner === undefined && excludeOwner === undefined ? undefined : readAgentRegistry({ root: options.root });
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
    live = live.filter(row => identity === undefined ? row.owner === owner : ownerId(row.owner) === identity);
  }
  if (excludeOwner !== undefined) {
    const identity = identityOf(excludeOwner);
    excludeOwnerMatch = { ref: excludeOwner, identity: identity ?? null, registry: registryState };
    live = live.filter(row => !(identity === undefined ? row.owner === excludeOwner : ownerId(row.owner) === identity));
  }
  if (origin !== undefined) live = live.filter(row => row.origin === origin);
  if (repo !== undefined) live = live.filter(row => busClaimRepoMatch(row, repo));
  if (containsNeedle !== undefined) live = live.filter(row => busClaimRowContains(row, containsNeedle));
  if (since !== undefined || before !== undefined) {
    // A claim lists under a time window only when its recorded start lands
    // inside it — `started` is the lease's ISO acquisition time, and a null
    // or unparseable start is unknown, never a match: the same "unknown
    // stays out" rule work mine's claims section and every other section's
    // missing timestamp follow. A claim first taken before the window stays
    // live but is not new; a claim still held but started inside it lists.
    live = live.filter(row => {
      if (row.started === null) return false;
      const startedAt = Date.parse(row.started);
      if (!Number.isFinite(startedAt)) return false;
      return (since === undefined || startedAt >= since) && (before === undefined || startedAt < before);
    });
  }
  const claims = key === undefined ? live : live.filter(row => coordinationRowBlocks(row, key));
  let feed: BusClaimsFeedState | undefined;
  let feedSkipped: number | undefined;
  let jobMatch: BusClaimsJobMatch | undefined;
  let divergedJobs: number | undefined;
  let resultJobs: number | undefined;
  let providerJobs: number | undefined;
  let statusJobs: number | undefined;
  let tierJobs: number | undefined;
  let announcerJobs: number | undefined;
  let excludeAnnouncerJobs: number | undefined;
  let toJobs: number | undefined;
  let priorityJobs: number | undefined;
  let channelJobs: number | undefined;
  let topicJobs: number | undefined;
  let idJobs: number | undefined;
  let filtered = claims;
  let feedJobs: BusWorkFeedJob[] | undefined;
  // The announcer filters decide on each feed job's `owner` label through
  // the same `busWorkFeedOwnerMatcher` identity-label rule `work feed
  // --owner`/`--exclude-owner` and `work claim-next --announcer`/
  // `--exclude-announcer` apply — a ref resolving through the registry
  // matches every label of that identity, an unresolvable ref or unreadable
  // registry keeps exact-label matching, so unknown identity state never
  // widens the filter. `excludeAnnouncerMatch` is applied inverted below,
  // the same `!excludeOwnerMatch(job.owner)` the feed view keeps.
  const announcerMatch = announcer === undefined ? undefined : busWorkFeedOwnerMatcher(announcer, { root: options.root });
  const excludeAnnouncerMatch = excludeAnnouncer === undefined ? undefined : busWorkFeedOwnerMatcher(excludeAnnouncer, { root: options.root });
  // The `to` filter decides on each feed job's announcement `to`/`owner`
  // pair through the same `busWorkFeedPendingToMatcher` pending-to rule
  // `work feed --to`, `work statuses --to` and `work claims --to` apply —
  // the addressed agent's labels plus its registry channel addresses,
  // minus the channel posts it sent itself. `channelPrefix` is the raw
  // `group:<channel>:` prefix `channel` matches and `topic` reads through
  // `groupAddressTopicOf`; both decide on the `to` label alone, needing no
  // registry, so unknown identity state never widens them.
  const toMatch = to === undefined ? undefined : busWorkFeedPendingToMatcher(to, { root: options.root });
  const channelPrefix = channel === undefined ? undefined : `group:${channel}:`;
  if (options.jobs === true || job !== undefined || options.diverged === true || resultOutcome !== undefined ||
    provider !== undefined || status !== undefined || tier !== undefined ||
    announcer !== undefined || excludeAnnouncer !== undefined ||
    to !== undefined || priority !== undefined || channel !== undefined ||
    topic !== undefined || envelopeId !== undefined) {
    let result: ReturnType<typeof readBusWorkFeed>;
    try { result = readBusWorkFeed({ root: options.root, now: () => now }); }
    catch { result = { status: 'unavailable', asOf }; }
    feed = result.status;
    // The feed scan's verified damaged-row count rides every outcome the
    // scan reached — ok and refused both carry it; a feed that never scanned
    // (unavailable, retryable, invalid) proves no count and leaves it absent,
    // so a job-scope resolution decided on partial coverage says so.
    if (result.status === 'ok' || result.status === 'refused') feedSkipped = result.skipped;
    if (result.status === 'ok') feedJobs = result.jobs;
    if (job !== undefined) {
      if (result.status !== 'ok') {
        // The job's declared scope is unknown, so the job-scoped list is too —
        // unless the claim table already proved empty under the other filters.
        if (claims.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        const announced = result.jobs.find(entry => entry.id === job);
        jobMatch = { id: job, announced: announced !== undefined,
          claimKeys: announced?.claimKeys.length ?? 0 };
        filtered = announced === undefined ? [] : claims.filter(row =>
          announced.claimKeys.some(claimKey => coordinationRowBlocks(row, claimKey)));
      }
    }
    if (options.diverged === true) {
      if (result.status !== 'ok') {
        // The diverged job set is as unknown as the named job's scope — the
        // list cannot be proven, so it answers unavailable while claims
        // remain; a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a diverged job's announcement declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the flagged set.
        const divergedKeys = new Set<string>();
        divergedJobs = 0;
        for (const entry of result.jobs) {
          if (busWorkJobDivergedResult(entry) === undefined) continue;
          divergedJobs += 1;
          for (const claimKey of entry.claimKeys) divergedKeys.add(claimKey);
        }
        if (divergedKeys.size > 0) {
          const keys = [...divergedKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (resultOutcome !== undefined) {
      if (result.status !== 'ok') {
        // The outcome set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job reporting the outcome declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // each job's newest retained `work.result` citation — the same
        // evidence `work feed --result` filters on — status-blind, so a
        // reconciled terminal result and the in-flight outcomes count too.
        const outcomeKeys = new Set<string>();
        resultJobs = 0;
        for (const entry of result.jobs) {
          if (entry.result?.outcome !== resultOutcome) continue;
          resultJobs += 1;
          for (const claimKey of entry.claimKeys) outcomeKeys.add(claimKey);
        }
        if (outcomeKeys.size > 0) {
          const keys = [...outcomeKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (provider !== undefined) {
      if (result.status !== 'ok') {
        // The provider set is as unknown as the named job's scope — the
        // list cannot be proven, so it answers unavailable while claims
        // remain; a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job announced for the provider declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // the provider the job's work.post announcement resolved to — the
        // same evidence `work feed --provider` filters on.
        const providerKeys = new Set<string>();
        providerJobs = 0;
        for (const entry of result.jobs) {
          if (entry.provider !== provider) continue;
          providerJobs += 1;
          for (const claimKey of entry.claimKeys) providerKeys.add(claimKey);
        }
        if (providerKeys.size > 0) {
          const keys = [...providerKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (status !== undefined) {
      if (result.status !== 'ok') {
        // The status set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job sitting in the status declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // the job's newest accepted `work.status` state — the same evidence
        // `work feed --status` filters on.
        const statusKeys = new Set<string>();
        statusJobs = 0;
        for (const entry of result.jobs) {
          if (entry.status !== status) continue;
          statusJobs += 1;
          for (const claimKey of entry.claimKeys) statusKeys.add(claimKey);
        }
        if (statusKeys.size > 0) {
          const keys = [...statusKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (tier !== undefined) {
      if (result.status !== 'ok') {
        // The tier set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job whose announcement declared the tier is the
        // overlap scope — the same coordinationRowBlocks
        // verdict `job` applies per job, unioned across the matching set.
        // The match reads the `work.post` body's own `dispatch.tier` — the
        // same evidence `work feed --tier` filters on; a job announcing no
        // dispatch spec declares no tier and never matches.
        const tierKeys = new Set<string>();
        tierJobs = 0;
        for (const entry of result.jobs) {
          if (entry.dispatch?.tier !== tier) continue;
          tierJobs += 1;
          for (const claimKey of entry.claimKeys) tierKeys.add(claimKey);
        }
        if (tierKeys.size > 0) {
          const keys = [...tierKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (announcer !== undefined) {
      if (result.status !== 'ok') {
        // The announcer set is as unknown as the named job's scope — the
        // list cannot be proven, so it answers unavailable while claims
        // remain; a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job the announcer ref announced declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // each job's `owner` label through the `busWorkFeedOwnerMatcher`
        // identity-label rule — the same evidence `work feed --owner` and
        // `work claim-next --announcer` filter on.
        const announcerKeys = new Set<string>();
        announcerJobs = 0;
        for (const entry of result.jobs) {
          if (announcerMatch === undefined || !announcerMatch(entry.owner)) continue;
          announcerJobs += 1;
          for (const claimKey of entry.claimKeys) announcerKeys.add(claimKey);
        }
        if (announcerKeys.size > 0) {
          const keys = [...announcerKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (excludeAnnouncer !== undefined) {
      if (result.status !== 'ok') {
        // The excluded-announcer set is as unknown as the named job's
        // scope — the list cannot be proven, so it answers unavailable
        // while claims remain; a claim table already empty keeps its
        // proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job announced by a ref OTHER than the excluded
        // one declared is the overlap scope — the same coordinationRowBlocks
        // verdict `job` applies per job, unioned across the matching set.
        // The match reads each job's `owner` label through the same
        // `busWorkFeedOwnerMatcher` identity-label rule applied inverted —
        // the same evidence `work feed --exclude-owner` and
        // `work claim-next --exclude-announcer` filter on.
        const excludeAnnouncerKeys = new Set<string>();
        excludeAnnouncerJobs = 0;
        for (const entry of result.jobs) {
          if (excludeAnnouncerMatch === undefined || excludeAnnouncerMatch(entry.owner)) continue;
          excludeAnnouncerJobs += 1;
          for (const claimKey of entry.claimKeys) excludeAnnouncerKeys.add(claimKey);
        }
        if (excludeAnnouncerKeys.size > 0) {
          const keys = [...excludeAnnouncerKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (to !== undefined) {
      if (result.status !== 'ok') {
        // The addressed set is as unknown as the named job's scope — the
        // list cannot be proven, so it answers unavailable while claims
        // remain; a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job addressed to the ref declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // each job's announcement `to`/`owner` pair through the
        // `busWorkFeedPendingToMatcher` pending-to rule — the same evidence
        // `work feed --to`, `work statuses --to` and `work claims --to`
        // filter on.
        const toKeys = new Set<string>();
        toJobs = 0;
        for (const entry of result.jobs) {
          if (toMatch === undefined || !toMatch(entry.to, entry.owner)) continue;
          toJobs += 1;
          for (const claimKey of entry.claimKeys) toKeys.add(claimKey);
        }
        if (toKeys.size > 0) {
          const keys = [...toKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (priority !== undefined) {
      if (result.status !== 'ok') {
        // The band set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job announced at the band declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // the `work.post` announcement's own `priority` field — the same
        // evidence `work feed --priority`, `work statuses --priority` and
        // `work claims --priority` filter on; a job carrying no priority
        // never matches.
        const priorityKeys = new Set<string>();
        priorityJobs = 0;
        for (const entry of result.jobs) {
          if (entry.priority !== priority) continue;
          priorityJobs += 1;
          for (const claimKey of entry.claimKeys) priorityKeys.add(claimKey);
        }
        if (priorityKeys.size > 0) {
          const keys = [...priorityKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (channel !== undefined) {
      if (result.status !== 'ok') {
        // The room set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job addressed into the room declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // the `group:<channel>:` prefix on each job's announcement `to`
        // label — the same evidence `work feed --channel`, `work statuses
        // --channel` and `work claims --channel` filter on; the prefix is a
        // raw label match needing no registry.
        const channelKeys = new Set<string>();
        channelJobs = 0;
        for (const entry of result.jobs) {
          if (channelPrefix === undefined || !entry.to.startsWith(channelPrefix)) continue;
          channelJobs += 1;
          for (const claimKey of entry.claimKeys) channelKeys.add(claimKey);
        }
        if (channelKeys.size > 0) {
          const keys = [...channelKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (topic !== undefined) {
      if (result.status !== 'ok') {
        // The topic set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job addressed under the topic declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // the topic component of each job's announcement `to` label through
        // `groupAddressTopicOf` — the same evidence `work feed --topic`,
        // `work statuses --topic` and `work claims --topic` filter on; a
        // `to` that is no well-formed group address never matches.
        const topicKeys = new Set<string>();
        topicJobs = 0;
        for (const entry of result.jobs) {
          if (groupAddressTopicOf(entry.to) !== topic) continue;
          topicJobs += 1;
          for (const claimKey of entry.claimKeys) topicKeys.add(claimKey);
        }
        if (topicKeys.size > 0) {
          const keys = [...topicKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
    if (envelopeId !== undefined) {
      if (result.status !== 'ok') {
        // The cited set is as unknown as the named job's scope — the list
        // cannot be proven, so it answers unavailable while claims remain;
        // a claim table already empty keeps its proven-empty list.
        if (filtered.length > 0) return { status: 'unavailable', asOf, feed,
          ...(feedSkipped === undefined ? {} : { feedSkipped }) };
      } else {
        // Every claim key a job citing the envelope id declared is the
        // overlap scope — the same coordinationRowBlocks verdict `job`
        // applies per job, unioned across the matching set. The match reads
        // each job's retained `postId`/`statusId`/`result.id` citations
        // through `busWorkFeedJobCitesEnvelope` — the same evidence `work
        // feed --id`, `work statuses --id` and `work claims --id` filter on;
        // exact wire-id equality, never a substring.
        const idKeys = new Set<string>();
        idJobs = 0;
        for (const entry of result.jobs) {
          if (!busWorkFeedJobCitesEnvelope(entry, envelopeId)) continue;
          idJobs += 1;
          for (const claimKey of entry.claimKeys) idKeys.add(claimKey);
        }
        if (idKeys.size > 0) {
          const keys = [...idKeys];
          filtered = filtered.filter(row => keys.some(claimKey => coordinationRowBlocks(row, claimKey)));
        } else {
          filtered = [];
        }
      }
    }
  }
  let annotated: BusClaimsListClaim[] = filtered;
  if (options.jobs === true && feedJobs !== undefined) {
    const jobsFeed = feedJobs;
    annotated = filtered.map(row => ({
      ...row,
      jobs: jobsFeed
        .filter(entry => entry.claimKeys.some(claimKey => coordinationRowBlocks(row, claimKey)))
        .map(busClaimJobRef),
    }));
  }
  // The page bound applies last, over the fully filtered and joined list, so
  // `matched`/`omitted` count exactly what the other filters kept — the same
  // honest-truncation pair the work feed's `sliceBusWorkFeedView` reports.
  const page = limit === undefined ? { claims: annotated } :
    { claims: annotated.slice(0, limit), matched: annotated.length, omitted: annotated.length - Math.min(limit, annotated.length) };
  return { status: 'ok', source: listed.source, claims: page.claims, asOf,
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(feedSkipped === undefined ? {} : { feedSkipped }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }),
    ...(feed === undefined ? {} : { feed }),
    ...(jobMatch === undefined ? {} : { job: jobMatch }),
    ...(divergedJobs === undefined ? {} : { divergedJobs }),
    ...(resultJobs === undefined ? {} : { resultJobs }),
    ...(providerJobs === undefined ? {} : { providerJobs }),
    ...(statusJobs === undefined ? {} : { statusJobs }),
    ...(tierJobs === undefined ? {} : { tierJobs }),
    ...(announcerJobs === undefined ? {} : { announcerJobs }),
    ...(excludeAnnouncerJobs === undefined ? {} : { excludeAnnouncerJobs }),
    ...(toJobs === undefined ? {} : { toJobs }),
    ...(priorityJobs === undefined ? {} : { priorityJobs }),
    ...(channelJobs === undefined ? {} : { channelJobs }),
    ...(topicJobs === undefined ? {} : { topicJobs }),
    ...(idJobs === undefined ? {} : { idJobs }) };
}

/** `RQ-1(running) "Fix the feed" detail="why" [tier=.. scope=.. acceptance=..] post=<id> [status=<id>]` — the
 * blocked job named by its announcement title, newest status detail, declared
 * dispatch spec when it carries one and the retained receipts behind it,
 * display-clipped. Shared by the claims list's `--jobs` join and the
 * `work claim`/`work claim-next` result lines so every surface renders the
 * same job label. */
export function busClaimJobLabel(job: BusClaimJobRef & { dispatch?: WorkDispatch }): string {
  // eslint-disable-next-line no-control-regex
  const flat = (value: string): string => scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  const clip = (value: string, max: number): string => {
    const text = flat(value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const title = clip(job.title, 80);
  const detail = job.detail === undefined ? '' : clip(job.detail, 80);
  return `${job.id}(${job.status})${title === '' ? '' : ` "${title}"`}` +
    `${detail === '' ? '' : ` detail="${detail}"`}` +
    `${busWorkJobDispatch(job.dispatch)}` +
    ` post=${job.postId}${job.statusId === null ? '' : ` status=${job.statusId}`}`;
}

/**
 * Human-readable claims-list lines shared by `phm agents bus claim list` and
 * `ashlr fleet bus-claims`: one line per live claim — key, owner label, origin
 * class, lease expiry and source id — with the `--jobs` join appending the
 * announced feed jobs the claim provably blocks (`jobs=none`, `jobs=unknown`
 * while the feed read is not ok, or the `busClaimJobLabel` list), then the
 * `claims=… source=… as-of=…` summary carrying the owner/excludeOwner
 * resolution reports, the feed/job/diverged/result/provider/status/tier/
 * announcer/excludeAnnouncer/to/priority/channel/topic/id scope counts and the
 * matched/omitted page counts, so every surface renders the same table
 * identically. A non-ok result prints its own state line — `invalid`
 * callers print their flag-specific usage message instead, the same split the
 * agents bus dispatcher keeps.
 */
export function formatBusClaimsList(result: BusClaimsListResult, options: { jobs?: boolean } = {}): string[] {
  const feedNote = result.feed === undefined ? '' : ` feed=${result.feed}`;
  const feedSkippedNote = result.feedSkipped === undefined || result.feedSkipped === 0 ? '' : ` feedSkipped=${result.feedSkipped}`;
  if (result.status !== 'ok') {
    return [`${result.status} claims=unknown${feedNote}${feedSkippedNote} as-of=${result.asOf}`];
  }
  const wantsJobs = options.jobs === true;
  const ownerNote = result.owner === undefined ? '' :
    ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
  const excludeNote = result.excludeOwner === undefined ? '' :
    ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
  const jobNote = result.job === undefined ? '' :
    ` job=${result.job.id} announced=${result.job.announced} keys=${result.job.claimKeys}`;
  const divergedNote = result.divergedJobs === undefined ? '' : ` divergedJobs=${result.divergedJobs}`;
  const resultNote = result.resultJobs === undefined ? '' : ` resultJobs=${result.resultJobs}`;
  const providerNote = result.providerJobs === undefined ? '' : ` providerJobs=${result.providerJobs}`;
  const statusNote = result.statusJobs === undefined ? '' : ` statusJobs=${result.statusJobs}`;
  const tierNote = result.tierJobs === undefined ? '' : ` tierJobs=${result.tierJobs}`;
  const announcerNote = result.announcerJobs === undefined ? '' : ` announcerJobs=${result.announcerJobs}`;
  const excludeAnnouncerNote = result.excludeAnnouncerJobs === undefined ? '' : ` excludeAnnouncerJobs=${result.excludeAnnouncerJobs}`;
  const toNote = result.toJobs === undefined ? '' : ` toJobs=${result.toJobs}`;
  const priorityNote = result.priorityJobs === undefined ? '' : ` priorityJobs=${result.priorityJobs}`;
  const channelNote = result.channelJobs === undefined ? '' : ` channelJobs=${result.channelJobs}`;
  const topicNote = result.topicJobs === undefined ? '' : ` topicJobs=${result.topicJobs}`;
  const idNote = result.idJobs === undefined ? '' : ` idJobs=${result.idJobs}`;
  // `limit` pages the filtered list: matched is the true filtered total
  // before the slice and omitted the claims beyond the shown page — the
  // same honest-truncation pair work feed --limit reports, so a cut
  // never passes a truncated slice off as the whole table.
  const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
  return [
    ...result.claims.map(row => {
      const base = `${row.key} owner=${row.owner} origin=${row.origin} until=${new Date(row.leaseUntil).toISOString()} source=${row.sourceId}`;
      if (!wantsJobs) return base;
      if (result.feed !== 'ok') return `${base} jobs=unknown`;
      const blocked = row.jobs ?? [];
      return `${base} jobs=${blocked.length === 0 ? 'none' : blocked.map(busClaimJobLabel).join(',')}`;
    }),
    `claims=${result.claims.length} source=${result.source}${ownerNote}${excludeNote}${feedNote}${feedSkippedNote}${jobNote}${divergedNote}${resultNote}${providerNote}${statusNote}${tierNote}${announcerNote}${excludeAnnouncerNote}${toNote}${priorityNote}${channelNote}${topicNote}${idNote}${pageNote} as-of=${result.asOf}`,
  ];
}

// ─── Job-level claims ───────────────────────────────────────────────

/** The announced feed job a claim targets, echoed on every outcome that found it. */
export interface BusWorkJobClaimRef {
  id: string;
  owner: string;
  repo: string;
  title: string;
  status: WorkJob['status'];
  /** The feed job's newest status detail, when it carries one. */
  detail?: string;
  /** Wire id of the `work.post` receipt that announced the job — `agents bus show <postId>` reads it. */
  postId: string;
  /** Wire id of the newest accepted `work.status` receipt; null while no status has moved the job. */
  statusId: string | null;
  /** Routing label the `work.post` announcement addressed — the sink, topic or agent label the job was announced for. */
  to: string;
  /** Provider the feed resolved for the job — the post's own value or the announcer's newest runtime. */
  provider: Participant['provider'];
  /** Every claim key the announcement declared, in declared order — the full scope set, not only the key this claim took. */
  claimKeys: readonly string[];
  /** The dispatch spec the announcement declared (tier, scope, acceptance); absent when the post carried none. */
  dispatch?: WorkDispatch;
  /** Receipt time of the job's newest accepted status, or of the `work.post` while no status has moved it. */
  updatedAt: number;
}

export interface BusWorkJobClaimOptions extends BusClaimOptions {
  /** Work-feed job id to claim. */
  job: string;
  /** Lease owner routing label; claims coordinate, never authenticate. */
  owner: string;
  /** Lease length in milliseconds; the same 1..CLAIM_MAX_LEASE_MS bound as claim acquire. */
  leaseMs: number;
  /**
   * Declared claim key to take. The default prefers `queue:<jobId>` when the
   * job declares it, else the job's first declared key; an explicit key must
   * be one of the job's claimKeys — a key the announcement never declared is
   * refused rather than claimed outside the feed's view of the job.
   */
  key?: string;
  /** Operation id feeding the lease source id; default a fresh bus claim op id. */
  id?: string;
}

/** A live coordination hold blocking one of a job's declared claim keys other than the one a claim targeted. */
export interface BusWorkJobKeyHold {
  claimKey: string;
  owner: string;
  leaseUntil: number;
}

/**
 * The live holds across a claimed job's declared claim keys — the scope
 * conflicts a single-key acquire cannot see, so a worker learns at claim
 * time that a sibling `repo:`/`path:`/`pr:` scope is already held instead of
 * discovering it on a later feed or claim-list read. On `acquired`/`conflict`
 * the targeted key is excluded because its state is already reported by
 * `claim`/`holder`; on every other outcome that resolved the job no key's
 * state is separately reported, so `holds` covers every declared claim key —
 * the full hold map a claimant needs to see who already works (or is stuck
 * on) the job. `source` keeps the
 * coordination read honest: `unavailable` means holds are unknown, never an
 * empty free set; `missing` is a verified-empty table. Fencing tokens never
 * leave the store.
 */
export interface BusWorkJobClaimScope {
  source: 'missing' | 'available' | 'unavailable';
  holds: BusWorkJobKeyHold[];
}

/**
 * The feed scan's damaged-row coverage behind one job claim: `skipped` is
 * the verified count of retained rows the tolerant `scanBusInbox` read
 * dropped before projecting — 0 on a clean or verified-missing store — so a
 * claim decided on partial coverage says so instead of passing a truncated
 * feed off as complete. It is required on `acquired`/`conflict`, which only
 * exist after an ok feed read that always proves the count, and optional on
 * the failure variant: present whenever the feed read proved one (ok or
 * refused scans ran before either verdict), absent when coverage is
 * unknown — a malformed argument rejected before any read, or a feed that
 * could not be scanned at all.
 */
export type BusWorkJobClaimResult =
  | { status: 'acquired'; job: BusWorkJobClaimRef; scope: BusWorkJobClaimScope;
      claim: { claimKey: string; owner: string; leaseMs: number; token: string; leaseUntil: number };
      skipped: number }
  | { status: 'conflict'; job: BusWorkJobClaimRef; scope: BusWorkJobClaimScope;
      holder: { owner: string; claimKey: string; leaseUntil: number };
      skipped: number }
  | { status: 'invalid' | 'refused' | 'unavailable' | 'retryable' | 'full'; reason: string;
      job?: BusWorkJobClaimRef; scope?: BusWorkJobClaimScope;
      skipped?: number };

function jobClaimRef(job: BusWorkFeedJob): BusWorkJobClaimRef {
  return { ...busClaimJobRef(job), repo: job.repo, to: job.to, provider: job.provider,
    claimKeys: [...job.claimKeys],
    ...(job.dispatch === undefined ? {} : { dispatch: job.dispatch }), updatedAt: job.updatedAt };
}

/**
 * Claim one declared key of an announced work-feed job in a single step — the
 * job-level companion to `claim acquire --key`. The live feed verifies the
 * job is shown and still open for a worker, the key resolves from the job's
 * own claimKeys (never reconstructed by the caller), and the lease lands in
 * the same coordination table through the same acquire path, so overlap with
 * every other claim origin still decides in one place. Claims coordinate
 * scope only; they grant no execution authority. A feed that cannot be read
 * refuses rather than claiming against a guessed job, and a non-open status,
 * empty or undeclared key set refuses before any lease is attempted. Every
 * outcome the feed read produced also carries `skipped` — the tolerant
 * scan's verified damaged-row count — so a claim decided on partial
 * coverage (a skipped `work.status` could have moved the job out of the
 * open set) says how complete its verdict was; a refused feed carries the
 * same count, and a feed or argument that never scanned carries none.
 * The fencing token returns only inside the acquired claim, to its
 * acquirer.
 * `acquired` and `conflict` also carry `scope`: the live holds on the job's
 * other declared claim keys, read through the same `coordinationRowBlocks`
 * overlap the feed's `--claims` join applies, so a sibling scope already held
 * by another participant is visible in the claim result itself. Every other
 * outcome that resolved the job carries `scope` too — over every declared
 * claim key, since no key's state is separately reported — so a
 * `job-not-open` or `undeclared-key` refusal already names who holds the
 * job's scopes instead of sending the claimant to a second claim-list read.
 */
export function claimBusWorkJob(options: BusWorkJobClaimOptions): BusWorkJobClaimResult {
  const now = options.now ?? Date.now();
  if (!JOB_LABEL.test(options.job)) return { status: 'invalid', reason: 'invalid-job' };
  if (!JOB_LABEL.test(options.owner)) return { status: 'invalid', reason: 'invalid-owner' };
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1 || options.leaseMs > CLAIM_MAX_LEASE_MS) {
    return { status: 'invalid', reason: 'invalid-lease' };
  }
  if (options.key !== undefined && parseClaimKey(options.key) === undefined) {
    return { status: 'invalid', reason: 'invalid-key' };
  }
  let feed: BusWorkFeedReadResult;
  try { feed = readBusWorkFeed({ root: options.root, now: () => now }); }
  catch { feed = { status: 'unavailable', asOf: new Date(now).toISOString() }; }
  if (feed.status !== 'ok') {
    return { status: feed.status, reason: `work-feed-${feed.status === 'refused' ? feed.reason : feed.status}`,
      ...(feed.status === 'refused' ? { skipped: feed.skipped } : {}) };
  }
  // The tolerant scan's damaged-row count rides every outcome the ok feed
  // produced: a job that still projected may sit on partial coverage — a
  // skipped work.status could have moved it out of the open set the claim
  // just verified — so the claim says how complete that verdict was.
  const skipped = feed.skipped;
  const job = feed.jobs.find(entry => entry.id === options.job);
  if (job === undefined) return { status: 'invalid', reason: 'unknown-job', skipped };
  const ref = jobClaimRef(job);
  const listed = listCoordination(options.root, now);
  const holdsOn = (keys: string[]): BusWorkJobKeyHold[] =>
    listed.source === 'available'
      ? keys.flatMap(claimKey =>
          listed.claims.filter(row => coordinationRowBlocks(row, claimKey))
            .map(row => ({ claimKey, owner: row.owner, leaseUntil: row.leaseUntil })))
      : [];
  // Every outcome that is not acquired/conflict targeted no reported key, so
  // its scope covers all declared claim keys — the full hold map, queue key
  // included.
  const fullScope: BusWorkJobClaimScope = { source: listed.source, holds: holdsOn(job.claimKeys) };
  if (!BUS_FEED_OPEN_STATUSES.has(job.status)) return { status: 'refused', reason: 'job-not-open', job: ref, scope: fullScope, skipped };
  if (job.claimKeys.length === 0) return { status: 'refused', reason: 'no-claim-keys', job: ref, scope: fullScope, skipped };
  const queueKey = `queue:${job.id}`;
  const key = options.key ?? (job.claimKeys.includes(queueKey) ? queueKey : job.claimKeys[0]!);
  if (!job.claimKeys.includes(key)) return { status: 'refused', reason: 'undeclared-key', job: ref, scope: fullScope, skipped };
  const scope: BusWorkJobClaimScope = {
    source: listed.source,
    holds: holdsOn(job.claimKeys.filter(claimKey => claimKey !== key)),
  };
  const result = executeBusClaimBody(
    { kind: 'work.claim', op: 'acquire', jobId: job.id, claimKey: key, owner: options.owner, leaseMs: options.leaseMs },
    options.id ?? newBusClaimOpId(), { root: options.root, now });
  if (result === undefined) return { status: 'unavailable', reason: 'claim-unexpected', job: ref, scope: fullScope, skipped };
  if (result.status === 'acquired') return { status: 'acquired', job: ref, scope, claim: result.claim, skipped };
  if (result.status === 'conflict') return { status: 'conflict', job: ref, scope, holder: result.holder, skipped };
  if (result.status === 'invalid') return { status: 'invalid', reason: 'claim-invalid', job: ref, scope: fullScope, skipped };
  if (result.status === 'unavailable') return { status: 'unavailable', reason: 'claim-unavailable', job: ref, scope: fullScope, skipped };
  if (result.status === 'full') return { status: 'full', reason: 'claim-full', job: ref, scope: fullScope, skipped };
  return { status: 'unavailable', reason: 'claim-unexpected', job: ref, scope: fullScope, skipped };
}

// ─── Next-job claims ────────────────────────────────────────────────

/**
 * The `work feed` view filters `claimNextBusWorkJob` narrows its candidate
 * set with — every field the feed read serves except the implied
 * open-plus-claimable pair (a next-claim only ever considers provably
 * claimable open jobs) and `status`/`limit`, which a claim cannot use.
 * `repo` takes the same `owner/name` slug `busWorkFeedRepoKey` normalizes;
 * `to`/`announcer`/`excludeAnnouncer` are routing refs resolved through the
 * same matchers the feed's `--to`/`--owner`/`--exclude-owner` flags build —
 * `announcer` feeds the view's `ownerMatch` and `excludeAnnouncer` its
 * `excludeOwnerMatch`, so the negative announcer filter narrows inside the
 * shared projection exactly like every other feed consumer's exclusion;
 * `id` is the retained-envelope citation wire id `busWorkFeedJobCitesEnvelope`
 * matches. Every dim except `claimKey` therefore applies through the one
 * `projectBusWorkFeedView` filter set, never a parallel post-view predicate;
 * `claimKey` reads declared claim keys the view projection does not model —
 * and must also pick which declared key the lease takes — so it narrows the
 * candidate set itself, post-view, under the same `claimKeysOverlap` verdict.
 */
export interface BusWorkJobNextFilters {
  /** Keep only the job with this exact id — the feed `--job` filter. */
  jobId?: string;
  /** `owner/name` repo slug, normalized through `busWorkFeedRepoKey` like the feed `--repo`. */
  repo?: string;
  /** Keep only jobs announced for this provider — the feed `--provider` filter. */
  provider?: Participant['provider'];
  /**
   * Keep only jobs whose work.post announcement envelope carried this exact
   * P0..P3 band — the feed `--priority` filter, so "claim the next urgent
   * job" is one step instead of a filtered read followed by a manual skip.
   * The band is the announcement's own envelope priority — the same field
   * every other bus read's `--priority` matches — never a re-derived or
   * guessed urgency.
   */
  priority?: BusPriority;
  /** Keep only jobs whose announcement declared this dispatch tier — the feed `--tier` filter. */
  tier?: WorkDispatch['tier'];
  /**
   * Keep only jobs whose announcement `to` addresses this agent under the
   * pending-work rule — the literal label, every label of the identity it
   * resolves to, and `group:<channel>:<topic>` addresses of registry
   * channels it belongs to, minus the identity's own channel posts. This is
   * the `work next [<agent>]` positional's meaning on the feed side.
   */
  to?: string;
  /**
   * Keep only jobs announced by this routing ref — the feed `--owner`
   * filter under a name that cannot collide with the lease `owner`: a ref
   * resolving through the identity registry matches every label of that
   * identity, an unresolvable ref or unreadable registry keeps
   * exact-label matching.
   */
  announcer?: string;
  /**
   * Drop jobs announced by this routing ref — the negative counterpart of
   * `announcer`, fed to the view's `excludeOwnerMatch` through the same
   * `busWorkFeedOwnerMatcher` identity-label rule the feed `--exclude-owner`
   * filter and every bus read's `--exclude-from` share, so "claim the next
   * job X did not announce" is one step instead of a filtered read followed
   * by a manual skip. It composes with `announcer` inside the shared
   * projection: a job whose owner both matches and is excluded drops out,
   * and an unresolvable ref or unreadable registry keeps exact-label
   * matching so unknown identity state never widens the claim.
   */
  excludeAnnouncer?: string;
  /** Keep only jobs announced to `group:<channel>:*` — the feed `--channel` filter. */
  channel?: string;
  /** Keep only jobs announced to a `group:<room>:<topic>` address carrying this topic — the feed `--topic` filter. */
  topic?: string;
  /**
   * Keep only the two-way exchange the `to` agent and one peer name — the
   * feed `--with` filter through the same `busWorkFeedExchangeMatcher`
   * pairwise rule every bus read's `--with` applies: the announcement's
   * `to` address and `owner` (the work.post sender) label must pair one
   * agent identity's labels with the peer's, in either direction, so both
   * legs of the exchange are claim candidates exactly like the filtered
   * feed read shows them. It replaces the `to` addressed-to narrowing the
   * way the feed view's `withMatch` does, requires `to` — with no
   * addressed agent there is no exchange for the peer to bind — and an
   * unresolvable ref or unreadable registry keeps exact-label matching,
   * never widening on unknown state.
   */
  with?: string;
  /** Keep only jobs whose newest retained `work.result` citation carries this outcome — the feed `--result` filter. */
  result?: WorkResultOutcome;
  /**
   * Keep only jobs whose newest retained `work.result` citation diverges
   * from the job's last status move — the same `busWorkJobDivergedResult`
   * verdict `work feed --diverged` and `claim list --diverged` apply: a
   * terminal outcome reported newer than the job's `updatedAt` while the
   * job still reads open, so the dispatch already answered and only the
   * announcer can post the `work.status` that reconciles it. On
   * claim-next the flag narrows which open jobs the walk sees — a
   * diverged job stays an ordinary open candidate (a `failed` report is
   * retryable work, a `complete` one still waits on the announcer's
   * reconcile), so the claim itself is unchanged; it exists for the
   * agent deliberately picking up reported-but-unreconciled work.
   */
  diverged?: boolean;
  /**
   * Keep only jobs whose retained envelope citations include this wire id —
   * the feed `--id` filter. On `claim-next` this is the citation filter,
   * never a claim operation id: each call mints its own op id internally.
   */
  id?: string;
  /** Keep only jobs whose `updatedAt` is at or after this epoch-ms cutoff — the feed `--since` filter. */
  since?: number;
  /** Keep only jobs whose `updatedAt` is strictly before this epoch-ms cutoff — the feed `--before` filter. */
  before?: number;
  /** Keep only jobs whose descriptive text carries this needle — the feed `--contains` filter. */
  contains?: string;
  /**
   * Keep only jobs declaring a claim key overlapping this v2 claim key under
   * `claimKeysOverlap` — the same overlap verdict `claim list --key`, the
   * work feed `--key` filter and `claim acquire` apply, so "claim the next
   * job whose announced scope collides with mine" is one step instead of a
   * filtered read followed by a manual skip. The match reads each job's
   * announced `claimKeys`, never live holds: a `repo:` query matches
   * `repo:`/`path:` declarations in that repo, a `path:` query matches
   * overlapping path globs in that repo plus the covering whole-repo
   * `repo:` claim, and `queue:`/`pr:` queries match same-kind keys only —
   * other kinds never cross, exactly the rule an acquire enforces. The
   * value must parse as a claim key; a well-formed key nothing overlaps is
   * an honest `empty`, never a widened claim. Unlike the read surfaces'
   * `--key`, the filter also picks the lease: each candidate tries only its
   * declared keys overlapping the query, so the acquired claim always lands
   * inside the requested scope — a non-overlapping sibling key (`queue:`
   * included, which never crosses kinds) is never leased in its place, and
   * a job whose overlapping keys are all held counts `held` while its
   * other declared keys stay out of the walk.
   */
  claimKey?: string;
}

export interface BusWorkJobNextOptions extends BusClaimOptions, BusWorkJobNextFilters {
  /** Lease owner routing label; claims coordinate, never authenticate. */
  owner: string;
  /** Lease length in milliseconds; the same 1..CLAIM_MAX_LEASE_MS bound as claim acquire. */
  leaseMs: number;
}

/**
 * The largest number of key-level acquire attempts one `claimNextBusWorkJob`
 * walk makes before answering `capped`. Every attempt runs the full
 * `claimBusWorkJob` path — a fresh work-feed scan, a coordination-table
 * read and a writer-locked acquire that persists even on conflict — so an
 * unbounded walk over a large contended backlog could block the caller for
 * minutes and overshoot any `--wait-ms` deadline by more than one poll.
 * The bound keeps one walk to a few seconds of store reads; a backlog
 * deeper than the budget answers `capped` — an honest "looked at the
 * newest slice, found nothing claimable in it" — rather than silently
 * passing a truncated walk off as the proven-dry `empty`.
 */
export const BUS_WORK_JOB_NEXT_MAX_ATTEMPTS = 32;

/**
 * The outcome of `claimNextBusWorkJob`. `acquired` is the `claimBusWorkJob`
 * acquired shape plus `attempted` — the number of key-level acquire calls
 * made across all candidates before the successful one. `empty` means no
 * candidate could be claimed this pass: `candidates` counts the filtered
 * open jobs with declared claim keys the claims-joined feed showed —
 * `held` counts the candidates whose in-scope declared keys are all held
 * against this requester (every declared key, or under `claimKey` only the
 * keys overlapping the query — a job whose overlapping keys are all held
 * while a non-overlapping sibling stays free still counts held, since the
 * walk never leases out-of-scope): either proven by complete hold coverage
 * at scan time — owner-agnostic, so the shown holds are then re-checked for
 * the one exemption `acquireCoordination` applies, a same-owner team lease,
 * before the candidate counts held — or observed when every tried key
 * answered `conflict` — a live claim on that key that blocks this owner,
 * possibly the requester's own non-team claim — and `attempted` the total
 * key attempts, so
 * `candidates - held` names candidates that failed for other reasons: a
 * job that went non-open or vanished mid-claim, or a store-level refusal.
 * All counts are observed over the filtered scan, never estimated. `capped`
 * shares the `empty` shape but is the honest early stop, not the proven dry
 * well: the walk spent `BUS_WORK_JOB_NEXT_MAX_ATTEMPTS` key attempts
 * without acquiring, so candidates beyond the tried prefix are untried —
 * `candidates`, `held` and `attempted` still report only what was observed.
 * Every other status is an honest failure: `invalid` rejects malformed
 * arguments before any read, and `refused`/`unavailable`/`retryable`/`full`
 * pass through the feed or coordination store's own state — a feed that
 * cannot be read never produces a guessed claim. `skipped` is the
 * claims-joined candidate scan's verified damaged-row count — required on
 * `acquired`, `empty` and `capped`, which only exist after an ok scan that
 * always proves it, and optional on the failure variant: present whenever a
 * scan proved a count (ok or refused reads ran before either verdict) and
 * absent when coverage is unknown — malformed arguments rejected before any
 * read, or a feed that could not be scanned — so an `empty` well or a
 * picked "next" job says how complete the candidate set was: a skipped
 * `work.post` could have announced work the scan never saw.
 */
export type BusWorkJobNextResult =
  | { status: 'acquired'; job: BusWorkJobClaimRef; scope: BusWorkJobClaimScope;
      claim: { claimKey: string; owner: string; leaseMs: number; token: string; leaseUntil: number };
      attempted: number; skipped: number }
  | { status: 'empty' | 'capped'; candidates: number; held: number; attempted: number; skipped: number }
  | { status: 'invalid' | 'refused' | 'unavailable' | 'retryable' | 'full'; reason: string; attempted: number;
      skipped?: number };

/**
 * The keys one candidate tries, `queue:<jobId>` first like `claimBusWorkJob`'s
 * default, ordered by the claims join's per-key hold evidence. Complete
 * coverage computes the provably-free set, so only those keys are tried. Under
 * truncated coverage a shown hold is real but unseen holds are not: keys with
 * no shown hold outrank provably-held ones, which are retried last in case the
 * hold expired between the scan and the attempt — never dropped, since a shown
 * hold can be stale by claim time. Unknown coverage proves nothing per key, so
 * every declared key stays in claim order and the attempt itself decides.
 */
function nextJobClaimKeys(job: BusWorkFeedJob): string[] {
  const queueKey = `queue:${job.id}`;
  const queueFirst = (keys: readonly string[]): string[] =>
    keys.includes(queueKey) ? [queueKey, ...keys.filter(key => key !== queueKey)] : [...keys];
  if (job.freeKeys !== null && job.freeKeys !== undefined && job.freeKeys.length > 0) {
    return queueFirst(job.freeKeys);
  }
  if (job.heldKeys !== null && job.heldKeys !== undefined) {
    const held = new Set(job.heldKeys);
    return [...queueFirst(job.claimKeys.filter(key => !held.has(key))),
      ...queueFirst(job.claimKeys.filter(key => held.has(key)))];
  }
  return queueFirst(job.claimKeys);
}

/**
 * Whether the claims join's shown holds leave one declared key acquirable
 * for `owner`: every live row blocking it is a same-owner team lease — the
 * one pair the coordination table exempts — so the acquire can proceed.
 * An empty hold list answers true: the attempt itself is the authoritative
 * verdict, and a key with no shown blocker under complete coverage is
 * provably free anyway. Shown holds are real but possibly incomplete under
 * truncated coverage, so a true here only buys one bounded attempt, never
 * a guessed claim.
 */
function claimNextKeyAcquirable(jobId: string, key: string, owner: string,
    holdsByJob: ReadonlyMap<string, readonly BusWorkFeedHold[]>): boolean {
  return (holdsByJob.get(jobId) ?? [])
    .filter(hold => hold.claimKey === key)
    .every(hold => hold.owner === owner && hold.origin === 'team');
}

/**
 * Claim the next claimable work-feed job — the job-level companion
 * to `claimNextBusWork`, the same find-then-claim-in-one-step the v1
 * `work next` envelope claim provides. The candidate set is the
 * claims-joined feed view filtered by the `BusWorkJobNextFilters` dims,
 * narrowed to open jobs (`queued`/`rescheduled`) with declared claim keys —
 * the feed `--open` rule minus its complete-coverage exclusion, so a job
 * whose every key is provably held still counts as a held candidate rather
 * than vanishing from the scan. `claimKey` narrows that set post-view to
 * jobs declaring a key overlapping the query under `claimKeysOverlap`, and
 * restricts each candidate's tried keys to the overlapping declared ones —
 * the one dim that also picks the lease, so "claim the next job in this
 * claim scope" lands a lease inside it. Candidates keep the feed view's
 * newest-first `updatedAt` order.
 *
 * Each candidate then runs the same `claimBusWorkJob` path — a fresh feed
 * and coordination read per attempt, so a job that moved between the scan
 * and its turn refuses rather than claiming stale state. A candidate whose
 * `claimable` is provably false counts as held with no attempt spent
 * re-learning what complete hold coverage already proved — except that the
 * coverage verdict is owner-agnostic, so the shown holds are first re-checked
 * for the same-owner team-lease exemption `acquireCoordination` applies: a
 * key whose only blockers are the requester's own team rows is still tried.
 * Otherwise its keys are tried in `queue:<jobId>`-first order over the
 * provably-free set
 * when the join computed one, else under truncated coverage keys with no
 * shown hold before provably-held ones, and under unknown coverage every
 * declared key — a conflict on one key still lets a sibling free key take
 * the lease, and only a candidate whose every tried key conflicts counts as
 * `held`. `refused`/`invalid`
 * per-attempt outcomes (job-not-open, unknown-job, …) mark the candidate
 * stale and move to the next job; `unavailable`/`retryable`/`full` stop
 * the walk and return their own status. The walk itself is bounded:
 * `BUS_WORK_JOB_NEXT_MAX_ATTEMPTS` key attempts per call, after which the
 * result is `capped` — the same observed totals as `empty` but an honest
 * early stop, since candidates beyond the tried prefix were never
 * attempted — so a deep contended backlog cannot stall the caller or
 * overshoot a wait's deadline by more than one bounded pass. Claims
 * coordinate scope only; they grant no execution authority.
 */
export function claimNextBusWorkJob(options: BusWorkJobNextOptions): BusWorkJobNextResult {
  const invalid = (reason: string): BusWorkJobNextResult => ({ status: 'invalid', reason, attempted: 0 });
  if (!JOB_LABEL.test(options.owner)) return invalid('invalid-owner');
  if (!Number.isSafeInteger(options.leaseMs) || options.leaseMs < 1 || options.leaseMs > CLAIM_MAX_LEASE_MS) {
    return invalid('invalid-lease');
  }
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return invalid('invalid-repo');
  if (options.provider !== undefined && !providerSchema.safeParse(options.provider).success) return invalid('invalid-provider');
  if (options.priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(options.priority)) return invalid('invalid-priority');
  if (options.tier !== undefined && !(WORK_TIERS as readonly string[]).includes(options.tier)) return invalid('invalid-tier');
  if (options.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(options.result)) return invalid('invalid-result');
  for (const [flag, value] of [['job', options.jobId], ['to', options.to], ['announcer', options.announcer],
    ['excludeAnnouncer', options.excludeAnnouncer], ['with', options.with], ['id', options.id]] as const) {
    if (value !== undefined && !JOB_LABEL.test(value)) return invalid(`invalid-${flag}`);
  }
  // `with` pairs the exchange with the addressed agent: with no `to` there
  // is no exchange for the peer to bind — the same rule the feed query
  // parser and every bus `--with` surface enforces.
  if (options.with !== undefined && options.to === undefined) return invalid('invalid-with');
  if (options.channel !== undefined && !agentChannelNameSchema.safeParse(options.channel).success) return invalid('invalid-channel');
  if (options.topic !== undefined && !agentChannelNameSchema.safeParse(options.topic).success) return invalid('invalid-topic');
  if (options.since !== undefined && (!Number.isSafeInteger(options.since) || options.since < 0)) return invalid('invalid-since');
  if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0)) return invalid('invalid-before');
  if (options.contains !== undefined &&
      (options.contains.trim() === '' || options.contains.length > BUS_WORK_FEED_CONTAINS_MAX)) {
    return invalid('invalid-contains');
  }
  if (options.claimKey !== undefined && parseClaimKey(options.claimKey) === undefined) {
    return invalid('invalid-key');
  }
  const now = options.now ?? Date.now();
  let feed: BusWorkFeedReadResult;
  try { feed = readBusWorkFeed({ root: options.root, now: () => now, claims: true }); }
  catch { feed = { status: 'unavailable', asOf: new Date(now).toISOString() }; }
  if (feed.status !== 'ok') {
    return { status: feed.status, reason: `work-feed-${feed.status === 'refused' ? feed.reason : feed.status}`, attempted: 0,
      ...(feed.status === 'refused' ? { skipped: feed.skipped } : {}) };
  }
  // The candidate scan's damaged-row count rides every outcome it produced:
  // `empty` is only a proven dry well over the rows the tolerant scan
  // verified, and `acquired` picked its "next" job over the same partial
  // view — a skipped work.post could have announced work never seen.
  const skipped = feed.skipped;
  const view = projectBusWorkFeedView(feed, {
    jobId: options.jobId, repo, provider: options.provider, priority: options.priority, tier: options.tier,
    since: options.since, before: options.before, contains: options.contains,
    channel: options.channel, topic: options.topic, result: options.result,
    diverged: options.diverged || undefined, id: options.id,
    toMatch: options.to === undefined ? undefined : busWorkFeedPendingToMatcher(options.to, { root: options.root }),
    // `with` swaps the addressed-to predicate for the pairwise exchange the
    // feed `--with` filter builds — the same withMatch the feed CLIs and
    // the work-feed query parser pass, so claim-next draws candidates from
    // exactly the exchange `work feed --to <agent> --with <peer>` lists.
    withMatch: options.with === undefined || options.to === undefined ? undefined
      : busWorkFeedExchangeMatcher(options.to, options.with, { root: options.root }),
    ownerMatch: options.announcer === undefined ? undefined : busWorkFeedOwnerMatcher(options.announcer, { root: options.root }),
    excludeOwnerMatch: options.excludeAnnouncer === undefined ? undefined
      : busWorkFeedOwnerMatcher(options.excludeAnnouncer, { root: options.root }),
  });
  if (view.status !== 'ok') return { status: 'unavailable', reason: 'work-feed-view', attempted: 0, skipped };
  // The candidate set is every filtered open job with declared claim keys —
  // the feed `--open` rule minus its complete-coverage exclusion, so a job
  // whose every key is provably held still counts as a held candidate the
  // way `work next`'s drained `empty` reports held work rather than a dry
  // well. Non-open jobs and keyless jobs can never be claimed, so they are
  // not candidates at all. `claimKey` narrows candidates post-view to jobs
  // declaring a key overlapping the query — the same `claimKeysOverlap`
  // verdict every `--key` read and `claim acquire` apply.
  const claimKey = options.claimKey;
  const candidates = view.jobs.filter(job => BUS_FEED_OPEN_STATUSES.has(job.status) && job.claimKeys.length > 0
    && (claimKey === undefined || job.claimKeys.some(declared => claimKeysOverlap(claimKey, declared))));
  // The claims join's shown holds grouped per job, for the `claimable ===
  // false` recheck below: "every declared key held" is owner-agnostic, but a
  // same-owner team lease never blocks its holder's acquire.
  const { holdsByJob } = busWorkFeedHoldIndex(view.claims);
  const opId = newBusClaimOpId();
  let attempted = 0, held = 0;
  for (const job of candidates) {
    // `claimKey` narrows the lease as well as the candidate set: only
    // declared keys overlapping the query are tried, in the same
    // queue-first/free-first order `nextJobClaimKeys` computes, so the
    // claim lands inside the requested scope and a non-overlapping sibling
    // is never leased in its place. An empty overlap set means complete
    // hold coverage already proved every in-scope key held (the only way
    // `nextJobClaimKeys` can drop every overlapping key is its freeKeys
    // path) — the candidate counts held with no attempt spent, the same
    // accounting `claimable === false` gives.
    const keys = claimKey === undefined ? nextJobClaimKeys(job)
      : nextJobClaimKeys(job).filter(key => claimKeysOverlap(claimKey, key));
    if (keys.length === 0) { held += 1; continue; }
    // Complete hold coverage proved every declared key held — but "held" is
    // owner-agnostic: the coordination table exempts a same-owner team
    // lease, so a key whose only shown blockers are the requester's own
    // team rows is still acquirable. Re-check the shown holds before
    // counting the candidate held; under truncated coverage an unseen hold
    // can still conflict, which the attempt itself reports.
    if (job.claimable === false &&
        !keys.some(key => claimNextKeyAcquirable(job.id, key, options.owner, holdsByJob))) {
      held += 1; continue;
    }
    let conflicted = false, stale = false;
    for (const key of keys) {
      // The attempt budget bounds the whole walk: each try re-reads the
      // feed and coordination stores, so a backlog deeper than the budget
      // answers capped — never a proven-dry empty over untried candidates.
      if (attempted >= BUS_WORK_JOB_NEXT_MAX_ATTEMPTS) {
        return { status: 'capped', candidates: candidates.length, held, attempted, skipped };
      }
      attempted += 1;
      const result = claimBusWorkJob({ job: job.id, owner: options.owner, leaseMs: options.leaseMs,
        key, root: options.root, now, id: opId });
      if (result.status === 'acquired') {
        return { status: 'acquired', job: result.job, scope: result.scope, claim: result.claim, attempted, skipped };
      }
      if (result.status === 'conflict') { conflicted = true; continue; }
      if (result.status === 'unavailable' || result.status === 'retryable' || result.status === 'full') {
        return { status: result.status, reason: result.reason, attempted, skipped };
      }
      // refused/invalid: the job moved between the scan and this attempt —
      // unknown-job, job-not-open or a claim-layer refusal. Job-level stale:
      // its remaining keys cannot rescue it, so the walk moves on.
      stale = true;
      break;
    }
    if (conflicted && !stale) held += 1;
  }
  return { status: 'empty', candidates: candidates.length, held, attempted, skipped };
}

// ─── Wait-for-work claims ───────────────────────────────────────────

/** The `--wait-ms` bound every bus claim wait shares — the same 1..300000
 * window `fleet bus-wait-claim` polls under, so a unified-surface wait can
 * never outlive the fleet primitive's own cap. */
export const BUS_WORK_JOB_WAIT_MAX_MS = 300_000;

export interface BusWorkJobNextWaitOptions extends BusWorkJobNextOptions {
  /** Milliseconds to keep polling for a claimable job before answering
   * `timeout`; the same 1..BUS_WORK_JOB_WAIT_MAX_MS bound
   * `validBusWaitClaimRequest` applies to the envelope-side wait. */
  waitMs: number;
}

/** `claimNextBusWorkJob`'s union plus the two terminal states only a wait
 * can produce: `timeout` when the deadline expires with nothing claimable
 * and `cancelled` when the caller's signal aborts. Neither carries scan
 * totals — the last poll's `empty` counts describe a moment that has
 * already passed, so the wait reports its own honest end state instead of
 * re-serving stale numbers. `skipped` is the exception: it is not a work
 * count but the last completed poll's proven damaged-row coverage, still
 * fact about the store when the wait ends — present whenever a poll
 * finished a scan that proved one, absent when no poll did (an abort
 * before the first scan, or scans that never completed). */
export type BusWorkJobNextWaitResult = BusWorkJobNextResult | { status: 'timeout' | 'cancelled'; skipped?: number };

export function validBusWorkJobNextWaitOptions(options: BusWorkJobNextWaitOptions): boolean {
  return Number.isSafeInteger(options.waitMs) && options.waitMs >= 1 && options.waitMs <= BUS_WORK_JOB_WAIT_MAX_MS;
}

/**
 * The blocking companion to `claimNextBusWorkJob` — the job-level
 * counterpart of `waitClaimBusWork`, which already wraps the v1 envelope
 * claim for `fleet bus-wait-claim`. Each poll runs the full
 * `claimNextBusWorkJob` scan, so every filter dim applies identically on
 * every pass and a job announced mid-wait becomes claimable the moment it
 * lands. `empty`, `capped` and `retryable` are the only retryable
 * outcomes: a dry well, an attempt-budget early stop or a momentary store
 * hiccup keeps polling until the deadline — a `capped` poll re-walks the
 * same bounded prefix each pass, so it costs one bounded scan, never the
 * unbounded walk the budget exists to prevent — while `acquired`,
 * `invalid`, `refused`, `unavailable` and `full` return on the spot — an
 * unreadable feed or hold table never becomes a guessed claim no matter
 * how long the wait runs. Claims coordinate scope only; they grant no
 * execution authority.
 */
export async function waitClaimNextBusWorkJob(
  request: BusWorkJobNextWaitOptions, signal?: AbortSignal): Promise<BusWorkJobNextWaitResult> {
  if (!validBusWorkJobNextWaitOptions(request)) {
    return { status: 'invalid', reason: 'invalid-wait', attempted: 0 };
  }
  const deadline = performance.now() + request.waitMs;
  // The freshest proven damaged-row count any completed poll reported rides
  // the wait's own end states: timeout/cancelled stay bare of work totals,
  // but the coverage of the last finished scan is still store fact.
  let lastSkipped: number | undefined;
  const end = (status: 'timeout' | 'cancelled'): BusWorkJobNextWaitResult =>
    ({ status, ...(lastSkipped === undefined ? {} : { skipped: lastSkipped }) });
  for (;;) {
    if (signal?.aborted) return end('cancelled');
    const result = claimNextBusWorkJob(request);
    // A successful claim always wins, even if cancellation arrived during the call.
    if (result.status !== 'empty' && result.status !== 'capped' && result.status !== 'retryable') return result;
    if (result.skipped !== undefined) lastSkipped = result.skipped;
    if (signal?.aborted) return end('cancelled');
    const remaining = deadline - performance.now();
    if (remaining <= 0) return end('timeout');
    try { await delay(Math.min(250, remaining), undefined, { signal }); }
    catch (error) {
      if (signal?.aborted) return end('cancelled');
      throw error;
    }
    if (signal?.aborted) return end('cancelled');
    if (performance.now() >= deadline) return end('timeout');
  }
}
