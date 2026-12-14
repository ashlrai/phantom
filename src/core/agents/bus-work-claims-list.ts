/**
 * `agents bus work claims`: the durable per-envelope work-claim journal —
 * the `bus-work-claims` table `mutateBusWorkClaim` writes one row per
 * claimed bus receipt into (id, cursor, receivedAt, owner, leaseUntil,
 * completedAt). Unlike the coordination `claim list` read — which shows
 * only live leases and drops a settled row the moment release or complete
 * splices it — this journal is the authoritative per-receipt record: it
 * retains `completedAt` completion tombstones and the exact
 * `<id>:<cursor>:<receivedAt>` receipt coordinates until the receipt TTL
 * sweeps them, so "which envelopes did I claim, and did I finish them" is
 * answerable after the coordination mirror is gone. Every field is a
 * structured label, stamp or count — the fencing token never leaves
 * `bus-work-claims.ts` — so a `--contains` match is always visible in the
 * row it selects.
 *
 * Every journal row also resolves the live envelope its claim leased —
 * the same `(id, cursor, receivedAt)` receipt triple `bus next` pinned,
 * looked up over the read's one tolerant bus scan — so the list answers
 * "what did each claim cover" in the same read instead of one
 * `agents bus show` per row. A row whose pinned generation expired or was
 * reclaimed reports `message.status:'not-found'` — a same-id receipt that
 * replaced it is a different generation the claim does not cover — and an
 * unreadable store degrades every row's annotation to `unavailable`
 * rather than failing the journal read, the same rule `held` follows.
 * The resolved summary joins the `--contains` search and a `--job` filter
 * keeps only rows whose leased body cites that job under the shared
 * `busBodyJobMatch` citation rule — a row whose message cannot be read
 * names no provable citation and never matches, the same "unknown stays
 * out" rule every bus read's job filter applies. The leased envelope's
 * declared claim keys feed the same overlap verdict every sibling bus
 * read's `--key` applies — a `work.post` body's `claimKeys` list or a
 * `work.claim`/`work.release`/`work.result` body's own `claimKey` under
 * `busBodyClaimKeys`, matched by `claimKeysOverlap` — so "which of my
 * claims cover envelopes declaring claim scope colliding with mine" is
 * one filtered journal read; a row whose message cannot be resolved
 * names no provable claim keys and never matches either. The leased
 * body's own kind discriminator feeds the same `--body-kind` match every
 * sibling bus read applies — `busBodyKind`'s v2 `kind` field, a
 * `worker-handoff` assignment, a notice kind, a bus-transport v1
 * `protocol.kind` or a `type`/`schema` notice discriminator, exact and
 * case-sensitive — so "which of my claims leased work.post announcements"
 * is one filtered journal read; a row whose message cannot be resolved
 * or whose body carries no discriminator names no provable kind and
 * never matches either. The leased body's own repo scope feeds the same
 * `--repo` match every bus read applies — the `busBodyRepoMatch` verdict
 * decomposed over the resolved message's `repo` slug (a `work.post`
 * body's own `repo` field) and `claimKeys` evidence: the slug equal
 * case-insensitively, or any declared claim key repo-scoped to the
 * normalized `owner/name` key (`repo:`/`path:`/`pr:` — `queue:` keys
 * name no repo and never match) — so "which of my claims cover
 * envelopes concerning this repo" is one filtered journal read; a row
 * whose message cannot be resolved or whose body names no repo never
 * matches either. The leased
 * envelope's own
 * routing labels feed the same sender, recipient, channel/topic and
 * exchange dims every sibling bus read applies — `--from`,
 * `--exclude-from`, `--to`, `--with`, `--channel` and `--topic` decide on
 * the resolved message's `from`/`to` exactly like `agents bus
 * dead-letters` decides on a report's ORIGINAL labels, so "which of my
 * claims cover mail from this agent, to this agent, or in this room" is
 * one filtered journal read; a row whose message cannot be resolved names
 * no provable endpoint and never satisfies a routing filter either. The
 * leased envelope's own band and body-citation fields feed the remaining
 * dims every sibling bus read applies — `--priority` the resolved
 * message's `priority` band, `--thread` the kind-scoped `busBodyThread`
 * label a `note`/`context` body carries, `--result` the kind-scoped
 * `busBodyResultOutcome` a `work.result` body reports and
 * `--in-reply-to` the body's own `inReplyTo` citation — the same
 * evidence `work mine`'s claims section annotates and filters on, so
 * "which of my claims leased P0 mail, a reply to envelope X, or a
 * failed result receipt" is one filtered journal read; a row whose
 * message cannot be resolved, or whose body carries no such field,
 * names no provable value and never matches either. The resolved
 * message's `job` feed annotation feeds the same reconciliation verdict
 * every sibling work read's `--diverged` applies —
 * `busWorkJobDivergedResult` over the feed job the leased body's primary
 * job citation resolves to — so "which of my claimed envelopes concern
 * work that reported a terminal outcome but was never reconciled" is
 * one filtered journal read; a row whose message cannot be resolved,
 * names no primary job citation, or whose feed state cannot prove the
 * verdict never matches — unknown stays out, never a widened match. The
 * same annotation feeds the cited job's own attribute filters every
 * sibling work read carries — `--provider` the feed job's provider,
 * `--status` its newest accepted `work.status` state and `--tier` the
 * dispatch tier its `work.post` announcement declared — so "which of my
 * claimed envelopes concern jobs announced for provider X, currently
 * blocked, or dispatched at frontier tier" is one filtered journal read;
 * a row whose message cannot be resolved, names no primary job citation,
 * or whose feed state cannot prove the attribute never matches either.
 * The same annotation's `owner` — the `work.post` announcement's sender,
 * the job's announcer — feeds the `--announcer`/`--exclude-announcer`
 * pair under the same `busWorkFeedOwnerMatcher` identity-label resolution
 * `claim list --announcer`, `work claim-next --announcer` and the feed
 * `--owner`/`--exclude-owner` filters apply, named `announcer` because
 * `owner`/`excludeOwner` already name the claim holder on this read, so
 * "which of my claimed envelopes concern jobs announced by agent X, or
 * by anyone but X" is one filtered journal read; a row whose message
 * cannot be resolved, names no primary job citation, or whose feed state
 * cannot prove the announcer satisfies neither verdict and never
 * matches either — unknown stays out, never a widened match.
 *
 * Rows sort newest `receivedAt` first (the claimed envelope's arrival, id
 * then cursor breaking ties), the recency order a claim-journal read
 * wants; `source` keeps the store state honest — `missing` is a
 * verified-empty table, `unavailable` means claims are unknown, not
 * absent.
 */
import { CLAIM_MAX_ROWS, busWorkClaimState, inspectBusWorkClaims,
  type BusWorkClaimState, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import { scanBusInbox, type BusInboxReceipt } from '../fleet/bus-inbox.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { BUS_PRIORITIES, type BusPriority } from '../fleet/bus-envelope.js';
import { agentChannelNameSchema, agentRefAddressMatcher, readAgentRegistry, resolveAgent, type AgentRegistry } from './bus-identity.js';
import { busBodyFallbackSummary, busBodyInReplyTo, busBodyJobId, busBodyJobIds, busBodySummary, busReadContains,
  busReadContainsMatch, jobAnnotationFromFeed, type BusEnvelopeLookupJob } from './bus-unified.js';
import { WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS, busBodyClaimKeys, busBodyKind, busBodyRepo,
  busBodyResultOutcome, busBodyThread, claimKeyRepoMatch, claimKeysOverlap, parseClaimKey, providerSchema,
  type Participant, type WorkDispatch, type WorkJob, type WorkResultOutcome } from './bus-v2-schema.js';
import { busWorkFeedOwnerMatcher, busWorkFeedRepoKey, busWorkJobDivergedResult, readBusWorkFeed,
  type BusWorkFeedJob, type BusWorkFeedReadResult } from './bus-work-feed-read.js';
import { scrubSecrets } from '../util/scrub.js';

/** The lifecycle state one journal row reports, computed against the read clock. */
export type { BusWorkClaimState };

/** Every state the journal classifier can report, for CLI/API argument checks. */
export const BUS_WORK_CLAIM_STATES: readonly BusWorkClaimState[] = ['live', 'completed', 'expired'];

/**
 * The live envelope one journal row's claim leased — the same resolution
 * `agents bus show` performs per id and `work mine`'s claims section
 * shares across a digest, here pinned by the row's own
 * `(cursor, receivedAt)` receipt triple. `resolved` carries the scrubbed
 * one-line summary, the raw `to`/`from` routing labels (`fromAgent` the
 * resolved handle or null), the body's own kind discriminator, every job
 * id the body cites under the `busBodyJobMatch` rule, and `job` — the
 * live feed state of the primary citation, present only on job-citing
 * bodies and reporting the feed's own refusal/unavailable state when the
 * projection cannot answer. `not-found` means the pinned receipt is no
 * longer live — expired or reclaimed by a newer same-id generation the
 * claim does not cover; `unavailable` means the bus store itself could
 * not be read, so the message state is unknown, never absent.
 */
export type BusWorkClaimMessage =
  | { status: 'resolved'; id: string; cursor: number;
      /** ISO receipt time of the pinned envelope. */
      ts: string;
      /** ISO expiry of the retained envelope the claim leased. */
      expiresAt: string;
      priority: BusPriority;
      /** Raw `to` routing label the envelope was addressed to. */
      to: string;
      /** Raw `from` routing label; `fromAgent` is its resolved handle or null. */
      from: string;
      fromAgent: string | null;
      /** Protocol body kind verbatim (`task`, `work`, `note`, ...); null when the body carries none. */
      bodyKind: string | null;
      /** Scrubbed, single-line body summary, clipped to the list bound. */
      summary: string;
      /** Same live feed citation `agents bus show` resolves, present only on the primary job-citing body. */
      job?: BusEnvelopeLookupJob;
      /** Every job id the leased body names under the `busBodyJobMatch`
       * citation rule — the feed `jobId`/`taskId` citation plus the
       * `job:<id>` thread bucket — sorted and deduplicated; the set a
       * `--job` filter matches against. Absent when the body names no job. */
      jobIds?: string[]
      /** Every claim key the leased body declares under the shared
       * `busBodyClaimKeys` rule — a `work.post` body's `claimKeys` list, a
       * `work.claim`/`work.release`/`work.result` body's own `claimKey` —
       * sorted and deduplicated; the set a `--key` filter matches against
       * under `claimKeysOverlap`. Absent when the body declares no key. */
      claimKeys?: string[]
      /** The leased body's own `owner/name` repo slug — the `work.post`
       * body's `repo` field verbatim under the shared `busBodyRepo` read;
       * absent when the body declares none (every other body kind names
       * its repo through `claimKeys` instead). The `--repo` filter's
       * own-slug leg reads it beside `claimKeys`, the same evidence
       * `busBodyRepoMatch` decides on the raw body. */
      repo?: string
      /** The leased body's own `inReplyTo` citation verbatim — the same
       * own-property field every bus read's `--in-reply-to` matches,
       * never the `replyTo` alias; absent when the body cites nothing
       * through that field. */
      inReplyTo?: string
      /** The leased body's own v2 `thread` label verbatim — the same
       * kind-scoped `busBodyThread` field every bus read's `--thread`
       * matches; absent when the body is not a `note`/`context` or
       * declares none, so it never matches a thread filter. */
      thread?: string
      /** The leased body's own `work.result` outcome verbatim — the same
       * kind-scoped `busBodyResultOutcome` field every bus read's
       * `--result` matches; absent when the body is not a `work.result`
       * or reports no outcome, so it never matches a result filter. */
      resultOutcome?: string }
  | { status: 'not-found'; id: string }
  | { status: 'unavailable'; id: string };

/** A journal row plus its computed lifecycle state and resolved message. */
export interface BusWorkClaimRow extends BusWorkClaimView {
  state: BusWorkClaimState;
  /** The live envelope this row's claim leased — resolved over the read's
   * one bus scan, so every listed row carries the annotation. */
  message: BusWorkClaimMessage;
}

export interface BusWorkClaimsListOptions {
  /** Fleet root the journal and bus store share; defaults to the shared fleet root. */
  root?: string;
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
  /**
   * When set, only rows in this lifecycle state — `live` (lease still
   * held), `completed` (settled with `completedAt`) or `expired` (lease
   * lapsed unsettled). Absent lists every retained row, so the completed
   * and expired history the journal uniquely keeps stays visible.
   */
  state?: string;
  /**
   * When set, only rows whose claim owner matches this routing ref — a
   * handle, `agent:<handle>`, stable id or alias. A ref that resolves
   * through the identity registry matches every label of that identity; an
   * unresolvable ref, or an unreadable registry, matches the exact owner
   * label only — the same rule `claim list --owner` applies.
   */
  owner?: string;
  /**
   * When set, drop rows whose claim owner matches this routing ref — the
   * same identity-label resolution `owner` applies, inverted. Composes
   * with `owner`: a holder both included and excluded lists nothing.
   */
  excludeOwner?: string;
  /** When set, only the row journaled for this exact bus envelope id. */
  id?: string;
  /**
   * When set, only rows whose leased envelope cites this job under the
   * shared `busBodyJobMatch` citation rule — the feed `jobId`/`taskId`
   * citation or the `job:<id>` thread bucket — the same `--job` every bus
   * read applies. A row whose message cannot be resolved names no
   * provable citation and never matches, so unknown identity state never
   * widens the filter.
   */
  job?: string;
  /**
   * When set, keep only rows whose leased envelope declares a claim key
   * overlapping this v2 claim key under `claimKeysOverlap` — the same
   * overlap verdict `claim list --key`, `work statuses --key` and
   * `claim acquire` apply: a `repo:` query matches declared `repo:`/`path:`
   * keys in that repo, same-kind keys only otherwise. The match reads the
   * leased body's declared claim keys, never live holds, so "which of my
   * claims cover envelopes declaring claim scope colliding with mine" is
   * one filtered journal read. A row whose message cannot be resolved
   * names no provable claim keys and never matches, the same "unknown
   * stays out" rule `--job`'s citation match keeps. The value takes the
   * v2 claim-key grammar `parseClaimKey` owns — wider than the printable
   * routing-label bound `id`/`job` validate under.
   */
  key?: string;
  /**
   * When set, keep only rows whose leased envelope's body carries this
   * exact kind discriminator under the shared `busBodyKind` match every
   * bus read's `--body-kind` applies — the v2 `kind` field, a
   * `worker-handoff` assignment, a notice kind, a bus-transport v1
   * `protocol.kind` or a `type`/`schema` notice discriminator, matched
   * exactly and case-sensitively so "which of my claims leased work.post
   * announcements" or "which leased result receipts" is one filtered
   * journal read. The value takes the printable routing-label bound
   * `id`/`job` validate under. A row whose message cannot be resolved,
   * or whose resolved body carries no discriminator, names no provable
   * kind and never matches — unknown stays out of the match rather than
   * being counted as kindless, the same rule `--job`'s citation match
   * keeps.
   */
  bodyKind?: string;
  /**
   * When set, keep only rows whose leased envelope provably scopes to
   * this `owner/name` repo — the same `busBodyRepoMatch` verdict and
   * `busWorkFeedRepoKey` normalization every bus read's `--repo`
   * applies: a `work.post` body's own `repo` slug equal
   * case-insensitively, or any claim key the body declares repo-scoped
   * to it under `claimKeyRepoMatch` (`repo:`/`path:`/`pr:` keys —
   * `queue:` keys name no repo and never match). The verdict reads the
   * resolved message's own `repo` slug and `claimKeys` evidence, so
   * "which of my claims cover envelopes concerning this repo" is one
   * filtered journal read; a row whose message cannot be resolved, or
   * whose body names no repo, never matches — unknown stays out, never
   * a widened match. The value takes the owner/name slug grammar;
   * anything else is an invalid read.
   */
  repo?: string;
  /**
   * When set, keep only rows whose leased envelope's `from` routing label
   * matches this ref — a handle, `agent:<handle>`, stable id or alias
   * resolved through the identity registry into every label of that
   * identity, exact-label matching kept when the ref resolves to nothing
   * or the registry is unreadable: the same `agentRefAddressMatcher` rule
   * every bus `--from` read applies. A row whose message cannot be
   * resolved names no provable sender and never matches.
   */
  from?: string;
  /**
   * When set, drop rows whose leased envelope's `from` routing label
   * matches this ref — the same identity-label resolution `from` applies,
   * inverted. Composes with `from`: an envelope both included and
   * excluded lists nothing, and a row whose message cannot be resolved
   * cannot prove it is NOT from the excluded ref, so it drops out too —
   * unknown stays out of every routing verdict.
   */
  excludeFrom?: string;
  /**
   * When set, keep only rows whose leased envelope's `to` routing label
   * matches this ref — the same `agentRefAddressMatcher` rule `from`
   * applies on the recipient side. A `group:<room>:<topic>` address
   * resolves to no identity label, so room-addressed mail never matches —
   * `--channel`/`--topic` are its filters. A row whose message cannot be
   * resolved names no provable recipient and never matches.
   */
  to?: string;
  /**
   * When set, keep only the two-way exchange the `to` ref and this peer
   * name — the same pairwise rule `agents bus dead-letters --with` and
   * `work mine --with` apply, decided on the leased envelope's own
   * `to`/`from`: one endpoint a label of the `to` identity, the other a
   * label of the peer, in either direction. It requires `to` and replaces
   * the `to` recipient predicate rather than narrowing it, so both legs
   * of the exchange list; a row naming no provable endpoint pair never
   * matches — unknown stays out, never a widened match.
   */
  with?: string;
  /**
   * When set, keep only rows whose leased envelope's `to` label carries
   * `group:<name>:` — the same raw room prefix every bus read's
   * `--channel` matches. A row whose message cannot be resolved, or whose
   * recipient names no group address, never matches.
   */
  channel?: string;
  /**
   * When set, keep only rows whose leased envelope's `to` label is a
   * well-formed `group:<room>:<topic>` address carrying this exact topic
   * component — the same `groupAddressTopicOf` match every bus read's
   * `--topic` applies, composing with `channel` into one room AND one
   * topic while an agent address, a bare label or a `group:<room>`
   * without a topic never matches. The value takes the strict
   * channel-name grammar; a row proving no group-address recipient never
   * matches either.
   */
  topic?: string;
  /**
   * When set, keep only rows whose leased envelope reports this exact
   * P0..P3 band — the resolved message's own `priority`, the same
   * envelope-band equality every bus read's `--priority` applies. A row
   * whose message cannot be resolved names no provable band and never
   * matches — unknown stays out, never a widened match.
   */
  priority?: BusPriority;
  /**
   * When set, keep only rows whose leased envelope's body carries this
   * exact v2 thread label under the kind-scoped `busBodyThread` own-field
   * match every bus read's `--thread` applies — a `note`/`context`
   * body's `thread` field; every other body kind and a note declaring
   * none never match. The value takes the printable routing-label bound
   * `id`/`job` validate under. A row whose message cannot be resolved,
   * or whose body carries no thread label, names no provable thread and
   * never matches — unknown stays out, never a widened match.
   */
  thread?: string;
  /**
   * When set, keep only rows whose leased envelope's body cites this
   * envelope id through its own `inReplyTo` field — the same
   * own-property exact match `busBodyInReplyToMatch` gives every bus
   * read's `--in-reply-to`, never the `replyTo` alias or a substring.
   * The value takes the printable routing-label bound `id`/`job`
   * validate under. A row whose message cannot be resolved, or whose
   * body cites no `inReplyTo`, names no provable citation and never
   * matches — unknown stays out, never a widened match.
   */
  inReplyTo?: string;
  /**
   * When set, keep only rows whose leased envelope's body is a
   * `work.result` reporting this outcome — the same kind-scoped
   * `busBodyResultOutcome` own-field match every bus read's `--result`
   * applies, so every other body kind and a `work.result` carrying no
   * outcome never match. The value takes the `WORK_RESULT_OUTCOMES`
   * vocabulary the work feed's `--result` filter validates; anything
   * else is an invalid read. A row whose message cannot be resolved
   * names no provable outcome and never matches — unknown stays out,
   * never a widened match.
   */
  result?: WorkResultOutcome;
  /**
   * When true, keep only rows whose leased envelope's resolved `job`
   * annotation — the live feed state of the body's primary job citation,
   * the same `BusEnvelopeLookupJob` `agents bus show` resolves — reports
   * `feed:'ok'` with a job `busWorkJobDivergedResult` flags diverged: the
   * job's newest retained terminal `work.result` citation postdates its
   * last status move while it still reads open, the same reconciliation
   * verdict `work feed --diverged`, `work statuses --diverged`,
   * `claim list --diverged`, `work claim-next --diverged` and
   * `work mine --diverged` apply. "Which of my claimed envelopes concern
   * work that reported an outcome but was never reconciled" is one
   * filtered journal read instead of a `work feed --diverged` page
   * cross-referenced against this list by hand. The verdict reads only
   * the annotation the row already carries, so it costs no extra store
   * read; a row whose message cannot be resolved, names no primary job
   * citation, or whose feed state is refused/unavailable/absent names no
   * provable divergence and never matches — unknown stays out of the
   * verdict, the same rule every sibling `--diverged` read keeps.
   */
  diverged?: boolean;
  /**
   * When set, keep only rows whose leased envelope's resolved `job`
   * annotation reports `feed:'ok'` with a job whose provider is this
   * PROVIDERS member — the provider the `work.post` announcement resolved
   * to, the same verdict `work feed --provider`, `work statuses
   * --provider` and `work claim-next --provider` apply, decided over the
   * primary job citation's live feed state the row already carries. "Which
   * of my claimed envelopes concern jobs announced for provider X" is one
   * filtered journal read; a row whose message cannot be resolved, names
   * no primary job citation, or whose feed state cannot prove the
   * provider never matches — unknown stays out, never a widened match.
   */
  provider?: Participant['provider'];
  /**
   * When set, keep only rows whose leased envelope's resolved `job`
   * annotation reports `feed:'ok'` with a job whose status is this
   * WORK_STATUSES member — the job's newest accepted `work.status`
   * receipt's state, the same verdict `work feed --status` and `work
   * statuses --status` apply, decided over the primary job citation's
   * live feed state the row already carries. "Which of my claimed
   * envelopes concern jobs currently blocked, failed or still queued" is
   * one filtered journal read; a row whose message cannot be resolved,
   * names no primary job citation, or whose feed state cannot prove the
   * status never matches — unknown stays out, never a widened match.
   */
  status?: WorkJob['status'];
  /**
   * When set, keep only rows whose leased envelope's resolved `job`
   * annotation reports `feed:'ok'` with a job whose announcement declared
   * this dispatch tier — the `work.post` body's own `dispatch.tier`, the
   * same verdict `work feed --tier`, `work statuses --tier` and `work
   * claim-next --tier` apply, decided over the primary job citation's
   * live feed state the row already carries. A job announcing no dispatch
   * spec declares no tier and never matches, the same "unknown stays
   * out" rule the feed keeps; a row whose message cannot be resolved,
   * names no primary job citation, or whose feed state cannot prove the
   * tier never matches either.
   */
  tier?: WorkDispatch['tier'];
  /**
   * When set, keep only rows whose leased envelope's resolved `job`
   * annotation reports `feed:'ok'` with a job whose `owner` — the
   * `work.post` announcement's sender, the job's announcer — matches
   * this routing ref under the same `busWorkFeedOwnerMatcher`
   * identity-label resolution `claim list --announcer`, `work
   * claim-next --announcer` and the feed `--owner` filter apply,
   * decided over the primary job citation's live feed state the row
   * already carries. Named `announcer`, not `owner`, because
   * `owner`/`excludeOwner` already name the claim holder on this read.
   * "Which of my claimed envelopes concern jobs announced by agent X"
   * is one filtered journal read; a row whose message cannot be
   * resolved, names no primary job citation, or whose feed state cannot
   * prove the announcer never matches — unknown stays out, never a
   * widened match.
   */
  announcer?: string;
  /**
   * When set, keep only rows whose leased envelope's resolved `job`
   * annotation reports `feed:'ok'` with a job whose `owner` announcer
   * label does NOT match this routing ref under the same
   * `busWorkFeedOwnerMatcher` identity-label resolution `announcer`
   * applies, applied inverted — the `claim list --exclude-announcer`,
   * `work claim-next --exclude-announcer` and feed `--exclude-owner`
   * counterpart. It composes conjunctively with `announcer` and every
   * other filter; a row whose message cannot be resolved, names no
   * primary job citation, or whose feed state cannot prove the
   * announcer satisfies neither verdict and never matches — the same
   * "unknown stays out" rule `announcer` keeps, since a row naming no
   * provable job cannot prove its announcer is anyone but the excluded
   * ref either.
   */
  excludeAnnouncer?: string;
  /**
   * When set, only rows whose `receivedAt` — the claimed envelope's arrival
   * stamp — lands at or after this epoch-ms cutoff: the inclusive lower
   * bound every bus read's `--since` applies.
   */
  since?: number;
  /**
   * When set, only rows whose `receivedAt` lands strictly before this
   * epoch-ms cutoff — the exclusive upper bound composing with `since`
   * into one `[since, before)` window, the same rule every bus read's
   * `--before` applies.
   */
  before?: number;
  /**
   * When set, keep only rows whose rendered fields carry this needle — the
   * same `busReadContains`/`busReadContainsMatch` rule every bus read's
   * `--contains` applies, matched over the fields the list renders: `id`,
   * `owner`, `state` and the resolved message's scrubbed `summary`, so a
   * match is always visible in the row it selects.
   */
  contains?: string;
  /**
   * When set, keep the first rows of the filtered order — newest
   * `receivedAt` first — and report `matched` (the filtered total before
   * the slice) and `omitted` (the rows beyond the shown page): the same
   * honest-truncation pair `claim list --limit` and `work statuses --limit`
   * report, so a cut never passes a truncated slice off as the whole
   * journal.
   */
  limit?: number;
}

/** The journal's own row bound — a page can cover the whole table. */
export const BUS_WORK_CLAIMS_LIMIT_MAX = CLAIM_MAX_ROWS;

/** How an `owner`/`excludeOwner` filter resolved, so a label match is never mistaken for identity proof. */
export interface BusWorkClaimsOwnerMatch {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Stable id the ref resolved to; null means rows matched the exact owner label only. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

export type BusWorkClaimsListResult =
  | { status: 'ok'; source: 'missing' | 'available'; claims: BusWorkClaimRow[]; asOf: string;
      owner?: BusWorkClaimsOwnerMatch; excludeOwner?: BusWorkClaimsOwnerMatch;
      /** Damaged retained rows the shared bus scan skipped while resolving
       * leased messages — present only when at least one row ran the
       * resolution over a readable scan, so a `not-found` verdict never
       * passes off partial coverage as proven; absent when the store was
       * unreadable (coverage unknown, never a verified zero) or no rows
       * needed resolution. */
      messageSkipped?: number;
      /** Rows the filters kept before a `limit` page — present only when `limit` was given. */
      matched?: number;
      /** Matched rows beyond the shown page — present only when `limit` was given. */
      omitted?: number }
  | { status: 'invalid' | 'unavailable'; asOf: string };

const OWNER_LABEL = /^[\x21-\x7e]{1,256}$/;
/** The printable routing-label bound bus envelope ids share — the claim `id` and `job` grammar: 1-128 chars. */
const ID_LABEL = /^[\x21-\x7e]{1,128}$/;
/** The scrubbed, single-line, clipped display bound the resolved summary shares with `work mine`. */
const WORK_CLAIMS_SUMMARY_MAX = 200;

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function claimRowField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The resolved variant of `BusWorkClaimMessage` — the shape job citations annotate in place. */
type ResolvedBusWorkClaimMessage = Extract<BusWorkClaimMessage, { status: 'resolved' }>;

/** A journal row before its leased envelope resolves — the state is computed, the message is not yet known. */
type BusWorkClaimSeed = BusWorkClaimView & { state: BusWorkClaimState };

/**
 * Resolve every journal row's leased envelope over the read's one tolerant
 * bus scan — the same `(id, cursor, receivedAt)` pin `bus next` recorded,
 * so a same-id receipt that replaced the pinned generation reports
 * `not-found`, never the wrong message. A store that cannot be read
 * degrades every annotation to `unavailable` and reports no skipped count
 * — coverage stays unknown rather than a verified zero; a readable scan
 * returns its skipped damaged-row count so partial coverage is never
 * passed off as complete. The feed read that annotates job citations runs
 * once, lazily, only when a resolved body names a job.
 */
function annotateClaimMessages(seeds: BusWorkClaimSeed[], root: string | undefined, now: number,
  registry: AgentRegistry | undefined): { rows: BusWorkClaimRow[]; skipped?: number } {
  if (seeds.length === 0) return { rows: [] };
  const scan = scanBusInbox({ root, now: () => now });
  if (scan.source === 'unavailable') {
    return { rows: seeds.map(seed => ({ ...seed, message: { status: 'unavailable', id: seed.id } })) };
  }
  const byId = new Map<string, BusInboxReceipt[]>();
  for (const receipt of scan.rows) {
    const list = byId.get(receipt.envelope.id);
    if (list === undefined) byId.set(receipt.envelope.id, [receipt]);
    else list.push(receipt);
  }
  const jobCitations: Array<{ message: ResolvedBusWorkClaimMessage; jobId: string }> = [];
  const rows = seeds.map((seed): BusWorkClaimRow => {
    const pinned = (byId.get(seed.id) ?? [])
      .find(candidate => candidate.cursor === seed.cursor && candidate.receivedAt === seed.receivedAt);
    if (pinned === undefined) {
      return { ...seed, message: { status: 'not-found', id: seed.id } };
    }
    const body = pinned.envelope.body;
    const jobId = busBodyJobId(body);
    const jobIds = busBodyJobIds(body);
    const claimKeys = [...new Set(busBodyClaimKeys(body))].sort();
    const repoSlug = busBodyRepo(body);
    // The body's own `inReplyTo` citation, read verbatim like every other
    // bus read's `--in-reply-to` match — own property only, never the
    // `replyTo` alias — and the kind-scoped `busBodyThread`/`busBodyResultOutcome`
    // labels `--thread`/`--result` match: the same evidence `work mine`'s
    // claims section annotates, absent when the body carries none.
    const inReplyTo = busBodyInReplyTo(body);
    const thread = busBodyThread(body);
    const resultOutcome = busBodyResultOutcome(body);
    // The shared scan leaves the wire ttl unrewritten, so expiry is receipt
    // time plus the ttl the sender set — the same math `agents bus show`
    // reports for the same receipt.
    const ttl = pinned.originalEnvelope?.ttl ?? pinned.envelope.ttl;
    const message: ResolvedBusWorkClaimMessage = { status: 'resolved', id: seed.id, cursor: pinned.cursor,
      ts: new Date(pinned.receivedAt).toISOString(),
      expiresAt: new Date(pinned.receivedAt + ttl).toISOString(),
      priority: pinned.envelope.priority, to: pinned.envelope.to, from: pinned.envelope.from,
      fromAgent: registry === undefined ? null : resolveAgent(registry, pinned.envelope.from)?.handle ?? null,
      bodyKind: busBodyKind(body),
      ...(inReplyTo === undefined ? {} : { inReplyTo }),
      ...(thread === null ? {} : { thread }),
      ...(resultOutcome === null ? {} : { resultOutcome }),
      summary: claimRowField(busBodySummary(body) ?? busBodyFallbackSummary(body), WORK_CLAIMS_SUMMARY_MAX),
      ...(jobIds.length === 0 ? {} : { jobIds }),
      ...(claimKeys.length === 0 ? {} : { claimKeys }),
      ...(repoSlug === null ? {} : { repo: repoSlug }) };
    if (jobId !== undefined) jobCitations.push({ message, jobId });
    return { ...seed, message };
  });
  if (jobCitations.length > 0) {
    let feed: BusWorkFeedReadResult | undefined;
    try { feed = readBusWorkFeed({ root, now: () => now, claims: true }); }
    catch { feed = undefined; }
    for (const { message, jobId } of jobCitations) {
      message.job = feed === undefined ? { jobId, feed: 'unavailable' } : jobAnnotationFromFeed(feed, jobId);
    }
  }
  return { rows, skipped: scan.skipped };
}

/** The claim-row fields `contains` searches: the row's own rendered text plus the resolved summary, never a field the list hides. */
function busWorkClaimRowContains(row: BusWorkClaimRow, needle: string): boolean {
  return busReadContainsMatch(row.id, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.state, needle) ||
    (row.message.status === 'resolved' &&
      row.message.summary.toLowerCase().replace(/\s+/g, ' ').includes(needle));
}

/** The `--job` verdict: only a resolved message's cited set can prove the citation; unresolved rows never match. */
function busWorkClaimRowJob(row: BusWorkClaimRow, job: string): boolean {
  return row.message.status === 'resolved' && row.message.jobIds?.includes(job) === true;
}

/** The `--key` verdict: only a resolved message's declared claim-key set can prove the overlap; unresolved rows never match. */
function busWorkClaimRowKey(row: BusWorkClaimRow, key: string): boolean {
  return row.message.status === 'resolved' &&
    row.message.claimKeys?.some(declared => claimKeysOverlap(key, declared)) === true;
}

/** The `--body-kind` verdict: only a resolved message's own kind discriminator can prove the match; unresolved rows and kindless bodies never match. */
function busWorkClaimRowBodyKind(row: BusWorkClaimRow, bodyKind: string): boolean {
  return row.message.status === 'resolved' && row.message.bodyKind === bodyKind;
}

/**
 * The `--repo` verdict — the same `busBodyRepoMatch` rule decomposed over
 * the resolved message's own evidence: the `work.post` body's `repo` slug
 * equal case-insensitively (`busBodyRepo`'s own-slug leg), OR any declared
 * claim key repo-scoped to the normalized `owner/name` key
 * (`claimKeyRepoMatch`: `repo:`/`path:`/`pr:` keys name it, `queue:` keys
 * and unparseable values never do). Only a `resolved` message can prove a
 * repo scope: a `not-found` or `unavailable` annotation names no provable
 * body, so it never matches — the same "unknown stays out" rule `--job`'s
 * citation match keeps.
 */
function busWorkClaimRowRepo(row: BusWorkClaimRow, repo: string): boolean {
  const message = row.message;
  if (message.status !== 'resolved') return false;
  if (message.repo !== undefined && message.repo.toLowerCase() === repo) return true;
  return message.claimKeys?.some(declared => claimKeyRepoMatch(declared, repo)) === true;
}

/** The `--priority` verdict: only a resolved message's own band can prove the match; unresolved rows never match. */
function busWorkClaimRowPriority(row: BusWorkClaimRow, priority: BusPriority): boolean {
  return row.message.status === 'resolved' && row.message.priority === priority;
}

/** The `--thread` verdict: only a resolved message's own v2 thread label can prove the match; unresolved rows and threadless bodies never match. */
function busWorkClaimRowThread(row: BusWorkClaimRow, thread: string): boolean {
  return row.message.status === 'resolved' && row.message.thread === thread;
}

/** The `--in-reply-to` verdict: only a resolved message's own `inReplyTo` citation can prove the match; unresolved rows and uncited bodies never match. */
function busWorkClaimRowInReplyTo(row: BusWorkClaimRow, inReplyTo: string): boolean {
  return row.message.status === 'resolved' && row.message.inReplyTo === inReplyTo;
}

/** The `--result` verdict: only a resolved message's own work.result outcome can prove the match; unresolved rows and non-result bodies never match. */
function busWorkClaimRowResult(row: BusWorkClaimRow, result: WorkResultOutcome): boolean {
  return row.message.status === 'resolved' && row.message.resultOutcome === result;
}

/**
 * The `--diverged` verdict: only a resolved message's `job` feed
 * annotation can prove the reconciliation divergence — `feed:'ok'` with
 * a live feed job `busWorkJobDivergedResult` flags. An unresolved row,
 * a body naming no primary job citation (`job` absent), a feed that
 * projects no such job (`job:null`) and a refused/unavailable feed state
 * all name no provable divergence, so they never match — the same
 * "unknown stays out" rule `--job`'s citation match keeps.
 */
function busWorkClaimRowDiverged(row: BusWorkClaimRow): boolean {
  const job = row.message.status === 'resolved' ? row.message.job : undefined;
  return job !== undefined && job.feed === 'ok' && job.job !== null &&
    busWorkJobDivergedResult(job.job) !== undefined;
}

/**
 * The feed-job verdict the `--provider`/`--status`/`--tier` filters share:
 * only a resolved message's primary job citation projecting `feed:'ok'`
 * with a live job can prove the cited job's attribute — an unresolved
 * row, a body naming no primary job citation (`job` absent), a feed that
 * projects no such job (`job:null`) and a refused/unavailable feed state
 * all name no provable job, so they never match — the same "unknown
 * stays out" rule `--diverged` and `--job`'s citation match keep.
 */
function busWorkClaimRowFeedJob(row: BusWorkClaimRow): BusWorkFeedJob | undefined {
  const job = row.message.status === 'resolved' ? row.message.job : undefined;
  return job !== undefined && job.feed === 'ok' ? job.job ?? undefined : undefined;
}

/** The `--provider` verdict: only the resolved primary job citation's own provider can prove the match. */
function busWorkClaimRowProvider(row: BusWorkClaimRow, provider: Participant['provider']): boolean {
  return busWorkClaimRowFeedJob(row)?.provider === provider;
}

/** The `--status` verdict: only the resolved primary job citation's own feed status can prove the match. */
function busWorkClaimRowJobStatus(row: BusWorkClaimRow, status: WorkJob['status']): boolean {
  return busWorkClaimRowFeedJob(row)?.status === status;
}

/** The `--tier` verdict: only the resolved primary job citation's declared dispatch tier can prove the match — a job announcing no dispatch spec declares none and never matches, the same rule `work feed --tier` keeps. */
function busWorkClaimRowTier(row: BusWorkClaimRow, tier: WorkDispatch['tier']): boolean {
  return busWorkClaimRowFeedJob(row)?.dispatch?.tier === tier;
}

/**
 * The `--announcer` verdict: only the resolved primary job citation's own
 * `owner` — the `work.post` announcement's sender, the job's announcer —
 * can prove the match under the `busWorkFeedOwnerMatcher` identity-label
 * resolution `claim list --announcer` applies. A row naming no provable
 * job satisfies neither verdict.
 */
function busWorkClaimRowAnnouncer(row: BusWorkClaimRow, match: (owner: string) => boolean): boolean {
  const job = busWorkClaimRowFeedJob(row);
  return job !== undefined && match(job.owner);
}

/**
 * The `--exclude-announcer` verdict: the same resolved primary job
 * citation's `owner` announcer label under the matcher applied inverted —
 * a row naming no provable job cannot prove its announcer is anyone but
 * the excluded ref, so it satisfies neither verdict, the same "unknown
 * stays out" rule `--announcer` keeps.
 */
function busWorkClaimRowExcludeAnnouncer(row: BusWorkClaimRow, match: (owner: string) => boolean): boolean {
  const job = busWorkClaimRowFeedJob(row);
  return job !== undefined && !match(job.owner);
}

/** The matchers the leased-envelope routing filters share, built once per read. */
interface BusWorkClaimRouteMatch {
  from?: (value: string) => boolean;
  excludeFrom?: (value: string) => boolean;
  to?: (value: string) => boolean;
  /** The `to`↔peer pairwise exchange — replaces the `to` predicate when set, the same rule dead-letters applies. */
  exchange?: (to: string, from: string) => boolean;
  /** `group:<channel>:` prefix the recipient `to` must carry. */
  channelPrefix?: string;
  /** Exact `groupAddressTopicOf` topic the recipient `to` must carry. */
  topic?: string;
}

/**
 * The `--from`/`--exclude-from`/`--to`/`--with`/`--channel`/`--topic`
 * verdict, decided on the resolved message's own `from`/`to` routing
 * labels — the same evidence `agents bus dead-letters` reads off a
 * report's ORIGINAL endpoints. Only a `resolved` message can prove an
 * endpoint: a `not-found` or `unavailable` annotation names no provable
 * sender or recipient, so it satisfies no routing filter — including
 * `excludeFrom`, which cannot prove the unknown sender is NOT the
 * excluded ref — the same "unknown stays out" rule `--job`'s citation
 * match keeps. `exchange` replaces the `to` predicate the way the
 * dead-letter read swaps its recipient rule: both legs of the
 * agent↔peer exchange list under one verdict.
 */
function busWorkClaimRowRoute(row: BusWorkClaimRow, route: BusWorkClaimRouteMatch): boolean {
  const message = row.message;
  if (message.status !== 'resolved') {
    return route.from === undefined && route.excludeFrom === undefined && route.to === undefined &&
      route.exchange === undefined && route.channelPrefix === undefined && route.topic === undefined;
  }
  if (route.channelPrefix !== undefined && !message.to.startsWith(route.channelPrefix)) return false;
  if (route.topic !== undefined && groupAddressTopicOf(message.to) !== route.topic) return false;
  if (route.from !== undefined && !route.from(message.from)) return false;
  if (route.excludeFrom !== undefined && route.excludeFrom(message.from)) return false;
  if (route.exchange !== undefined) return route.exchange(message.to, message.from);
  if (route.to !== undefined && !route.to(message.to)) return false;
  return true;
}

export function listBusWorkClaims(options: BusWorkClaimsListOptions = {}): BusWorkClaimsListResult {
  const now = options.now ?? Date.now();
  const asOf = new Date(now).toISOString();
  const id = options.id;
  if (id !== undefined && !ID_LABEL.test(id)) return { status: 'invalid', asOf };
  const owner = options.owner;
  if (owner !== undefined && !OWNER_LABEL.test(owner)) return { status: 'invalid', asOf };
  const excludeOwner = options.excludeOwner;
  if (excludeOwner !== undefined && !OWNER_LABEL.test(excludeOwner)) return { status: 'invalid', asOf };
  const job = options.job;
  if (job !== undefined && !ID_LABEL.test(job)) return { status: 'invalid', asOf };
  // `key` takes the wider v2 claim-key grammar `parseClaimKey` owns — the
  // same validation `claim list --key` and `work statuses --key` apply —
  // not the printable routing-label bound `id`/`job` validate under.
  const key = options.key;
  if (key !== undefined && parseClaimKey(key) === undefined) return { status: 'invalid', asOf };
  // `bodyKind` takes the same printable routing-label bound `id`/`job`
  // validate under — the kind discriminator is matched verbatim, never
  // parsed into a closed enum, so any printable value is a legal needle.
  const bodyKind = options.bodyKind;
  if (bodyKind !== undefined && !ID_LABEL.test(bodyKind)) return { status: 'invalid', asOf };
  // `repo` takes the same owner/name slug grammar every bus read's `--repo`
  // validates through `busWorkFeedRepoKey`, normalized to the lowercase key
  // the match compares — a bad slug is invalid before any store read.
  const repo = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repo === undefined) return { status: 'invalid', asOf };
  // `priority` takes the closed P0..P3 band enum every bus read's
  // `--priority` validates; `thread`/`inReplyTo` the same printable
  // routing-label bound `id`/`job` validate under; `result` the
  // WORK_RESULT_OUTCOMES vocabulary the work feed's `--result` filter
  // validates — a bad value is invalid before any store read.
  const priority = options.priority;
  if (priority !== undefined && !(BUS_PRIORITIES as readonly string[]).includes(priority)) {
    return { status: 'invalid', asOf };
  }
  const thread = options.thread;
  if (thread !== undefined && !ID_LABEL.test(thread)) return { status: 'invalid', asOf };
  const inReplyTo = options.inReplyTo;
  if (inReplyTo !== undefined && !ID_LABEL.test(inReplyTo)) return { status: 'invalid', asOf };
  const result = options.result;
  if (result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(result)) {
    return { status: 'invalid', asOf };
  }
  // `provider`/`status`/`tier` take the closed enums every sibling work
  // read's feed-job filters validate — PROVIDERS, WORK_STATUSES and
  // WORK_TIERS — a bad value is invalid before any store read.
  const provider = options.provider;
  if (provider !== undefined && !providerSchema.safeParse(provider).success) {
    return { status: 'invalid', asOf };
  }
  const jobStatus = options.status;
  if (jobStatus !== undefined && !(WORK_STATUSES as readonly string[]).includes(jobStatus)) {
    return { status: 'invalid', asOf };
  }
  const tier = options.tier;
  if (tier !== undefined && !(WORK_TIERS as readonly string[]).includes(tier)) {
    return { status: 'invalid', asOf };
  }
  // `announcer`/`excludeAnnouncer` take the same printable routing-label
  // bound `id`/`job` validate under — the feed-job announcer refs resolve
  // through `busWorkFeedOwnerMatcher`, never a closed enum.
  const announcer = options.announcer;
  if (announcer !== undefined && !ID_LABEL.test(announcer)) return { status: 'invalid', asOf };
  const excludeAnnouncer = options.excludeAnnouncer;
  if (excludeAnnouncer !== undefined && !ID_LABEL.test(excludeAnnouncer)) return { status: 'invalid', asOf };
  // The leased-envelope routing refs take the same printable routing-label
  // bound `id`/`job` validate under; `channel`/`topic` the strict
  // channel-name grammar every bus read's room filters share, and `with`
  // binds the `to` ref into the pairwise exchange — with no addressed
  // agent there is no exchange for the peer to pair with, the same
  // refusal every sibling `--with` surface applies.
  for (const ref of [options.from, options.excludeFrom, options.to, options.with]) {
    if (ref !== undefined && !ID_LABEL.test(ref)) return { status: 'invalid', asOf };
  }
  if ((options.channel !== undefined && !agentChannelNameSchema.safeParse(options.channel).success) ||
      (options.topic !== undefined && !agentChannelNameSchema.safeParse(options.topic).success) ||
      (options.with !== undefined && options.to === undefined)) {
    return { status: 'invalid', asOf };
  }
  const state = options.state;
  if (state !== undefined && !(BUS_WORK_CLAIM_STATES as readonly string[]).includes(state)) {
    return { status: 'invalid', asOf };
  }
  const containsNeedle = busReadContains(options.contains);
  if (containsNeedle === null) return { status: 'invalid', asOf };
  const since = options.since;
  if (since !== undefined && (!Number.isSafeInteger(since) || since < 0)) return { status: 'invalid', asOf };
  const before = options.before;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) return { status: 'invalid', asOf };
  const limit = options.limit;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > BUS_WORK_CLAIMS_LIMIT_MAX)) {
    return { status: 'invalid', asOf };
  }
  const inspected = inspectBusWorkClaims(options.root);
  if (inspected.source === 'unavailable') return { status: 'unavailable', asOf };
  const seeds: BusWorkClaimSeed[] = inspected.claims.map(claim => ({ ...claim, state: busWorkClaimState(claim, now) }));
  // One registry read serves the owner filters' identity-label resolution
  // and the resolved message's `fromAgent` decoration; each owner filter
  // reports how its ref resolved.
  const registryRead = readAgentRegistry({ root: options.root });
  const registry: AgentRegistry | undefined = registryRead.status === 'ok' ? registryRead.registry : undefined;
  const registryState = registryRead.status === 'ok' ? registryRead.source : 'unavailable';
  // Resolve each row's leased envelope before filtering so `--contains`,
  // `--job` and `--key` can match the resolved summary, job citations and
  // declared claim keys — the same evidence `agents bus show` reports per
  // id, paid once per read.
  const annotated = annotateClaimMessages(seeds, options.root, now, registry);
  let rows = annotated.rows;
  const messageSkipped = annotated.skipped;
  let ownerMatch: BusWorkClaimsOwnerMatch | undefined;
  let excludeOwnerMatch: BusWorkClaimsOwnerMatch | undefined;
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
  // The leased envelope's routing labels feed the same sender, recipient,
  // channel/topic and exchange dims every sibling bus read applies — each
  // ref resolves through the one registry read above under
  // `agentRefAddressMatcher`'s identity-label rule, an unreadable registry
  // keeping exact-label matching, and a `group:` room address resolves to
  // no identity so room-addressed mail never satisfies `--to`/`--with` —
  // `--channel`/`--topic` are its filters, the same split the
  // dead-letter read keeps.
  const route: BusWorkClaimRouteMatch = {
    ...(options.from === undefined ? {} : { from: agentRefAddressMatcher(options.from, registry) }),
    ...(options.excludeFrom === undefined ? {} : { excludeFrom: agentRefAddressMatcher(options.excludeFrom, registry) }),
    ...(options.to === undefined ? {} : { to: agentRefAddressMatcher(options.to, registry) }),
    ...(options.channel === undefined ? {} : { channelPrefix: `group:${options.channel}:` }),
    ...(options.topic === undefined ? {} : { topic: options.topic }),
  };
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const toMatch = route.to;
  if (withPeer !== undefined && toMatch !== undefined) {
    const agentAddress: (value: string) => boolean = toMatch;
    const peerMatch: (value: string) => boolean = withPeer;
    route.exchange = (to, from) =>
      (agentAddress(to) && peerMatch(from)) || (peerMatch(to) && agentAddress(from));
  }
  const routeFiltered = route.from !== undefined || route.excludeFrom !== undefined || route.to !== undefined ||
    route.exchange !== undefined || route.channelPrefix !== undefined || route.topic !== undefined;
  // The announcer filters decide on each cited feed job's `owner` label
  // through the same `busWorkFeedOwnerMatcher` identity-label resolution
  // `claim list --announcer`/`--exclude-announcer`, `work claim-next
  // --announcer`/`--exclude-announcer` and the feed `--owner`/
  // `--exclude-owner` apply — a ref resolving through the registry
  // matches every label of that identity and an unresolvable ref or
  // unreadable registry keeps exact-label matching, so unknown identity
  // state never widens the filter.
  const announcerMatch = announcer === undefined ? undefined : busWorkFeedOwnerMatcher(announcer, { root: options.root });
  const excludeAnnouncerMatch = excludeAnnouncer === undefined ? undefined : busWorkFeedOwnerMatcher(excludeAnnouncer, { root: options.root });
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
  if (id !== undefined) rows = rows.filter(row => row.id === id);
  if (state !== undefined) rows = rows.filter(row => row.state === state);
  if (job !== undefined) rows = rows.filter(row => busWorkClaimRowJob(row, job));
  if (key !== undefined) rows = rows.filter(row => busWorkClaimRowKey(row, key));
  if (bodyKind !== undefined) rows = rows.filter(row => busWorkClaimRowBodyKind(row, bodyKind));
  if (repo !== undefined) rows = rows.filter(row => busWorkClaimRowRepo(row, repo));
  if (priority !== undefined) rows = rows.filter(row => busWorkClaimRowPriority(row, priority));
  if (thread !== undefined) rows = rows.filter(row => busWorkClaimRowThread(row, thread));
  if (inReplyTo !== undefined) rows = rows.filter(row => busWorkClaimRowInReplyTo(row, inReplyTo));
  if (result !== undefined) rows = rows.filter(row => busWorkClaimRowResult(row, result));
  if (options.diverged === true) rows = rows.filter(busWorkClaimRowDiverged);
  if (provider !== undefined) rows = rows.filter(row => busWorkClaimRowProvider(row, provider));
  if (jobStatus !== undefined) rows = rows.filter(row => busWorkClaimRowJobStatus(row, jobStatus));
  if (tier !== undefined) rows = rows.filter(row => busWorkClaimRowTier(row, tier));
  if (announcerMatch !== undefined) rows = rows.filter(row => busWorkClaimRowAnnouncer(row, announcerMatch));
  if (excludeAnnouncerMatch !== undefined) rows = rows.filter(row => busWorkClaimRowExcludeAnnouncer(row, excludeAnnouncerMatch));
  if (routeFiltered) rows = rows.filter(row => busWorkClaimRowRoute(row, route));
  if (containsNeedle !== undefined) rows = rows.filter(row => busWorkClaimRowContains(row, containsNeedle));
  if (since !== undefined || before !== undefined) {
    rows = rows.filter(row =>
      (since === undefined || row.receivedAt >= since) && (before === undefined || row.receivedAt < before));
  }
  // Newest claimed envelope first — the recency order a claim-journal read
  // wants — with id then cursor breaking ties so the order is deterministic.
  rows.sort((a, b) => (b.receivedAt > a.receivedAt ? 1 : b.receivedAt < a.receivedAt ? -1 :
    a.id < b.id ? -1 : a.id > b.id ? 1 : a.cursor - b.cursor));
  // The page bound applies last, over the fully filtered list, so `matched`/
  // `omitted` count exactly what the other filters kept — the same
  // honest-truncation pair `claim list --limit` reports.
  const page = limit === undefined ? { claims: rows } :
    { claims: rows.slice(0, limit), matched: rows.length, omitted: rows.length - Math.min(limit, rows.length) };
  return { status: 'ok', source: inspected.source, claims: page.claims, asOf,
    ...(messageSkipped === undefined ? {} : { messageSkipped }),
    ...(page.matched === undefined ? {} : { matched: page.matched, omitted: page.omitted }),
    ...(ownerMatch === undefined ? {} : { owner: ownerMatch }),
    ...(excludeOwnerMatch === undefined ? {} : { excludeOwner: excludeOwnerMatch }) };
}

/** Human-readable work-claim journal lines shared by `phm agents bus work claims` and `ashlr fleet work-claims`: one line per row — envelope id, claim owner, computed lifecycle state, journal cursor, the claimed envelope's received/lease-until stamps and the completed stamp when a `completedAt` tombstone settles it — then the `claims=… source=…` summary carrying the owner/excludeOwner resolution reports, the matched/omitted page counts and the as-of stamp, so every surface renders the same journal identically. A non-ok result prints its own state line — `invalid` callers print their flag-specific usage message instead, the same split the agents bus dispatcher keeps. */
export function formatBusWorkClaims(result: BusWorkClaimsListResult): string[] {
  if (result.status !== 'ok') {
    return [`${result.status} claims=unknown as-of=${result.asOf}`];
  }
  const lines = result.claims.map(row =>
    `${row.id} owner=${row.owner} state=${row.state} cursor=${row.cursor}` +
    ` received=${new Date(row.receivedAt).toISOString()} leaseUntil=${new Date(row.leaseUntil).toISOString()}` +
    `${row.completedAt === null ? '' : ` completed=${new Date(row.completedAt).toISOString()}`}`);
  const ownerNote = result.owner === undefined ? '' :
    ` owner=${result.owner.ref} identity=${result.owner.identity ?? 'label'} registry=${result.owner.registry}`;
  const excludeNote = result.excludeOwner === undefined ? '' :
    ` excludeOwner=${result.excludeOwner.ref} identity=${result.excludeOwner.identity ?? 'label'} registry=${result.excludeOwner.registry}`;
  const pageNote = result.matched === undefined ? '' : ` matched=${result.matched} omitted=${result.omitted ?? 0}`;
  lines.push(`claims=${result.claims.length} source=${result.source}${ownerNote}${excludeNote}${pageNote} as-of=${result.asOf}`);
  return lines;
}
