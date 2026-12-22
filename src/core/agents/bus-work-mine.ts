/**
 * `agents bus work mine`: one read answering "what is pending for this agent" —
 * the live claims it holds under any of its labels — message-id leases
 * resolved to the live envelope they cover — the agent's slice of the
 * claim-store drift verdict, where the bus claims journal and the
 * coordination table disagree about a lease it holds — the open work-feed
 * jobs it
 * could still claim, the work-feed jobs it announced that have not finished —
 * each with the live claim coverage of its declared keys and the shown hold
 * rows naming who holds each blocked key and until when — plus the durable
 * work-status registry rows those announcements left behind once their
 * retained receipts rolled off —
 * the claimable work envelopes and worker-handoff
 * assignments addressed to it — under any of its labels or to a channel it
 * belongs to — in `bus next` order, the transport dead-letter reports whose
 * original mail was addressed to it the same way (delivery failures the
 * agent must see even though the conversations, messages and inbox
 * projections exclude the letter as not agent mail), the pending
 * context-reply spool records whose reply is addressed to it the same way
 * (replies whose bus publication failed and which `context-drain`/
 * `context-deliver --retry` has not yet republished — a separate private
 * store the retained-scan sections never cover), the conversation
 * original mail was addressed to it the same way — plus the reports whose
 * ORIGINAL sender is one of its labels, the agent's own sends the router
 * proved undeliverable (delivery failures the agent must see even though
 * the conversations, messages and inbox projections exclude the letter as
 * not agent mail) — the conversation
 * threads waiting on its
 * answer, the conversation threads it is waiting on, the blocked conversation
 * threads it is a party to, the wake hints addressed to
 * it, the next page of mail in its inbox, the pending mail the legacy
 * `phm bus` mailbox still holds for any of its labels, the shared task
 * board's pending digest (`phm bus board pending`) under the same labels,
 * the coordination work board's (`phm fleet work-board`, the
 * `listWorkBoard`/`classifyWorkItem` projection the unified inbox's
 * work-board source and `fleet_work_board` serve) requests still needing
 * a decision that involve the agent — addressed to it, sent by it or
 * naming it claim owner — the fleet's open session-handoff checkpoints
 * (`listSessionHandoffs`, the read `phm checkpoint handoff list`,
 * `fleet_session_handoffs` and the bus status probe serve), the advisory
 * fleet coordination ledger's (`fleet.coordination.v1`) pending surface
 * addressed to or owed by the agent (`readFleetCoordinationPending`, the
 * read `phm fleet coordination inbox` and the unified inbox's
 * coordination source serve), the outbound send-gate verdict every bus
 * write verb passes through (`probeLocalWriteGate` — the same read
 * `agents bus status`'s `sendGate` section serves, so the digest and the
 * health probe never disagree on whether writes are being refused), the
 * dispatch→bus mirror's lag verdict (`probeBusMirrorLagSync` — the same
 * `BusMirrorLagProbe` `agents bus status`'s `busMirror` section serves,
 * so the digest, the health probe and the unified inbox's `bus-mirror`
 * source never disagree on whether launches, publishes, lane holds,
 * incidents and inbox arrivals are reaching the bus) and —
 * on the
 * async `readBusWorkMineWithSeats` read — the bot-seat handoff work
 * (`planSeatHandoffs`, the read `phm bots handoffs` and the unified inbox's
 * seats source serve) the agent's seats still hold, the agent's pending
 * fleet-forum posts, its admitted peer mail and unpublished peer work
 * results, and the expired stigmergy trail markers (`readTrailClaims`,
 * the read `phm trail list` and the unified inbox's trail source serve)
 * any agent may claim or resume.
 * Each section reads the same
 * projection the dedicated verb
 * serves and keeps its honesty rules: an unreadable store, coordination table,
 * registry or wake queue narrows the match or reports unknown, never an empty
 * list passed off as fact. Routing labels are not authentication; claims
 * coordinate scope and grant no execution authority. Read-only: no writes, no
 * claims, no dispatch — the board section reads an existing board only and
 * never creates its state directory or lock file.
 */
import { coordinationRowBlocks, listCoordination, type WorkStatusView } from './claim-store.js';
import { existsSync, lstatSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { busClaimJobRef, busClaimRepoMatch, listBusClaims, type BusClaimsListClaim, type BusClaimsOwnerMatch } from './bus-claims.js';
import { agentChannelNameSchema, agentLabels, agentPendingAddressMatcher, agentRefAddressMatcher, readAgentRegistry, resolveAgent, type AgentIdentity, type AgentRegistry } from './bus-identity.js';
import { busBodyClaimKeyMatch, busBodyClaimKeys, busBodyKind, busBodyRepo, busBodyRepoMatch, busBodyResultOutcome, busBodyThread,
  claimKeyRepoMatch, claimKeysOverlap, parseClaimKey, providerSchema, WORK_RESULT_OUTCOMES, WORK_STATUSES, WORK_TIERS,
  type WorkDispatch, type WorkJob, type WorkResultOutcome } from './bus-v2-schema.js';
import type { AgentMessageKind } from '../fleet/agent-messages.js';
import { conversationScope, readAgentConversations, waitingRequest, type AgentConversations, type Conversation, type ConversationScope } from '../fleet/agent-conversations.js';
import { plainAge } from '../fleet/agent-conversation-model.js';
import { BUS_FEED_OPEN_STATUSES, busWorkDivergedResult, busWorkFeedClaimOverlapIndex, busWorkFeedHoldIndex, busWorkFeedJobCitesEnvelope, busWorkFeedJobHold, busWorkFeedJobSearchText, busWorkFeedOwnerMatcher, busWorkFeedPendingToMatcher, busWorkFeedRepoKey,
  busWorkJobDivergedResult, busWorkJobDispatch, busWorkJobResultSuffix, busWorkResultCitationIndex, readBusWorkFeed, type BusWorkFeedHold, type BusWorkFeedHoldCoverage, type BusWorkFeedJob,
  type BusWorkFeedReadResult } from './bus-work-feed-read.js';
import type { WorkFeedResultCitation } from './bus-work-feed.js';
import { agentWakeClaimHolderSuffix, agentWakeMessageSuffix, busBodyFallbackSummary, busBodyInReplyToMatch, busBodyJobIds, busBodyJobId, busBodyJobMatch,
  busBodySummary, busInboxJobMarker, busReadContains, busReadContainsMatch, jobAnnotationFromFeed, readAgentInbox, readAgentWakes,
  type AgentWakeRow, type BusEnvelopeLookupJob, type InboxKind, type InboxMessage } from './bus-unified.js';
import { groupAddressTopicOf } from '../fleet/bus-group.js';
import { scanBusInbox, type BusInboxReceipt, type BusInboxScan } from '../fleet/bus-inbox.js';
import { BUS_DEAD_LETTER_ADDRESS, busDeadLetterContainsText, busDeadLetterReport, busDeadLetterRetainedBody,
  busDeadLetterSummary, type BusDeadLetterReport } from './bus-dead-letter.js';
import { BUS_PROTOCOL_KEY, BUS_PRIORITIES, isClaimableWork,
  type BusPriority } from '../fleet/bus-envelope.js';
import { inspectBusWorkClaims, type BusWorkClaimView } from '../fleet/bus-work-claims.js';
import { listBusWorkClaims, type BusWorkClaimRow, type BusWorkClaimsOwnerMatch } from './bus-work-claims-list.js';
import { probeBusMirrorLagSync, type BusMirrorLagProbe } from '../fleet/bus-mirror-dispatch.js';
import { readClaimStoreDrift, type ClaimDriftRow, type ClaimDriftSource, type ClaimDriftState,
  type ClaimStoreDrift } from '../fleet/claim-store-drift.js';
import { busReplyCitations, handoffAnswerScope, isWorkerHandoffBody, workerHandoffAnswered, type BusReplyCitation } from '../fleet/handoff-body.js';
import { defaultContextReplySpoolDir, listContextReplySpool, type PendingContextReply } from '../fleet/context-reply-spool-read.js';
import { createBusMailbox, type BusMailboxPendingMessage } from '../fleet/bus-mailbox.js';
import { ashlrHome } from '../cloud/store.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import { BusBoard, busBoardStoragePaths, type BusBoardPendingThread, type BusBoardTaskHold } from '../fleet/bus-board.js';
import { busBoardDeliveryText } from '../fleet/bus-delivery.js';
import { SharedStore } from '../fleet/shared-store.js';
import { neutralisePageText } from '../verse/browser-act-policy.js';
import type { AshlrConfig } from '../types.js';
import { scrubSecrets } from '../util/scrub.js';
import { listSessionHandoffs, type SessionHandoffList, type SessionHandoffListEntry } from './session-handoff.js';
import { handoffPressure } from './session-handoff-schema.js';
import { readFleetCoordinationPending, type FleetAssignment, type FleetCoordinationPending, type FleetMessage, type FleetPendingReturn } from '../fleet/coordination.js';
import { listWorkBoard, WORK_BOARD_MAX_LIMIT, type WorkBoardItem, type WorkBoardResult } from '../comms/work-board.js';
import type { WorkItemState } from '../comms/work-item-state.js';
import { readSubagentStoreSource, SUBAGENT_UNSETTLED_STATES, type SubagentStoreRecord } from '../comms/unified-inbox.js';
import type { SeatOptions, SeatState } from '../bots/seats.js';
import { probeLocalWriteGate, type LocalWriteGateProbe } from './send-gate.js';
import { orgPlanePaths, readAgentPlane, undeliveredLedgerEntries } from '../org/agent-plane-reader.js';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import type { OrgPlane } from '../org/agent-plane-schema.js';
import { envRunsDir } from '../fleet/dispatch-events-path.js';

/** Overrides for the shared task board (`phm bus board pending`) the board
 * section reads; production derives the same paths the board CLI uses. */
export interface BusWorkMineBoardOptions {
  /** Board state dir; default `<dirname(root)>/bus` (`<ashlrHome>/bus` when `root` is unset). Must be absolute. */
  root?: string;
  /** Shared queue dir behind board task claims; default `<root>/bus-queue` (`<ashlrHome>/fleet/bus-queue` when `root` is unset). Must be absolute. */
  queueRoot?: string;
  /** Queue lease override; default the shared-queue config's `leaseMs`. */
  leaseMs?: number;
  /** Config the board's event-bus kill switch and shared-queue derivation read; default `loadConfigReadOnlyStrict()`. */
  config?: AshlrConfig;
}

export interface BusWorkMineOptions {
  /** Fleet root shared by the bus store, identity registry and coordination table. */
  root?: string;
  /** Parent of `bus/wake-queue.jsonl`; default ASHLR_RUNS_DIR or ~/.ashlr-runs. */
  runsRoot?: string;
  /** ASHLR home owning the legacy `bus-mailbox` store (`$ASHLR_HOME/bus-mailbox`);
   * default `dirname(root)` when `root` is set — the fleet root's parent — else `ashlrHome()`. */
  mailboxHome?: string;
  /** Shared task board digest overrides; production derives the board CLI's paths. */
  board?: BusWorkMineBoardOptions;
  /** Seat-handoff plan read overrides for the `seats` section — consumed by
   * `readBusWorkMineSeats`/`readBusWorkMineWithSeats`, ignored by the
   * synchronous section reads. `fleetRoot`, `runs` and `now` default to this
   * digest's `root`, `runsRoot` and frozen clock so seat work joins the same
   * coordination table, identity registry and quota evidence the rest of the
   * digest reads. */
  seats?: SeatOptions;
  /** When false, `readBusWorkMineWithSeats` leaves `seats` absent — the same
   * shape the synchronous `readBusWorkMine` returns — and skips the seat
   * plan and notice-debt reads entirely: no roster scan, no coordination
   * join, no quota evidence and no handoff-ledger scan, so a caller that
   * does not need seat-handoff work avoids the plan's custody-subprocess
   * quota reads on every digest. Absent or true keeps the full digest.
   * Consumed only by the async seats read like `seats`; the synchronous
   * read never reads seats regardless, so the flag is a no-op there.
   * Seat handoffs and their notice debt stay reachable through `phm bots
   * handoffs`, `phm comms inbox --source seats` and an unflagged
   * `work mine`. */
  includeSeats?: boolean;
  /** Advisory fleet coordination ledger (`fleet.coordination.v1`) overrides
   * for the `coordination` section. `path` defaults to the ledger's own
   * locator — `PHANTOM_FLEET_LEDGER_PATH`, else `$ASHLR_HOME/fleet/
   * coordination.jsonl` — so the section reads the same store
   * `phm fleet coordination inbox|board` and the unified inbox's
   * coordination source serve; the digest's frozen `now` is the read's
   * clock. */
  coordination?: { path?: string };
  /** Fleet forum store overrides for the `forum` section. `root` defaults
   * to the forum service's own locator — `ASHLR_FORUM_ROOT` (absolute
   * only), else `<ASHLR_HOME>/forum` — so the section reads the same
   * `forum.json` `phm forum` and the forum MCP tools serve; the digest's
   * frozen `now` is the read's clock. Consumed only by the async forum
   * read like `seats`; the synchronous read never reads forum regardless,
   * so the option is a no-op there. */
  forum?: { root?: string };
  /** Stigmergy trail store overrides for the `trail` section. `dir` defaults
   * to the trail store's own locator — `<ASHLR_HOME>/stigmergy` — so the
   * section reads the same marker files `phm trail list` and the unified
   * inbox's trail source serve; the digest's frozen `now` is the read's
   * clock. The trail store is host-enrolled like the peer plane and is
   * never relocated by the digest's `root` override — `dir` is the
   * scratch-root seam tests and callers use. Consumed only by the async
   * trail read like `forum`; the synchronous read never reads trail
   * regardless, so the option is a no-op there. */
  trail?: { dir?: string };
  /** Subagent record store overrides for the `subagents` section. `dir`
   * defaults to the store's own locator — `<home>/.ashlr/subagents` under
   * `homedir()`, the path `phm subagent` and `fleet live-sessions` resolve —
   * so the section reads the same `subagent.v1` records those surfaces and
   * the unified inbox's subagents source serve; the digest's frozen `now`
   * is not the records' clock (`created_at` stamps plan time). The store is
   * host-enrolled like the peer plane and is never relocated by the
   * digest's `root` override — `dir` is the scratch-root seam tests and
   * callers use, the same resolution `agents bus status`'s `subagents`
   * probe applies. */
  subagents?: { dir?: string };
  /** Agent-session store overrides for the `agentSessions` section. `dir`
   * defaults to the session store's own locator —
   * `<ASHLR_HOME>/agent-sessions` via `sessionsDir()` — so the section
   * reads the same `agent-session.v1` directories `phm sessions`,
   * `agents bus status`'s `agentSessions` probe and the unified inbox's
   * `agent-sessions` source serve; the digest's frozen `now` is not the
   * records' clock (`updatedAt` stamps the last observed turn). The
   * store is host-enrolled like the peer plane and is never relocated by
   * the digest's `root` override — `dir` is the scratch-root seam tests
   * and callers use, the same resolution the unified inbox's
   * `agent-sessions` source applies. Consumed only by the async
   * agent-sessions read like `forum`; the synchronous read never reads
   * agent sessions regardless, so the option is a no-op there. */
  agentSessions?: { dir?: string };
  /** Keep only work that names this job id — the same citation rule
   * `agents bus inbox --job` applies (`busBodyJobMatch`: feed `jobId`
   * bodies, worker-handoff `taskId`s, `job:<id>` thread buckets) joined
   * with the feed-id and board `itemId` identity citations each section
   * already makes. Claimable work receipts name no job citation, so `next`
   * comes back empty under a job filter; `deadLetters` keeps reports
   * whose ORIGINAL retained body names the job under the same
   * `busBodyJobMatch` join `dead-letters --job` applies — the v2 bus
   * body the sink kept, which can carry a `work.post`/`status`/`result`
   * or wake `jobId`, a `worker-handoff` `taskId` or a `job:<id>` thread
   * label, a dropped payload or a body naming no job never matching;
   * `sessions`
   * keeps only the open
   * checkpoint whose journal job id equals it; `coordination` ledger
   * records carry no job citation the digest could prove, so the section
   * comes back honestly empty the same way; `workBoard` request
   * envelopes keep no job citation the board projection exposes, so the
   * section comes back honestly empty under it the same way; `forum`
   * keeps only pending posts whose commitment payload `jobId` or
   * `reassignedJobId` citation equals it — proposals and review-requests
   * carry no job citation and never match; `peers` keeps admitted
   * envelopes whose body the `busBodyJobMatch` rule accepts;
   * `peerDispatch` keeps journal receipts whose `jobId` equals it;
   * `trail` keeps expired markers whose agent-supplied `jobId` citation
   * equals it — a marker naming none never matches;
   * `agentSessions` keeps rescheduling sessions whose last recorded turn
   * names that queue `jobId` — a session with no recorded turn cites no
   * job and never matches, the same rule the unified inbox's
   * `agent-sessions` items follow; `channels`, `sendGate` and `busMirror`
   * carry no job citation the digest could prove and stay whole like
   * they do under every filter; every
   * section's count stays
   * the filtered total, never the unfiltered one. */
  job?: string;
  /** Keep only pending items whose displayed descriptive text carries this
   * search string — the same case-insensitive substring rule every other
   * bus read's `--contains` applies, matched over each section's scrubbed
   * one-line display text (feed job title/detail/dispatch/result-reason,
   * body and thread
   * summaries, board post text and titles, claim-blocked job titles and
   * leased-message summaries, seat handoff work refs, session
   * checkpoint lane/model/repo/signal/tier/needs, forum post summary,
   * proposal title, review-request subject, mention body excerpt and
   * commitment deadline text
   * and work-board
   * request
   * state/channel/missing-evidence/dependency facts, dead-letter
   * report
   * facts, peer-mail summaries, peer-dispatch receipt id fields,
   * trail marker note/worktree text and agent-session agent/environment
   * labels, last-turn job id and queue status) and
   * never over ids,
   * claim keys as keys, statuses or routing labels, which keep their own
   * filters. `channels` is registry context, `sendGate` the outbound
   * gate verdict and `busMirror` the dispatch→bus mirror-lag verdict —
   * none is pending work — and all stay unfiltered like `channels` does
   * under `job`. `coordination` matches the
   * ledger's scrubbed message bodies, proposal repo+task text and return
   * receipt bodies — never record ids or agent labels, which keep their
   * own fields. Every section's count stays the
   * filtered total, never the unfiltered one. */
  contains?: string;
  /** Keep only pending items whose recorded appearance or last-activity
   * time reaches this epoch-ms cutoff — the same `--since` grammar and
   * inclusive `>=` match every bus read applies (the wakes read keeps its
   * own strictly-after boundary, which the section inherits), so "what is
   * new for me since my last check" is one filtered digest instead of a
   * full re-read. Each section
   * keys on the timestamp its own store keeps: claims on the lease's
   * `started`, feed jobs on `updatedAt`, pending work and mail on the
   * envelope receipt, mailbox rows on acceptance, conversation threads on
   * the latest message, wake hints on their queue time, board deliveries on
   * `createdAt`, dead-letter reports on the letter receipt, work-board
   * requests on the envelope's recorded `receivedAt`, session
   * checkpoints on the journal's latest revision
   * `at`, coordination ledger records on their own `at` stamp, forum
   * posts on their `createdAt` and expired trail markers on their
   * `leaseUntil` — the instant the claim stopped being held, the same
   * pending-since the unified inbox reports — and rescheduling agent
   * sessions on their `updatedAt`, the last observed turn stamp. An item
   * whose store keeps no timestamp — a claim with `started:null`, a board
   * task — never matches, the same "unknown stays out" rule the unified
   * inbox's `--since` applies; `channels` is registry context, `sendGate`
   * the outbound gate verdict and `busMirror` the dispatch→bus
   * mirror-lag verdict — all stay unfiltered like
   * `channels` does under `job`/`contains` — `seats` stays
   * unfiltered because a pending handoff record's `createdAt` stamps the
   * plan read instant, not the held work's age, and `peerDispatch`
   * receipts stay unfiltered for the same reason — a receipt's `at`
   * stamps when dispatch journaled the work, not the outcome's
   * unjournaled last move, so no boundable pending timestamp exists —
   * no per-record recency
   * exists to filter on. Every section's count
   * stays the filtered total, never the unfiltered one. */
  since?: number;
  /** Keep only pending items whose recorded appearance or last-activity
   * time is strictly before this epoch-ms cutoff — the exclusive upper
   * bound every bus read's `--before` applies, composing with `since`
   * into one `[since, before)` window — the wakes section's inherited
   * `since` keeps its strictly-after boundary, so its own window is
   * `(since, before)` — so "what was pending before time T" is one
   * filtered digest instead of a full re-read paged down to T. Each
   * section keys on the same timestamp its `since` rule uses: claims on
   * the lease's `started`, feed jobs on `updatedAt`, pending work and
   * mail on the envelope receipt, mailbox rows on acceptance, the three
   * thread sections on the shared conversations read's `lastAt` bound,
   * board deliveries on `createdAt`, dead-letter reports on the letter
   * receipt, work-board requests on the envelope's recorded `receivedAt`,
   * session checkpoints on the journal's
   * latest revision `at`, coordination ledger records on their own
   * `at` stamp, forum posts on their `createdAt`, expired trail
   * markers on their `leaseUntil` and rescheduling agent sessions on
   * their `updatedAt`. An item stamped exactly at the
   * cutoff never matches — the bound is exclusive — and an item whose
   * store keeps no timestamp never matches, the same "unknown stays out"
   * rule `since` applies. `inbox` and `wakes` delegate both bounds to their
   * shared reads — `readAgentInbox`'s `before` on `receivedAt` and
   * `readAgentWakes`' `filter.before` on the hint's queue time, each the
   * same exclusive `receivedAt < before`/`at < before` match every other
   * bus read's `--before` applies — so the cutoff reaches them like every
   * other section; `channels`, `sendGate`, `busMirror`, `seats` and
   * `peerDispatch` stay unfiltered
   * like they do
   * under `since`, `coordination` bounds each ledger record's `at` stamp
   * on the same `[since, before)` window, and every section's count stays
   * the filtered total, never the unfiltered one. */
  before?: number;
  /** Keep only pending items stamped with this exact P0..P3 band — the same
   * `--priority` match every other bus read applies — on the sections whose
   * items carry a wire band: `next` and `handoffs` keep envelopes of that
   * priority, `deadLetters` keeps letters of that band (the letter carries
   * the original's), `inbox`, `mailbox` and `peers` keep mail of that band, `wakes` keeps
   * hints whose resolved referent reports that band (the wakes read's own
   * rule: `unresolved`/`unknown` referents never match), and `claims` keep
   * only message claims whose resolved leased envelope reports that band —
   * a claim with no resolved message (a scope-key claim, an unresolvable or
   * unreadable-message lease) names no provable band and never lists, the
   * same "unknown stays out" rule the job filter applies. `jobs` and
   * `announced` keep feed jobs whose work.post announcement envelope
   * carried that band — decided on the job's own `priority` field, the
   * same `envelope.priority` equality the feed `--priority` filter
   * applies, so a job record synthesized without the retained announcement
   * names no provable band and never lists. The three thread sections,
   * `board`, `channels`,
   * `sendGate`, `busMirror`, `sessions`, `seats`, `forum`, `peerDispatch`, `trail`,
   * `agentSessions`, `statuses` and `coordination`
   * carry no per-item band in their projections and stay unfiltered, like
   * `channels` does under every filter, while `workBoard` keeps requests
   * whose envelope reports that band — the same `envelope.priority`
   * equality the board read's own `--priority` applies inside its bounded
   * scan. Every section's count stays the
   * filtered total, never the unfiltered one. */
  priority?: BusPriority;
  /** Keep only pending items provably addressed to `group:<name>:*` of one
   * bus channel — the same room prefix every bus read's `--channel` matches,
   * decided on each section's own address evidence: feed jobs and announced
   * jobs keep announcements whose `to` carries the prefix (the feed
   * `--channel` rule), `next`/`handoffs`/`mailbox` keep envelopes whose `to`
   * carries it, `deadLetters` keeps reports whose ORIGINAL `to` carries it
   * (the letter itself is addressed to the sink, never a room), claims keep
   * only message claims whose resolved leased
   * envelope's `to` carries it (a claim naming no resolved message — a
   * scope-key claim, an unresolvable or unreadable lease — names no provable
   * room and never lists, the same "unknown stays out" rule `priority`
   * applies), the three thread sections keep threads whose latest message —
   * the wait's own evidence for waiting threads, the block report for
   * blocked ones — is addressed to the room, `workBoard` keeps requests
   * whose `to` carries the prefix — a board item naming no provable `to`
   * never lists, the same "unknown stays out" rule `priority` applies —
   * `wakes` and `inbox` pass the
   * name to their own reads' channel filters (the wakes read's raw `to`
   * prefix and the inbox read's member-channel rule), and `board`,
   * `channels`, `sendGate`, `busMirror`, `sessions`, `seats`, `forum`, `peers`,
   * `peerDispatch`, `trail`, `agentSessions` and
   * `coordination` carry no per-item
   * room in their
   * projections and
   * stay unfiltered, like they do under `priority`. The value takes the
   * strict channel-name grammar every other bus `--channel` read validates;
   * matching is a raw `group:<name>:` prefix on the routing label, so it
   * needs no registry and never widens on unknown state — a room the agent
   * does not belong to simply has no member-scoped mail or hints to show,
   * while label-addressed sections still answer the raw-prefix question.
   * Every section's count stays the filtered total, never the unfiltered
   * one. */
  channel?: string;
  /** Keep only pending items provably addressed under one
   * `group:<room>:<topic>` topic of a bus channel — the same
   * `groupAddressTopicOf` verdict every bus read's shared group-topic
   * filter applies, narrower than `channel`'s room prefix: `jobs`/
   * `announced` keep feed jobs whose `to` parses to that exact topic,
   * `next`/`handoffs`/`mailbox` keep envelopes whose `to` parses to it,
   * `deadLetters` keeps reports whose ORIGINAL `to` parses to it (the
   * letter itself is addressed to the sink, never a room), `claims` keep
   * only message claims whose resolved leased envelope's `to` parses to
   * it (a claim naming no resolved message names no provable topic and
   * never lists, the same "unknown stays out" rule `channel` applies),
   * the three thread sections keep threads whose latest message — the
   * wait's own evidence for waiting threads, the block report for
   * blocked ones — is addressed to the topic, and `workBoard` keeps
   * requests whose `to` parses to it — a board item naming no provable
   * `to` never lists, the same "unknown stays out" rule `channel`
   * applies. `board`, `channels`, `sendGate`, `busMirror`, `sessions`,
   * `seats`,
   * `forum`, `peers`, `peerDispatch`, `trail`, `agentSessions` and
   * `coordination` carry no per-item topic in their projections and stay
   * unfiltered, like they do under `channel`. `wakes` and `inbox`
   * delegate to reads that carry the same group-topic filter, so the
   * digest forwards `topic` to both verbatim: `wakes` counts the
   * topic-matched hints inside the bounded queue-tail match — `matched`
   * exact when the tail read is complete and a proven lower bound when
   * `truncated`, the same convention the section's own `truncated` flag
   * already documents — while `inbox`'s `matched:true` read reports the
   * true topic-filtered total across the retained store. The value takes the
   * strict channel-name grammar `agentChannelNameSchema` validates —
   * the same grammar a `group:<room>:<topic>` label's topic segment
   * must satisfy — composing with `channel` into one room AND topic;
   * matching parses the routing label, needs no registry and never
   * widens on unknown state. Every section's count stays the filtered
   * total, never the unfiltered one. */
  topic?: string;
  /** Keep only pending items provably sent by the agent `from` names — the
   * same sender rule every bus read's `--from` applies, decided on each
   * section's own sender evidence: feed jobs and announced jobs keep
   * announcements whose `owner` label resolves to the ref (the feed
   * `--owner` matcher — the announcer is the sender of a work.post),
   * `next`/`handoffs`/`mailbox` keep envelopes whose `from` label the
   * `agentRefAddressMatcher` identity-label rule accepts, `deadLetters`
   * keeps reports whose ORIGINAL `from` the same matcher accepts — a
   * letter naming no provable original sender never lists, the same
   * "unknown stays out" rule `priority`/`channel` apply — `claims` keep
   * only message claims whose resolved leased envelope's `from` matches —
   * a claim naming no resolved message (a scope-key claim, an unresolvable
   * or unreadable lease) names no provable sender and never lists, the
   * same "unknown stays out" rule `priority`/`channel` apply — the three
   * thread sections pass the ref into the shared conversations read's own
   * `from` filter (a thread survives on any member message the matcher
   * accepts), `wakes` and `inbox` pass it to their own reads' sender
   * filters, and `board` deliveries keep only posts whose `sender` peer
   * label matches while board tasks — which record no author — never
   * match under `from` and thread rollups keep only while a surviving
   * delivery or task remains. `workBoard` keeps requests whose `from`
   * label the same matcher accepts — a board item naming no provable
   * `from` never lists, the same "unknown stays out" rule `claims`
   * follows. `trail` keeps expired markers whose `owner` claim label the
   * same matcher accepts — the owner is the last holder's label, the
   * marker's sender-side evidence. `coordination`
   * keeps only ledger records
   * whose recorded sender label equals the value exactly — message `from`
   * fields and return `agent` labels, proposals carrying no sender never
   * matching — the same exact-label rule `phm fleet coordination inbox
   * --from` applies, never resolved through the bus registry. `seats`
   * handoff records, `forum` posts, `peers` mail and `peerDispatch`
   * receipts — whose endpoint fields are
   * peer callsigns and mapped topics, never registry agent identities —
   * `sessions`, `channels`, `sendGate`, `busMirror` and `agentSessions`
   * carry no per-record sender in their projections and stay unfiltered,
   * like they do under `priority`/`channel`. The value takes the same
   * printable-label bound every bus `--from` read validates; an
   * unresolvable ref keeps exact-label matching and never widens on
   * unknown state. Every section's count stays the filtered total,
   * never the unfiltered one. */
  from?: string;
  /** Keep only pending items NOT provably sent by the agent `excludeFrom`
   * names — the inverted twin of `from`, the same rule every bus read's
   * `--exclude-from` applies: a section keeps an item unless its sender
   * evidence resolves to the excluded ref, so an unresolvable ref keeps
   * exact-label matching and a sender that cannot be resolved to the
   * excluded identity is never dropped. Feed jobs and announced jobs keep
   * announcements whose `owner` does not resolve to the ref, `next`/
   * `handoffs`/`mailbox` keep envelopes whose `from` the
   * `agentRefAddressMatcher` does not accept for the excluded ref,
   * `deadLetters` drops reports whose ORIGINAL `from` resolves to the
   * excluded ref — a letter naming no provable original sender never
   * lists under either sender filter — `claims` keep only message
   * claims whose resolved leased envelope's
   * `from` does not match — a claim naming no resolved message names no
   * provable sender and never lists, the same "unknown stays out" rule
   * `from` applies — the three thread sections pass the ref into the
   * shared conversations read's own `excludeFrom` filter, `wakes` and
   * `inbox` pass it to their own reads' sender filters, and `board`
   * deliveries drop posts whose `sender` resolves to the excluded ref
   * while board tasks stay listed — nothing proves a task came from the
   * excluded sender — with thread rollups keeping the same
   * surviving-item rule. `workBoard` drops requests whose `from` label
   * resolves to the excluded ref — a board item naming no provable
   * `from` never lists under either sender filter, the same "unknown
   * stays out" rule `from` applies. `trail` drops expired markers whose
   * `owner` claim label resolves to the excluded ref — the same
   * owner-as-sender evidence its `from` rule reads. `coordination` drops only ledger
   * records whose
   * recorded sender label equals the excluded value — message `from`
   * fields and return `agent` labels, proposals and `peerDispatch`
   * receipts carrying no sender stay
   * listed — the same exact-label twin of its `from` rule.
   * `sendGate`, `busMirror`, `seats`, `forum`, `peers`, `peerDispatch`,
   * `sessions`, `agentSessions` and `channels` stay
   * unfiltered like
   * they do under `from`. The value composes with `from` under the same
   * include-then-exclude order every bus read applies — a sender both
   * included and excluded matches nothing. Every section's count stays
   * the filtered total, never the unfiltered one. */
  excludeFrom?: string;
  /** Keep only pending items that ARE the retained envelope `id` names —
   * the same own-wire-id match every bus read's `--id` applies, decided on
   * each section's own id evidence: `next`/`handoffs`/`mailbox` keep
   * envelopes whose `id` equals the value, `deadLetters` keeps reports
   * whose letter id OR whose original envelope id equals it — the two
   * wire ids the item carries — `claims` keep only message
   * claims whose resolved leased envelope's `id` equals it — a claim
   * naming no resolved message (a scope-key claim, an unresolvable or
   * unreadable lease) names no provable envelope and never lists, the
   * same "unknown stays out" rule `priority`/`channel`/`from` apply —
   * feed jobs and announced jobs keep the jobs whose cited wire ids the
   * value equals (`postId`, `statusId` or the newest `work.result`
   * receipt's id — the same envelope citations the job lines print, so
   * "which pending job envelope X belongs to" is one filtered digest),
   * `inbox`, `wakes` and the three thread sections pass the value to
   * their own reads' id filters (the inbox and conversations reads keep
   * the item envelope `id` belongs to, the wakes read the hint id — the
   * triggering envelope's wire id on a bus.send hint), `workBoard` keeps
   * requests whose envelope id equals the value — the same exact match
   * `agents bus show <id>` resolves — `peers` keep admitted envelopes
   * whose own wire `id` equals it, `peerDispatch` keeps receipts whose
   * `pw-…` receipt id equals it, `trail` keeps markers whose `claimKey`
   * equals the value — the claimKey is the trail item's own id evidence,
   * the `phm trail resume|claim` act handle this store's analog of an
   * envelope wire id — `agentSessions` keeps the rescheduling session
   * whose `sesn_…` id equals it — the session id is the item's own id
   * evidence, the `phm sessions resume|show` act handle this store's
   * analog of an envelope wire id — while `board`
   * reports the shared `phm bus board pending` digest whole — that
   * projection's own filter grammar (job, contains, since, before,
   * sender) takes no envelope citation, so the section stays unfiltered,
   * the same rule `priority`/`channel` apply to it. `channels`,
   * `sendGate`, `busMirror`, `sessions`, `seats`, `forum`, `peerDispatch` and
   * `coordination` carry no per-item
   * envelope and stay unfiltered, like they do under `priority`. The
   * value takes the same printable-label bound every bus `--id` read
   * validates; an id nothing on the bus carries is an honest empty
   * match, never an error and never a widened one. Every section's count
   * stays the filtered total, never the unfiltered one. */
  id?: string;
  /** Keep only pending items whose body cites the retained envelope
   * `inReplyTo` names through its own `inReplyTo` field — the same
   * own-property exact match every bus read's `--in-reply-to` applies,
   * never the `replyTo` alias or a substring, decided on each section's
   * own citation evidence: `next`/`handoffs`/`mailbox` keep envelopes
   * whose body the `busBodyInReplyToMatch` rule accepts, `claims` keep
   * only message claims whose resolved leased envelope's own `inReplyTo`
   * equals the value — a claim naming no resolved message names no
   * provable citation and never lists, the same "unknown stays out" rule
   * `id`/`priority`/`channel`/`from` apply — `inbox`, `wakes` and the
   * three thread sections pass the value to their own reads' in-reply-to
   * filters (the inbox read matches the envelope body, the wakes read
   * the resolved referent body, the conversations read any member
   * message's citation), `deadLetters` keeps reports whose ORIGINAL
   * retained body cites the value through its own `inReplyTo` field —
   * the same `busBodyInReplyToMatch` join `dead-letters --in-reply-to`
   * applies, a dropped payload or a body citing none never matching —
   * and `workBoard` comes back
   * honestly empty — every
   * board item is a request envelope that by definition cites no
   * in-reply-to — `peers` keep admitted envelopes whose body the
   * `busBodyInReplyToMatch` rule accepts — while feed jobs, announced
   * jobs, `board` rows,
   * `channels`, `sendGate`, `busMirror`, `sessions`, `seats`, `forum`,
   * `peerDispatch`,
   * `trail`, `agentSessions` and `coordination` carry no retained
   * body citation in
   * their
   * projections — feed jobs are projections of `work.post`/`work.status`/
   * `work.result` receipts whose strict v2 bodies keep no `inReplyTo`
   * field, board post bodies are `{threadId, text}` records, seat
   * handoff records keep no per-record body and session checkpoints keep
   * no retained envelope citation — so those sections stay
   * unfiltered, the same rule `priority`/`channel` apply to sections
   * with no per-item band or room (the board digest reports its own
   * filtered set under its own grammar, never re-filtered here). The value takes the same
   * printable-label bound every bus `--in-reply-to` read validates; a
   * citation nothing on the bus carries is an honest empty match, never
   * an error and never a widened one. Every section's count stays the
   * filtered total, never the unfiltered one. */
  inReplyTo?: string;
  /** Keep only pending items whose body carries this exact kind
   * discriminator — the same `busBodyKind` match every bus read's
   * `--body-kind` applies (the body's own `kind`, else `protocol.kind`,
   * `type` or `schema`; exact and case-sensitive, and a body carrying
   * none of those fields never matches), decided on each section's own
   * body evidence: `next`/`handoffs`/`mailbox` keep envelopes whose body
   * the `busBodyKind` rule accepts — claimable `work`/`task` receipts
   * under `work`/`task`, `worker-handoff` assignments under
   * `worker-handoff`, kindless legacy mail never — `claims` keep only
   * message claims whose resolved leased envelope reports that kind — a
   * claim naming no resolved message (a scope-key claim, an unresolvable
   * or unreadable lease) names no provable kind and never lists, the
   * same "unknown stays out" rule `priority`/`channel`/`from`/`id`
   * apply — `inbox`, `wakes` and the three thread sections pass the
   * value to their own reads' body-kind filters (the inbox and
   * conversations reads keep items whose body — or, for conversations,
   * any member message's body — carries it, the wakes read the resolved
   * referent's), `deadLetters` keeps reports whose ORIGINAL transport
   * kind equals the value (the kind the arrived mail's protocol-v1 body
   * would report), while `jobs` and `announced` keep the feed jobs citing
   * at least one retained receipt of that kind — every job cites its
   * `work.post` announcement so `work.post` keeps them all,
   * `work.status` keeps jobs a status receipt has moved, `work.result`
   * keeps jobs a result receipt cites, and any other kind is an honest
   * empty match — `workBoard` keeps requests whose body the
   * `busBodyKind` rule accepts — the same own-field match the board
   * read's `--body-kind` applies inside its bounded scan — `peers`
   * keeps admitted envelopes whose body reports that kind — and `board`,
   * `channels`, `sendGate`, `busMirror`, `sessions`, `seats`, `forum`,
   * `peerDispatch`,
   * `trail`, `agentSessions` and
   * `coordination` carry no
   * per-item
   * retained body in their projections — board post bodies are
   * `{threadId, text}` records, session checkpoints keep no retained
   * envelope body, seat handoff records keep no
   * per-record body and coordination ledger records keep no bus-envelope
   * body — so those sections stay unfiltered, the same rule
   * `priority`/`channel` apply to sections with no per-item band or
   * room. The value takes the same printable-label bound every bus
   * `--body-kind` read validates; a kind nothing on the bus carries is
   * an honest empty match, never an error and never a widened one.
   * Every section's count stays the filtered total, never the
   * unfiltered one. */
  bodyKind?: string;
  /** Keep only pending items tied to a `work.result` receipt reporting
   * this outcome — the same `WORK_RESULT_OUTCOMES` vocabulary and
   * kind-scoped `busBodyResultOutcome` own-field match every bus read's
   * `--result` applies, so "which pending items for me are failed result
   * receipts" or "which announced jobs' newest report is complete" is one
   * filtered digest: `jobs`/`announced` keep the feed jobs whose newest
   * retained `work.result` citation carries that outcome — the feed's own
   * `--result` rule, where a job with no result receipt never matches —
   * `next`/`handoffs`/`mailbox` keep envelopes whose body is a
   * `work.result` reporting it (claimable `work`/`task` receipts,
   * `worker-handoff` assignments and every other body kind never match,
   * so those sections are provably empty under the filter), `claims` keep
   * only message claims whose resolved leased envelope's body reports it
   * — a claim naming no resolved message names no provable outcome and
   * never lists, the same "unknown stays out" rule `priority`/`channel`/
   * `from`/`id` apply — and `inbox`/`wakes` pass the value to their own
   * reads' result filters, and the three thread sections pass the value
   * to the shared conversations read's own member-message result filter —
   * a thread survives when at least one member message is a `work.result`
   * receipt reporting that outcome, the same whole-thread member match
   * `agents conversations --result` applies — `deadLetters` keeps
   * reports whose ORIGINAL retained body is a `work.result` reporting
   * it, the same `busBodyResultOutcome` join `dead-letters --result`
   * applies, a dropped payload or a body that is no result receipt
   * never matching. `workBoard` keeps requests whose body is a
   * `work.result` reporting it — the same `busBodyResultOutcome`
   * own-field match the board read's `--result` applies inside its
   * bounded scan, decided on the request envelope's body (the item's
   * own `result` field stays the classifier's verified-proof or
   * blocked-dependency evidence, never a wire outcome citation) —
   * `peers` keeps admitted envelopes whose body is a `work.result`
   * reporting it, `peerDispatch` keeps receipts whose journaled
   * `outcome` reports it, and `statuses` keeps registry rows whose
   * newest retained `work.result` citation reports it — the same
   * citation join `agents bus work statuses --result` applies, run
   * lazily over the digest's own bus scan — while
   * `board`, `channels`, `sendGate`, `busMirror`, `sessions`, `seats`,
   * `forum`, `trail`,
   * `agentSessions` and `coordination`
   * carry no per-item
   * result
   * evidence the digest can prove — board post bodies are
   * `{threadId, text}` records, session checkpoints keep no
   * retained
   * envelope body, seat handoff records keep no
   * per-record body and coordination ledger records keep no bus-envelope
   * result receipt — and stay unfiltered, the same rule
   * `priority`/`channel` apply to sections with no per-item band or room.
   * A value outside `WORK_RESULT_OUTCOMES` is an invalid read, never a
   * widened one, and an outcome nothing on the bus reports is an honest
   * empty match. Every section's count stays the filtered total, never
   * the unfiltered one. */
  result?: WorkResultOutcome;
  /** Keep only pending items tied to one v2 conversation thread label —
   * the same `busBodyThread` own-field match every bus read's `--thread`
   * applies (the `thread` field a `note`/`context` body carries; every
   * other body kind and a note declaring none never matches), so "what is
   * still pending for me in thread T" is one filtered digest:
   * `next`/`handoffs`/`mailbox` keep envelopes whose body the
   * `busBodyThread` rule accepts — claimable `work`/`task` receipts and
   * `worker-handoff` assignments carry no thread label, so those
   * sections come back honestly empty, the same rule `--result` applies
   * to kinds those bodies never are — `claims` keep only message claims
   * whose resolved leased envelope's body carries the label (the
   * resolved message's own `thread`, absent when the body is no
   * `note`/`context` or declares none — a claim naming no resolved
   * message names no provable thread and never lists, the same "unknown
   * stays out" rule `priority`/`channel`/`from`/`id` apply) — `inbox`
   * passes the value to `readAgentInbox`'s `thread`, `wakes` to
   * `readAgentWakes`' `filter.thread` (the resolved referent's label),
   * and the three thread sections pass it into the one shared
   * `readAgentConversations` query's `thread` (a thread survives on any
   * member message whose declared conversation bucket equals the label —
   * the same whole-thread member match `agents conversations --thread`
   * applies), `peers` keeps admitted peer mail whose body carries the
   * label under the peer-aware `peerBodyThread` rule `phm agentnet peers
   * read --thread` applies — a `note`/`context` body's v2 `thread` or a
   * `peer.message` payload's `threadId`, so the section agrees with the
   * peer read it complements — `deadLetters` keeps reports whose
   * ORIGINAL retained body carries the label, the same `busBodyThread`
   * join `dead-letters --thread` applies, a dropped payload or a body
   * declaring no thread never matching. `jobs`/`announced` keep no per-item thread evidence — the
   * feed's citing receipts are strict `work.post`/`work.status`/
   * `work.result` bodies that carry no `thread` field — `board` post
   * bodies are `{threadId, text}` records whose `threadId` is the shared
   * board's own thread namespace, never a bus thread label — forum
   * thread ids are the board's own namespace the same way — and
   * `channels`/`workBoard`/`sendGate`/`busMirror`/`sessions`/`seats`/`forum`/`coordination`/`peerDispatch`/`trail`/`agentSessions` carry no
   * per-item thread
   * either — work-board request bodies keep no thread label the board
   * projection exposes — so
   * those
   * sections stay unfiltered, the same rule `priority`/`channel` apply
   * to sections with no per-item band or room. The value takes the same
   * printable-label bound every bus `--thread` read validates; a label
   * nothing on the bus carries is an honest empty match, never an error
   * and never a widened one. Every section's count stays the filtered
   * total, never the unfiltered one. */
  thread?: string;
  /** Keep only pending items that ARE the two-way exchange the agent and
   * one peer name — the same pairwise rule `agents bus inbox --with`,
   * `agents conversations --with` and `phm messages --with` apply: an
   * item lists only when its exchange endpoints provably pair the agent's
   * own labels with the peer's — either direction — and an item naming no
   * provable pair never lists, the same "unknown stays out" rule
   * `priority`/`channel`/`from` apply. `inbox` forwards the value to
   * `readAgentInbox`'s `with` (mail addressed to the agent's identity
   * whose sender matches the peer — channel posts and
   * channel-addressed handoffs carry a `group:` room address, never the
   * peer, so they cannot match), `wakes` forwards it to
   * `readAgentWakes`' `filter.with` (the hint's own `to`/`from`
   * endpoints — an agent-identity `to` and a peer `from`, decided inside
   * the queue-tail match), and the three thread sections pass `agent`
   * and the value into the one shared `readAgentConversations` query's
   * `agent`/`with` (a thread survives on any member message pairing the
   * two, either direction — the same whole-thread member match
   * `agents conversations --with` applies). `next`/`handoffs`/`mailbox`
   * keep envelopes whose `to` is an agent-identity label and whose `from`
   * matches the peer — a channel-addressed assignment's `group:` `to` is
   * a room, never the peer — `deadLetters` keeps reports whose ORIGINAL
   * `to`/`from` pair the same way (a letter naming no provable original
   * sender never lists), `claims` keep only message claims whose
   * resolved leased envelope's endpoints pair the two either direction —
   * a claim naming no resolved message (a scope-key claim, an
   * unresolvable or unreadable lease) names no provable exchange and
   * never lists — `jobs`/`announced` keep feed jobs whose announcement
   * `owner`/`to` labels pair the two either direction (the announcer is
   * the `work.post` sender; a job announced into a `group:` room or by a
   * third party never pairs), `workBoard` keeps requests whose `from`/`to`
   * endpoints pair the two either direction — a request the agent only
   * owns, or meets through a third party or a room, never lists — and
   * `coordination` keeps ledger messages and return intents whose
   * recorded `from`/`to` labels pair the two either direction under the
   * section's own exact-label rule (never registry-resolved), while
   * `proposals` — which record no sender — come back honestly empty the
   * same way they do under `from`. `board` deliveries pair through their
   * recorded `sender`/`recipient` — every listed delivery's recipient is
   * already one of the agent's own labels, so the exchange reduces to the
   * sender matching the peer, the same `agentRefAddressMatcher` rule —
   * while the section's tasks and thread rollups record no endpoints and
   * drop under the positive filter exactly like they do under `from`.
   * `sessions` checkpoints, `channels` memberships, `sendGate`'s gate
   * verdict, `busMirror`'s mirror-lag verdict, `forum` posts, `peers`
   * mail, `peerDispatch` receipts,
   * `trail` markers and `agentSessions` session records —
   * whose endpoint fields are peer
   * callsigns and mapped topics, never registry agent identities, and a
   * trail marker names an owner but no exchange `to` — and
   * `seats` handoff
   * records carry no exchange endpoint pair the digest could prove — a
   * seat record names held work, never a peer, and a forum post's
   * author/owner are board ids, not bus exchange endpoints — so those
   * sections stay
   * unfiltered, the same rule `priority`/`channel` apply to sections
   * with no per-item band or room. The value takes the same printable-label bound every bus
   * `--with`/`--from` read validates; a peer nothing on the bus carries
   * is an honest empty match, never an error and never a widened one.
   * Every section's count stays the filtered total, never the
   * unfiltered one. */
  with?: string;
  /** Keep only pending items provably touching the v2 claim key `key`
   * names — the same `busBodyClaimKeyMatch`/`claimKeysOverlap` overlap
   * verdict every bus read's `--key` applies (`repo:`↔`repo:` on the
   * same repo, `path:`↔`path:` on repo+glob overlap, `queue:`↔`queue:`
   * and `pr:`↔`pr:` on equality), so "what pending work touches this
   * repo, path, queue or pull request" is one filtered digest. The value
   * takes the `parseClaimKey` grammar — wider than the printable-label
   * bound a `path:` glob needs — and a value it rejects is an
   * `invalid-key` result, never a silent empty digest. `claims` keep a
   * claim whose own coordination key overlaps, or whose resolved leased
   * message's body declares an overlapping key — a claim with neither
   * (a `team:`/`board:`-shaped key the grammar cannot parse, an
   * unresolvable or unreadable lease) names no provable scope and never
   * lists; `jobs`/`announced` keep feed jobs declaring an overlapping
   * `claimKeys` entry; `statuses` keeps registry rows whose declared
   * `claimKeys` overlap; `inbox` forwards the value to
   * `readAgentInbox`'s `key`; `mailbox`, `next`/`handoffs`,
   * `contextReplies` and `peers` keep envelopes whose body declares an
   * overlapping key — claimable work, worker handoffs, `note`/`context`
   * and `peer.message` bodies declare none, so `next`/`handoffs` come
   * back honestly empty the same way they do under `result`/`thread`;
   * `deadLetters` keeps reports whose ORIGINAL retained body declares
   * one, the same `busDeadLetterRetainedBody` join `dead-letters --key`
   * applies; the three thread sections pass `key` into the one shared
   * `readAgentConversations` query (a thread survives on any member
   * message whose body declares an overlapping key — the same
   * `claimKeysOverlap` verdict `agents conversations --key` applies);
   * `wakes` keeps hints whose resolved referent provably declares an
   * overlapping key — a `bus.send` hint through its live message's
   * body, a resolved claim-holder `wh-…` hint through the job its
   * citing status names in the durable statuses registry, the same
   * verdict `agents bus wakes --key` applies — while an
   * unresolved/unknown referent names no provable scope and never
   * lists, and an unreadable bus or coordination store degrades the
   * section rather than passing an unproven empty page off as fact;
   * `sessions` forwards the value to `listSessionHandoffs`' `key`
   * (checkpoints whose resume claim keys overlap); `workBoard` forwards
   * it to `listWorkBoard`'s `key` inside the board read's own bounded
   * window; `seats` keeps pending handoff records and notice-debt rows
   * whose `bus-claim` work ref overlaps (`node-job` refs are job ids,
   * never claim keys, and never match); `trail` keeps expired markers
   * whose `claimKey` overlaps — the `phm trail list --key` verdict;
   * `agentSessions`, `peerDispatch` and `forum` keep items citing a job
   * whose work-feed claim keys overlap the query through
   * `busWorkFeedJobIdsBlockedByKey`. The forum uses each commitment's
   * `jobId` and `reassignedJobId`. A feed that cannot complete leaves
   * every cited job unproven. `peers` keeps admitted mail whose body
   * declares an overlapping key. `board`, `subagents`, `orgOutbox` and
   * `coordination` return zero matches because they lack claim-key
   * evidence. `channels`, `sendGate` and `busMirror` stay whole.
   * `claimDrift` forwards the value to `readClaimStoreDrift`'s `key`
   * join — drift rows match only through a retained receipt whose body
   * declares an overlapping key, an unproven join reporting the
   * section unavailable rather than an unfiltered slice. Every
   * section's count stays the filtered total, never the unfiltered
   * one. */
  key?: string;
  /** Keep only pending items provably scoped to the one `owner/name`
   * repo `repo` names — the same `busWorkFeedRepoKey` normalization and
   * lowercase comparison every bus read's `--repo` applies (`work feed`,
   * `work statuses`, `claim list`, `claim-next`, `work mine`'s sibling
   * sections), so "what pending work concerns this repo" is one filtered
   * digest instead of a page through another repo's mail. The value
   * takes the owner/name slug grammar — normalized to the lowercase key
   * once — and a value it rejects is an `invalid-repo` result, never a
   * silent empty digest. `claims` keep a row `busClaimRepoMatch` proves
   * in-repo — its own `repo:`/`path:`/`pr:` key's parsed repo or its
   * recorded team `repo` target — or whose resolved leased message's
   * body provably scopes to the repo (`busBodyRepoMatch`: a `work.post`
   * body's own `repo`, or a declared repo-scoped claim key), a row
   * naming neither never listing; `jobs`/`announced` keep feed jobs
   * whose `repo` equals the key; `statuses` keeps registry rows whose
   * `repo` equals it; `inbox` forwards the value to `readAgentInbox`'s
   * `repo`; `mailbox`, `next`/`handoffs`, `deadLetters`,
   * `contextReplies` and `peers` decide on each envelope's own body
   * through `busBodyRepoMatch` — claimable work and worker-handoff
   * bodies declare no repo, so `next`/`handoffs` come back honestly
   * empty the same way they do under `key`/`result`/`thread`;
   * `deadLetters` reads the ORIGINAL retained body the same join
   * `--key` applies; `sessions` forwards the value to
   * `listSessionHandoffs`' `repo` (checkpoints recorded for the repo,
   * compared case-insensitively); `workBoard` forwards it to
   * `listWorkBoard`'s `repo` inside the board read's own bounded
   * window; `coordination` keeps proposals whose recorded `repo`
   * equals the key while ledger messages and RESULT returns carry no
   * repo field and come back honestly empty — the same
   * "positive filters require the field on the row" rule
   * `projectCoordinationInbox`'s `repo` applies; `seats` keeps pending
   * handoff records and notice-debt rows whose `bus-claim` work ref
   * repo-matches (`node-job` refs name a job id, never a repo, and
   * never match); `trail` keeps expired markers whose `claimKey`
   * repo-matches — the `phm trail list` repo verdict; `agentSessions`
   * and `peerDispatch` keep records whose cited job names a feed job
   * the repo provably scopes — the same lazy `busWorkFeedJobIdsInRepo`
   * join the `key` filter runs over the digest's one shared feed read,
   * a feed that cannot complete leaving every record unproven;
   * `wakes` keeps hints whose resolved referent provably scopes to the
   * repo — a `bus.send` hint through its live message's body, a
   * resolved claim-holder `wh-…` hint through the `repo` its citing
   * status row names in the durable statuses registry — while an
   * unresolved/unknown referent names no provable scope and never
   * lists; `forum` posts carry no repo field their payload schema
   * proves, so the section reports zero matches under `repo`;
   * `subagents` and `orgOutbox` records provably
   * name no repo the digest can read, so they come back honestly empty
   * the same way; `board`, `channels`, `sendGate` and `busMirror` stay
   * unfiltered like they do under every per-item filter — a board
   * delivery's underlying envelope is not exposed to the digest and the
   * verdict sections are fleet context, not per-item records — while
   * `claimDrift` forwards the value to `readClaimStoreDrift`'s `repo`
   * join — drift rows match only through a retained receipt whose body
   * provably scopes to the repo (`busBodyRepoMatch`: a `work.post`
   * body's own `repo` slug or a declared repo-scoped claim key), an
   * unproven join reporting the section unavailable rather than an
   * unfiltered slice; `coordination`'s unfiltered message/return rows
   * stay honestly empty the same way: they carry no repo field the
   * digest can prove. The three thread sections (`threads`, `awaiting`,
   * `blocked`) instead forward the value to the shared
   * `readAgentConversations` read's own `repo` filter — the same
   * `busBodyRepoMatch` verdict decomposed over each member message's
   * verbatim `repo` slug and declared claim keys — so under `--repo`
   * they keep only the threads a member message provably scopes to the
   * repo, a thread naming none dropping out the same way it does under
   * `job`/`key`. Every section's
   * count stays the filtered total, never the unfiltered one. */
  repo?: string;
  /** Keep only the feed-job and registry rows whose recorded work status
   * is this `WORK_STATUSES` member — the same closed enum `work feed
   * --status`, `work statuses --status`, `claim list --status`,
   * `work claims --status` and `claim-next`'s feed-job join validate, so
   * "which of my pending jobs sit in this state" is one filtered digest
   * instead of a page through another status's work. The value takes the
   * enum and a value outside it is an `invalid-status` result, never a
   * silent empty digest. `jobs` keeps only open-status feed jobs anyway
   * (`queued`/`rescheduled`), so a status outside those two empties the
   * section honestly — the claimable view never lists a running job —
   * while `announced` keeps the agent's own non-terminal announcements
   * recording that status (`queued`, `rescheduled`, `running`, `idle`,
   * `blocked` or `failed`; `done`/`terminated` drop off the section by
   * design, so `--status done` answers an honest empty announced list)
   * and `statuses` keeps the durable registry rows recording it — the
   * same `row.status` field `work statuses --status` matches, the
   * section's own non-terminal bound meaning a terminal status answers
   * an honest empty list there too. Every other section's projection
   * carries no work-status field the digest can prove — claims are
   * coordination leases, the pending-work and mail sections are
   * envelope-level reads, and the board, thread, session, forum, peer
   * and context sections have no feed-job or status-registry row to
   * scope — so those sections stay unfiltered, the same "unknown stays
   * unfiltered" rule `priority`/`channel` and `diverged` follow; every
   * count stays the filtered total, never the unfiltered one. */
  status?: WorkJob['status'];
  /** Keep only the feed-job and registry rows announced for this
   * `PROVIDERS` member — the provider the `work.post` announcement
   * declared for the dispatch — the same closed enum `work feed
   * --provider`, `work statuses --provider`, `claim list --provider`,
   * `work claims --provider` and `claim-next --provider` validate, so
   * "which of my pending jobs target this provider" is one filtered
   * digest instead of a page through another provider's work. The value
   * takes the enum and a value outside it is an `invalid-provider`
   * result, never a silent empty digest. `jobs`/`announced` keep feed
   * jobs whose announced `provider` equals it — the job's own field,
   * the same `job.provider === provider` equality the feed's
   * `--provider` filter applies — and `statuses` keeps registry rows
   * whose recorded `provider` equals it, the same `row.provider` field
   * `work statuses --provider` matches. Every other section's
   * projection carries no provider field the digest can prove — a
   * claimable work or worker-handoff envelope declares none, mail and
   * thread items expose no work.post provider, and the claims, board,
   * session, forum, peer and context sections have no feed-job row to
   * scope — so those sections stay unfiltered, the same "unknown stays
   * unfiltered" rule `status`/`tier` follow; every count stays the
   * filtered total, never the unfiltered one. */
  provider?: WorkJob['provider'];
  /** Keep only the feed jobs whose `work.post` announcement declared
   * this `WORK_TIERS` dispatch tier — the same closed enum `work feed
   * --tier`, `work statuses --tier`, `claim list --tier`,
   * `work claims --tier` and `claim-next --tier` validate, so "which of
   * my pending jobs run at this tier" is one filtered digest instead of
   * a page through another tier's work. The value takes the enum and a
   * value outside it is an `invalid-tier` result, never a silent empty
   * digest. `jobs`/`announced` keep feed jobs whose `dispatch.tier`
   * equals it — a job announcing no dispatch spec declares no tier and
   * never matches, the same "unknown stays out" rule the feed's
   * `--tier` filter applies. `statuses` stays unfiltered under `tier`:
   * the durable registry row records status, provider, repo and claim
   * keys but not the announcement's dispatch spec, the same
   * announcement-scoped field `priority`, `channel` and `topic` carry
   * that the section already leaves whole — and every other section's
   * projection likewise carries no dispatch tier the digest can prove,
   * so those stay unfiltered too; every count stays the filtered
   * total, never the unfiltered one. */
  tier?: WorkDispatch['tier'];
  /** Keep only the feed jobs whose newest retained `work.result`
   * citation diverges from the job's last status move — the same
   * `busWorkJobDivergedResult` verdict `work feed --diverged`,
   * `claim list --diverged`, `claim-next --diverged`, the peers
   * work-feed read and the unified inbox's reconciliation items
   * share: a terminal outcome (`complete`/`failed`) reported NEWER
   * than the job's `updatedAt` while the job still reads open, so
   * the dispatch already answered and only the announcer can post
   * the `work.status` that reconciles it. `jobs`/`announced` keep
   * only the flagged feed jobs and `statuses` keeps the registry rows
   * whose newest retained `work.result` citation diverges under the
   * same factored `busWorkDivergedResult` verdict `agents bus work
   * statuses --diverged` applies — the citation join the `result`
   * filter runs, over the digest's own bus scan; every other section
   * carries no result-vs-status divergence evidence the digest can
   * prove — the pending-work and mail sections are envelope-level
   * reads, and the board/thread/registry/context sections have no
   * feed-job projection at all — so those sections stay unfiltered,
   * the same
   * "unknown stays unfiltered" rule every section-scoped filter
   * follows. Needs no claims join: the verdict reads each job's own
   * citations. The marker rides every read, filter or not: a
   * `jobs`/`announced` item whose verdict fires carries
   * `diverged: true` and its human line a trailing ` diverged`, so
   * an unfiltered digest still shows which feed jobs await
   * reconciliation — `statuses` items carry the marker only under
   * the citation join, which stays lazy — and an applied filter
   * echoes `diverged` for JSON
   * consumers and the human header. */
  diverged?: boolean;
  /** Injectable clock, frozen once so every section reads the same instant. */
  now?: () => number;
}

/**
 * The normalized lowercase `owner/name` key `options.repo` names, or
 * `undefined` when the filter is absent or fails the slug grammar — the
 * same `busWorkFeedRepoKey` normalization `work feed --repo`,
 * `work statuses --repo` and `claim list --repo` apply, so every section
 * of the digest compares one spelling. Exported for the async section
 * modules (`bus-work-mine-*.ts`) that share this read's options object.
 */
export function busWorkMineRepoKey(options: Pick<BusWorkMineOptions, 'repo'>): string | undefined {
  return options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
}

/** How completely the coordination holds behind the feed are known. */
export type BusWorkMineHoldCoverage = BusWorkFeedHoldCoverage;

/** One live coordination hold on a feed job's declared claim key, as the claims join shows it. */
export interface BusWorkMineJobHold {
  /** The job's declared claim key the hold blocks. */
  claimKey: string;
  /** Routing label of the claim's owner — a label, never authenticated identity. */
  owner: string;
  /** ISO-free epoch-ms lease expiry the coordination row reports. */
  leaseUntil: number;
  /** The claim class the hold came from — resource, message, team, board or queue. */
  origin: BusWorkFeedHold['origin'];
}

/**
 * The verb surface that acts on one pending-work item, named so a digest
 * reader never has to guess which command clears it. The bus claim verbs:
 * `'claim-message'` is the message-id lease (`agents bus claim message
 * acquire --id <id>`, the verb `agents bus work next` wraps atomically) a
 * claimable `work`/`task` envelope takes; `'claim-work'` is the feed-job
 * claim (`agents bus work claim --job <id>` or the atomic `agents bus
 * work claim-next`) an open claimable feed job takes; `'handoff-receive'`
 * is the worker-handoff receipt (`ashlr fleet handoff-receive --id <id>
 * --to <to>`) every live handoff envelope takes. The store-backed acting
 * surfaces the other pending sections carry: `'trail-claim'` is the
 * stigmergy pickup (`phm trail claim <claimKey> --owner <agent>`) an
 * expired trail marker takes; `'session-resume'` is `phm sessions resume
 * <id>` a rescheduling agent session takes; `'session-handoff-plan'` and
 * `'session-handoff-failover'` are `phm checkpoint handoff plan|failover
 * <request.json>` an open session-handoff checkpoint takes (failover
 * when its signal asks for it); `'seat-handoff-apply'` is `phm bots
 * handoffs --apply` — or `phm bots handoff --seat <seatId> --apply` — the
 * seat-handoff drain a pending record or an owed notice takes;
 * `'org-sync-apply'` is `phm fleet org-sync --apply` the org-outbox drain
 * an undelivered membership event takes; and `'forum-commitment-done'` /
 * `'forum-reply'` are `phm forum commitments --done` and `phm forum
 * reply`, the outcomes a pending forum commitment, review-request or
 * mention takes — an open proposal carries no `act`, since it awaits the
 * board's decision and no agent-run verb settles it. The remaining
 * pending sections name their own clearing surfaces the same way:
 * `'context-drain'` is `phm fleet context-drain --json --apply` (the
 * dry-run `--json` previews the same sweep) the context-reply drain a
 * spooled reply takes — a batch verb like `org-sync-apply`, since the
 * drain republishes every deliverable record in the spool; `'mailbox-ack'`
 * is `phm bus ack <id> --to <to>` a pending legacy-mailbox message takes;
 * `'board-delivery-ack'` is `phm bus thread ack <threadId> <id>` a board
 * delivery takes; `'board-task-claim'` is `phm bus task claim <id>` a
 * board task takes only while its observed `hold` is provably `open` —
 * `ambiguous`, `unknown` and `held` tasks carry no `act`, since the
 * claim path's own fences decide those and the digest cannot prove the
 * claim lands; `'claim-drift-resolve'` is `phm fleet claim-drift
 * --resolve`, the heal every reported drift row takes (a batch verb like
 * `context-drain` — the resolve never takes per-row arguments); and
 * `'peer-dispatch-apply'` is `phm agentnet peers dispatch --apply`, the
 * publish pass an unpublished peer work-result receipt takes under the
 * consuming callsign the item names. The field is
 * evidence, never authority: it names the surface, the item's own id
 * fields carry the argument, and the verb still runs its own gates — a
 * listed item is a candidate, not a grant.
 */
export type BusWorkMineActVerb =
  | 'claim-message' | 'claim-work' | 'handoff-receive'
  | 'trail-claim' | 'session-resume'
  | 'session-handoff-plan' | 'session-handoff-failover'
  | 'seat-handoff-apply' | 'org-sync-apply'
  | 'forum-commitment-done' | 'forum-reply'
  | 'context-drain' | 'mailbox-ack' | 'board-delivery-ack'
  | 'board-task-claim' | 'claim-drift-resolve' | 'peer-dispatch-apply';

/** An open feed job plus its per-key hold state; a null field means unknown, never none. */
export interface BusWorkMineJob extends BusWorkFeedJob {
  /** True when the announcement is pending work addressed to this agent — the `work feed --to` rule: any label of its identity or a member `group:<channel>:<topic>` address, minus its own posts; false keeps exact-label misses honest. */
  addressed: boolean;
  /** True when the job's `owner` (announcer) label resolves to this agent's identity — the agent posted it and owns its status reports; false keeps exact-label misses honest. */
  announced: boolean;
  /** Declared keys with no shown live hold — null unless hold coverage is complete. */
  freeKeys: string[] | null;
  /** Declared keys with at least one shown live hold — null when the hold set itself is unknown. */
  heldKeys: string[] | null;
  /** true: a declared key is provably free; false: every declared key is provably held; null: coverage incomplete. */
  claimable: boolean | null;
  /** The verb surface that acts on this job — `'claim-work'` (`agents bus
   * work claim --job`/`claim-next`) — present only when `claimable` is
   * provably true, so the field names the verb only where the item's own
   * hold evidence proves the action applies; absent on held, unknown or
   * non-open jobs, never a hint passed off as claimable. */
  act?: BusWorkMineActVerb;
  /** The shown live holds on this job's declared keys — who holds each blocked
   * key and until when, so "is this a live worker or a stale lease" answers
   * inside the digest instead of a `claim list --jobs` read. Null when hold
   * coverage is `unknown` (the table could not be read); under `truncated`
   * coverage the list is the shown lower bound, the same honesty `heldKeys`
   * keeps. Fencing tokens and lease source ids never leave the store. */
  holders: BusWorkMineJobHold[] | null;
  /** Present only when the job's newest retained `work.result` citation reports a terminal outcome (`complete`/`failed`) newer than the job's last status move while the job still reads open — the `busWorkJobDivergedResult` verdict `work feed --diverged`, `claim list --diverged`, `claim-next --diverged` and the unified inbox's reconciliation items share: the dispatch already answered and only the announcer can post the `work.status` that reconciles it. Absent otherwise — never a `false` passed off as a verdict. */
  diverged?: true;
}

export interface BusWorkMineAgent {
  /** The routing ref exactly as passed. */
  ref: string;
  /** Resolved handle; null when the ref is not a registered identity. */
  handle: string | null;
  /** Stable id the ref resolved to; null likewise. */
  identity: string | null;
  /** Registry state behind the resolution; 'unavailable' means same-identity labels may be missed. */
  registry: 'missing' | 'available' | 'unavailable';
}

/**
 * The live envelope an `origin:'message'` claim's `queue:<id>` key leases —
 * the same resolution `agents bus show` performs, shared across all of a
 * digest's message claims over the digest's one shared bus scan. The claim's journal row
 * pins the exact `(id, cursor, receivedAt)` receipt `bus next`/`bus-claim`
 * took, so a same-id receipt that replaced the pinned generation reports
 * `not-found` — the claim does not cover it — never the wrong message.
 */
export type BusWorkMineClaimMessage =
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
      /** The leased body's own `inReplyTo` citation verbatim — the same own-property field every bus read's `--in-reply-to` matches, never the `replyTo` alias; absent when the body cites nothing through that field. */
      inReplyTo?: string;
      /** The leased body's own v2 `thread` label verbatim — the same kind-scoped `busBodyThread` field every bus read's `--thread` matches; absent when the body is not a `note`/`context` or declares none, so it never matches a thread filter. */
      thread?: string;
      /** The leased body's own `work.result` outcome verbatim — the same kind-scoped `busBodyResultOutcome` field every bus read's `--result` matches; absent when the body is not a `work.result` or reports no outcome, so it never matches a result filter. */
      resultOutcome?: string;
      /** Scrubbed, single-line body summary, clipped to the digest bound. */
      summary: string;
      /** Same live feed citation the inbox section resolves, present only on job-citing bodies. */
      job?: BusEnvelopeLookupJob;
      /** Every job id the leased body names under the `busBodyJobMatch`
       * citation rule — the feed `jobId`, a worker-handoff `taskId` or the
       * `job:<id>` thread bucket — sorted and deduplicated; the set a
       * `--job` claims filter matches against. Absent when the body names
       * no job. */
      jobIds?: string[];
      /** Every v2 claim key the leased body declares, verbatim through
       * `busBodyClaimKeys` — a `work.post` body's `claimKeys` list or a
       * `work.claim`/`work.release`/`work.result` body's own `claimKey`;
       * the set a `--key` claims filter matches against. Absent when the
       * body declares none. */
      claimKeys?: string[];
      /** The leased body's own `work.post` `repo` slug verbatim — the same
       * kind-scoped `busBodyRepo` field every bus read's `--repo` matches
       * alongside the body's declared claim keys; absent when the body is
       * not a `work.post` or carries no repo, so it never proves a repo
       * scope on its own — claim-scoped bodies name their repo through
       * `claimKeys` instead. */
      repo?: string;
      /** Journal pin state: `true` when a claims-journal row backs this exact
       * receipt triple, `false` when the journal read cleanly but holds no row
       * for this claim (coordination/journal drift — resolved by bare id),
       * `null` when the journal could not be read and pinning is unknown. */
      pinned: boolean | null }
  | { status: 'not-found'; id: string }
  | { status: 'unavailable' | 'retryable' | 'invalid'; id: string };

/** A live coordination claim plus, on `origin:'message'` rows, the message it leases. */
export type BusWorkMineClaim = BusClaimsListClaim & {
  /** Present only on `origin:'message'` claims — a `queue:<envelope-id>` lease
   * covers one retained message; every other origin covers a scope key, not mail. */
  message?: BusWorkMineClaimMessage;
};

export type BusWorkMineClaims =
  | { status: 'ok'; source: 'missing' | 'available'; claims: BusWorkMineClaim[];
      owner: BusClaimsOwnerMatch;
      /** Damaged retained rows the shared bus scan skipped while resolving
       * message leases — present only when at least one `origin:'message'`
       * claim ran the resolution over a readable scan, so a `not-found`
       * verdict never passes off partial coverage as proven; absent when no
       * scan backed the resolution or the store was unreadable (coverage
       * unknown, never a verified zero). */
      skipped?: number }
  | { status: 'unavailable' };

/** One claim-store drift row naming this agent, tagged with the comparison
 * that produced it — the per-agent slice of the `fleet.claim-drift.v1`
 * verdict `agents bus status`, `phm fleet claim-drift` and the unified
 * inbox's `claim-drift` source report fleet-wide. */
export type BusWorkMineClaimDriftItem = ClaimDriftRow & {
  /** Which side of the comparison the row came from. */
  kind: 'bus-only' | 'coordination-only' | 'owner-mismatch';
  /** The heal surface that acts on this drift row — `'claim-drift-resolve'`
   * (`phm fleet claim-drift --resolve`), the batch verb that releases every
   * reported row — present on every listed item; the field names the verb,
   * never a grant. */
  act?: BusWorkMineActVerb;
};

/**
 * The `claimDrift` digest section: this agent's slice of the claim-store
 * drift verdict — the disagreement `mutateBusWorkClaim`'s dual write can
 * leave between the bus claims journal and the coordination table (a
 * crash or settle failure between the two writes). `claims` lists only
 * what the coordination table records, so a bus-only lease the agent
 * holds — invisible to the overlap check and to every other section —
 * and a coordination-only or owner-mismatch lease naming it surface here
 * instead of waiting for the lease to lapse. `state` is the agent-slice
 * verdict at the digest's frozen instant: UNKNOWN when either claim store
 * could not be read (`missing` names the sources, and the row arrays are
 * empty by construction then — `total` is null, never a verified zero),
 * DRIFT when a drift row names this agent under any of its labels,
 * VERIFIED when none does — it says nothing about leases other agents
 * hold; the fleet-wide verdict stays `phm fleet claim-drift`'s. Owner
 * matching is the same identity-aware rule `claims` applies: a resolved
 * ref matches every label of that identity, an unresolvable ref or
 * unreadable registry keeps exact-label matching. `total` counts every
 * drift row naming the agent before the display cap; `items` shows up to
 * `WORK_MINE_CLAIM_DRIFT_MAX` in verdict order (bus-only, then
 * coordination-only, then owner-mismatch) and `truncated` is definitive.
 * `--id` keeps only rows whose envelope id matches — the same exact-id
 * rule every bus `--id` read applies, `state`/`total` re-derived over the
 * filtered slice. Every other filter leaves the section whole — `--job`
 * included: a drift row's remaining fields are claim coordinates and
 * owner labels carrying no job citation, band, room, sender, wire-body
 * citation, body kind, result or thread label the digest could prove
 * (the unified inbox's `claim-drift` source applies the same `--job`
 * rule), and narrowing the items under `--job` would report a
 * job-scoped VERIFIED the stores never proved — the same "unknown stays
 * unfiltered" rule `channels` follows.
 */
export type BusWorkMineClaimDrift =
  | { status: 'ok'; asOf: string;
      /** Per-store read state; 'unavailable' on either side degrades the verdict to UNKNOWN. */
      bus: ClaimDriftSource; coordination: ClaimDriftSource;
      state: ClaimDriftState;
      /** Sources that read 'unavailable' — empty unless state is UNKNOWN. */
      missing: string[];
      /** Drift rows naming this agent — null when the comparison could not run. */
      total: number | null;
      items: BusWorkMineClaimDriftItem[];
      truncated: boolean }
  | { status: 'unavailable' };

/**
 * The `workClaims` digest section: this agent's expired-unsettled rows of
 * the durable per-envelope work-claim journal - claims whose lease lapsed
 * without `complete`/`release`, which the live-only `claims` section can
 * no longer show. The same `listBusWorkClaims({state:'expired', owner})`
 * read `agents bus work claims` serves, at the digest's frozen instant.
 * Every filter the journal read proves natively forwards (`job`, `key`,
 * `bodyKind`, `from`/`excludeFrom`, `channel`, `topic`, `priority`,
 * `since`/`before` on the claimed envelope's `receivedAt`, `contains`,
 * `id`, `with`); `result`, `thread`, `inReplyTo` and `diverged` leave it
 * whole - the read does not resolve those fields (unknown stays unfiltered).
 */
export type BusWorkMineWorkClaims =
  | { status: 'ok'; source: 'missing' | 'available';
      claims: BusWorkClaimRow[];
      /** Rows the filters kept before the display cap. */
      matched: number;
      truncated: boolean;
      owner: BusWorkClaimsOwnerMatch;
      messageSkipped?: number }
  | { status: 'unavailable' };

export type BusWorkMineJobs =
  | { status: 'ok'; holds: BusWorkMineHoldCoverage; open: number; receipts: number;
      truncated: boolean; jobs: BusWorkMineJob[];
      /** Damaged retained rows the feed's tolerant scan skipped while projecting —
       * the same coverage qualifier the work-feed read reports, so a partial
       * feed never passes as a complete jobs view. */
      skipped: number }
  | { status: 'refused'; reason: Extract<BusWorkFeedReadResult, { status: 'refused' }>['reason'];
      receipts: number; receipt?: Extract<BusWorkFeedReadResult, { status: 'refused' }>['receipt'];
      /** The same damaged-row coverage the ok variant reports — the scan ran before the projection refused. */
      skipped: number }
  | { status: 'unavailable' | 'retryable' | 'invalid' };

/** An announced feed job plus the live claim coverage of its declared keys. */
export interface BusWorkMineAnnouncedJob extends BusWorkFeedJob {
  /** true: a declared key has a shown live hold; false: complete coverage proves none is held, or the job declares no keys a hold could cover; null: coverage cannot prove either way. */
  held: boolean | null;
  /** Declared keys with at least one shown live hold — a lower bound under truncated coverage; null when the hold set itself is unknown. */
  heldKeys: string[] | null;
  /** Declared keys with no shown live hold — proven only under complete coverage; null otherwise. */
  freeKeys: string[] | null;
  /** The shown live holds on this job's declared keys — who holds each blocked
   * key and until when, so the announcer can tell a live worker from a stale
   * lease without a `claim list --jobs` read. Null when hold coverage is
   * `unknown`; under `truncated` the list is the shown lower bound. */
  holders: BusWorkMineJobHold[] | null;
  /** Present only when the job's newest retained `work.result` citation reports a terminal outcome (`complete`/`failed`) newer than the job's last status move while the job still reads non-terminal — the same `busWorkJobDivergedResult` verdict the jobs section marks, so the announcer sees which of its live announcements await the status reconciliation only it can post. Absent otherwise — never a `false` passed off as a verdict. */
  diverged?: true;
}

/** The feed jobs the agent announced that have not reached a terminal state. */
export type BusWorkMineAnnounced =
  | { status: 'ok'; matched: number; items: BusWorkMineAnnouncedJob[];
      /** True only when live announced jobs remain beyond the shown page. */
      truncated: boolean;
      /** Damaged retained rows the feed's tolerant scan skipped while projecting —
       * the same coverage qualifier the work-feed read reports, so a partial
       * feed never passes as a complete announced view. */
      skipped: number }
  | { status: 'refused'; reason: Extract<BusWorkFeedReadResult, { status: 'refused' }>['reason'];
      receipts: number; receipt?: Extract<BusWorkFeedReadResult, { status: 'refused' }>['receipt'];
      /** The same damaged-row coverage the ok variant reports — the scan ran before the projection refused. */
      skipped: number }
  | { status: 'unavailable' | 'retryable' | 'invalid' };

/**
 * One durable work-status registry row this agent announced that the live
 * feed no longer shows — the announced side's answer to "where does my work
 * stand" after the `work.post`/`work.status` receipts roll off. The registry
 * keeps the last accepted status per job until store-pressure eviction, so
 * a job the feed forgot can still read `running`, `blocked` or `failed` —
 * states only the announcer may move — and an open `queued`/`rescheduled`
 * row can still be claimed through `claim acquire --key`, which needs no
 * feed job. Every field is structured store data: the row carries no title,
 * priority, recipient, deadline or envelope citation, so none is invented.
 */
export interface BusWorkMineStatus {
  /** The job id the registry row records — `agents bus work statuses --job <jobId>` reads it. */
  jobId: string;
  /** The last recorded status — a `WORK_STATUSES` member the store proved on read. */
  status: string;
  /** Epoch-ms stamp of the last recorded status write. */
  updatedAt: number;
  /** Announcer routing label the row records — one of the agent's own matched labels. */
  owner: string;
  provider: string;
  repo: string;
  /** The job's declared claim keys — at most the schema's 16. */
  claimKeys: string[];
  /** True when a declared key has a live coordination hold; false when none does. Hold coverage is always complete here — a statuses row exists only when the coordination read is 'available', which lists every claim row — so the tri-state the feed sections report never applies. */
  held: boolean;
  /** Declared keys with at least one live hold, in declaration order. */
  heldKeys: string[];
  /** Declared keys with no live hold — provably free for `claim acquire --key`, in declaration order. */
  freeKeys: string[];
  /** The live holds on this row's declared keys — who holds each blocked key and until when, capped at `WORK_MINE_STATUS_HOLDERS_MAX` per row; `holdersTruncated` marks a cut. Never carries fencing tokens or lease source ids. */
  holders: BusWorkMineJobHold[];
  /** True only when live holds beyond the shown per-row cap exist. */
  holdersTruncated: boolean;
  /** Present only when the read joined retained `work.result` citations (`--result`/`--diverged`) and the job has one: the newest result report in cursor order — the same citation `agents bus work statuses --result` annotates, evidence only that never moved the row's status. */
  result?: WorkFeedResultCitation;
  /** Present only when the citation join ran and the `busWorkDivergedResult` verdict holds: the newest terminal result is newer than the row's last status move while the row still reads non-terminal — the `work statuses --diverged` marker applied to the digest. */
  diverged?: true;
}

/**
 * The `statuses` digest section: this agent's slice of the durable
 * per-job work-status registry (`agents bus work statuses`, the
 * coordination `statuses` table `setWorkStatus` upserts on every accepted
 * `work.status`) restricted to rows the live feed no longer projects —
 * the complement `announced` cannot see once the announcement's retained
 * receipts expire or are skipped as damaged while the registry row
 * survives. `matched` counts every row the agent's labels announced under
 * the jobs section's owner matcher that has not reached `done` or
 * `terminated` (the same non-terminal set `announced` keeps — `failed`
 * stays because only the announcer may move it), newest `updatedAt`
 * first, before the display cap; `truncated` is definitive. A row whose
 * job the feed still shows is left to `announced` — the live projection
 * is authoritative — and a non-ok feed cannot prove coverage, so no job
 * id is excluded then and every owned non-terminal row lists rather than
 * none (the feed sections report their own state beside it). `source`
 * keeps the store honest: `missing` is a verified-empty registry and
 * `unavailable` means the rows are unknown, not absent — the section
 * collapses to `{status:'unavailable'}` then. `--job` keeps one exact
 * job id, `--contains` searches the same fields `work statuses
 * --contains` does (job id, owner, provider, repo, status, claim keys),
 * `--since`/`--before` bound `updatedAt` and `--from`/`--exclude-from`
 * apply the announced section's announcer-as-sender owner rule.
 * `--result`/`--diverged` join the same retained `work.result`
 * citations `agents bus work statuses --result`/`--diverged` answers
 * from — one `busWorkResultCitationIndex` over the digest's own
 * tolerant bus scan, the newest schema-valid result per job id — so
 * "which feed-forgotten jobs reported an outcome, or reported a
 * terminal one the announcer never reconciled" is one filtered digest
 * instead of a `work statuses` pass beside it. The join is lazy like
 * the standalone read's: it runs only when either filter is given,
 * an unreadable scan reports the section `unavailable` (the filtered
 * question is unproven, never silently ignored), a verified-missing
 * store leaves an honest empty match, and `results` carries the
 * scan's `skipped` coverage so a partial read's verdicts stay a
 * proven floor. Shown rows then annotate `result`/`diverged` exactly
 * like the registry read's rows. Every other filter leaves the
 * section whole — the row carries no priority, recipient, wire-body
 * citation, body kind or thread label the digest could prove (the
 * same "unknown stays unfiltered" rule `claimDrift` and `channels`
 * follow).
 */
export type BusWorkMineStatuses =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      items: BusWorkMineStatus[]; truncated: boolean;
      /** Present only when `result`/`diverged` was given: the retained-envelope citation join's coverage — `source` is the bus scan's own store state and `skipped` the damaged retained rows it dropped, so a partial scan's outcome verdicts are a proven floor the count qualifies, the same qualifier `agents bus work statuses` reports. */
      results?: { source: 'missing' | 'available'; skipped: number } }
  | { status: 'unavailable' };

export type BusWorkMineWakes =
  | { status: 'ok'; agent: string;
      /** Same scope `readAgentWakes` reports: 'identity' for a registered ref, 'label' for the literal-`to` fallback. */
      scope: 'identity' | 'label';
      wakes: AgentWakeRow[];
      /** Every wake hint the bounded queue tail matched for the agent before its row cap; `wakes` shows only the newest digest cap. */
      matched: number;
      /** The queue tail or a row cap cut matches beyond `wakes` — matched is then a lower bound, never proven total. */
      truncated: boolean;
      /** Damaged wake-queue rows the tail read skipped — the same coverage qualifier `agents bus wakes` reports, so a partial hint page never passes as complete. */
      skipped?: number }
  | { status: 'unknown-agent' | 'unavailable' | 'invalid'; reason: string };

/** One mail row addressed to the agent, summarized the way the inbox frame reads it. */
export interface BusWorkMineInboxMessage {
  cursor: number;
  /** Envelope id — the handle the message-id claim verbs take. */
  id: string;
  ts: string;
  priority: BusPriority;
  kind: InboxKind;
  /** Channel name for channel posts; null otherwise. */
  channel: string | null;
  /** Raw sender routing label; `fromAgent` is its resolved handle or null. */
  from: string;
  fromAgent: string | null;
  /** Scrubbed, single-line body summary, clipped to the digest bound. */
  summary: string;
  /** Same tri-state hold evidence `agents bus inbox` reports, present only on
   * claimable work and worker-handoff mail: true/false when provable, null
   * when a hold store cannot be read — never a guess; absent on other mail. */
  held?: boolean | null;
  /** Owner label of the blocking claim when held and known; null otherwise. */
  holder?: string | null;
  /** Mail whose body declares a `jobId` (`work.post`, `work.status`,
   * `work.result` or `wake`) only: the live feed state of the job the body
   * cites — the same `BusEnvelopeLookupJob` `agents bus show` resolves,
   * read once per inbox page; absent on every other body kind. */
  job?: BusEnvelopeLookupJob;
  /** The verb surface that acts on this mail — `'claim-message'` on
   * claimable work whose `held` is provably `false` (the same rule the
   * `next` section applies) and `'handoff-receive'` on every worker-handoff
   * body (receiving never consults the hold evidence, the same rule the
   * `handoffs` section applies — the answered-pending verdict stays with
   * that section, which alone runs the reply-citation check); absent on
   * every other body kind and on held or unknown-coverage claimable mail,
   * never a hint passed off as free. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineInbox =
  | { status: 'ok'; agent: string; messages: BusWorkMineInboxMessage[];
      /** Resume cursor for `agents bus inbox --after`; covers every scanned row. */
      nextCursor: number;
      /** Every pending mail row the inbox match rules accept across the
       * retained store; `messages` shows only the oldest cap. */
      matched: number;
      /** True only when mail beyond the shown page provably exists. */
      truncated: boolean;
      /** Damaged retained rows the inbox scan skipped while reading — the
       * same coverage qualifier `agents bus inbox` reports, so a partial
       * pending-mail page never passes as complete. */
      skipped?: number }
  | { status: 'unknown-agent' | 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One pending legacy `phm bus` mailbox message addressed to any of the agent's labels. */
export interface BusWorkMineMailboxMessage {
  /** Envelope id — the handle `phm bus ack <id> --to <to>` takes. */
  id: string;
  /** The agent label the mail is addressed to — pass it verbatim as `--to` to `phm bus inbox`/`ack`. */
  to: string;
  /** Raw sender routing label. */
  from: string;
  priority: BusPriority;
  /** ISO of the store acceptance time. */
  ts: string;
  /** ISO expiry (acceptance plus TTL); every listed row is unexpired at the frozen instant. */
  expiresAt: string;
  /** Scrubbed, single-line body summary, clipped to the digest bound. */
  summary: string;
  /** The ack surface that clears this message — `'mailbox-ack'`
   * (`phm bus ack <id> --to <to>`, the item's own `id`/`to` fields carry
   * the arguments) — present on every listed message; the field names the
   * verb, never a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineMailbox =
  | { status: 'ok'; agent: string; messages: BusWorkMineMailboxMessage[];
      /** Every pending legacy-mail row across the agent's labels before the display cap. */
      matched: number;
      /** True only when pending rows remain beyond the shown page. */
      truncated: boolean }
  | { status: 'unavailable'; reason: string };

/** One unacknowledged shared task board delivery addressed to the agent. */
export interface BusWorkMineBoardDelivery {
  /** Delivery id — `phm bus thread ack <threadId> <id>` takes it verbatim. */
  id: string;
  threadId: string;
  /** Raw sender peer label. */
  sender: string;
  /** Raw recipient peer label — one of the agent's board labels. */
  recipient: string;
  /** ISO of the delivery record's creation time. */
  createdAt: string;
  /** Scrubbed, single-line post text, clipped to the digest bound. */
  summary: string;
  /** The ack surface that clears this delivery — `'board-delivery-ack'`
   * (`phm bus thread ack <threadId> <id>`, the item's own `threadId`/`id`
   * fields carry the arguments) — present on every listed delivery; the
   * field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

/** One shared task board task on a thread the agent belongs to. */
export interface BusWorkMineBoardTask {
  id: string;
  threadId: string;
  /** Fleet queue item id the task coordinates. */
  itemId: string;
  /** Scrubbed, single-line task title, clipped to the digest bound. */
  title: string;
  /** Board state still records a claim ref; it may be live, expired, or superseded. */
  claimed: boolean;
  /** Observed fleet-queue hold state; 'unknown' whenever the queue cannot be read — never 'open' by default. */
  hold: BusBoardTaskHold;
  /** Live queue holder when `hold` is 'held': peer label and lease expiry only, never capability material. */
  owner: { peerId: string; leaseUntil: number } | null;
  /** The claim surface that acts on this task — `'board-task-claim'`
   * (`phm bus task claim <id>`) — present only while `hold` is provably
   * `open`, so the field names the verb only where the item's own hold
   * evidence proves the task is unclaimed; `ambiguous`, `unknown` and
   * `held` tasks carry no `act` — the claim path's fences decide those
   * and the digest cannot prove the claim lands. */
  act?: BusWorkMineActVerb;
}

/**
 * The shared task board's pending digest (`phm bus board pending`) under
 * every routing label the agent answers to — the one pending-work store the
 * unified bus never carried. `peers` names the queried labels the board
 * actually knows (each a member of at least one thread), so an agent that
 * never joined the board reads verified-empty rather than mistaking "not a
 * peer" for "nothing pending". `threads` keeps the board's own joined-thread
 * rollups; deliveries and tasks carry the board's 50-item caps with `matched`
 * the true totals and `truncated` definitive.
 */
export type BusWorkMineBoard =
  | { status: 'ok'; peers: string[];
      /** 'unreadable' means the shared queue could not be inspected; every task `hold` is then 'unknown', never 'open'. */
      claims: 'readable' | 'unreadable';
      threads: BusBoardPendingThread[];
      deliveries: { matched: number; items: BusWorkMineBoardDelivery[]; truncated: boolean };
      tasks: { matched: number; items: BusWorkMineBoardTask[]; truncated: boolean } }
  | { status: 'unavailable'; reason: string };

/** One live claimable work envelope addressed to the agent, in `bus next` claim order. */
export interface BusWorkMineNextItem {
  cursor: number;
  /** Envelope id — the handle the message-id claim verbs take. */
  id: string;
  /** Raw `to` routing label the envelope was addressed to — one of the agent's labels or a `group:<channel>:<topic>` address of a channel it belongs to. */
  to: string;
  priority: BusPriority;
  /** ISO receipt time. */
  ts: string;
  /** ISO expiry of the retained envelope; it stops being claimable then. */
  expiresAt: string;
  /** Which claimable body kind this is: legacy `work` or protocol-v1 `task`. */
  kind: 'work' | 'task';
  /** Raw sender routing label; `fromAgent` is its resolved handle or null. */
  from: string;
  fromAgent: string | null;
  /** Scrubbed, single-line body summary, clipped to the digest bound. */
  summary: string;
  /** true: a taken claim row (live lease or completed) or coordination hold provably covers it; false: provably free; null: hold coverage unknown. */
  held: boolean | null;
  /** Owner label of the blocking claim when held and known; null otherwise. */
  holder: string | null;
  /** The verb surface that acts on this envelope — `'claim-message'`
   * (`agents bus claim message acquire --id <id>`, the verb `agents bus
   * work next` wraps atomically) — present only when `held` is provably
   * false, so the field names the verb only where the item's own hold
   * evidence proves the lease can land; absent on held or unknown-coverage
   * envelopes, never a hint passed off as free. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineNext =
  | { status: 'ok';
      /** complete: both claim stores were read, so `held` is provable per item; unknown: a store could not be read. */
      holds: 'complete' | 'unknown';
      /** Every live claimable envelope addressed to the agent, before the display cap. */
      matched: number;
      items: BusWorkMineNextItem[];
      /** True only when matched items remain beyond the shown page. */
      truncated: boolean;
      /** Damaged retained rows the shared bus scan skipped while reading —
       * the same coverage qualifier `agents bus inbox` reports, so a
       * partial pending-work page never passes as complete. */
      skipped: number }
  | { status: 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One live worker-handoff assignment addressed to the agent. */
export interface BusWorkMineHandoff {
  cursor: number;
  /** Envelope id — the handle `fleet handoff-receive --id` and `handoff-reply --id` take. */
  id: string;
  /** Raw `to` routing label — pass it verbatim as `handoff-receive --to`/`handoff-reply --to`; a channel-addressed handoff matches only its literal `group:<channel>:<topic>` label. */
  to: string;
  /** Fleet job id the handoff body carries; the same id its snapshot must name. */
  taskId: string;
  priority: BusPriority;
  /** ISO receipt time. */
  ts: string;
  /** ISO expiry of the retained envelope; it stops being receivable then. */
  expiresAt: string;
  /** Raw sender routing label; `fromAgent` is its resolved handle or null. */
  from: string;
  fromAgent: string | null;
  /** Scrubbed, single-line body summary, clipped to the digest bound. */
  summary: string;
  /** Same tri-state hold rule as `next` items: a taken claim or coordination
   * hold on the envelope is reported, never a guess; receiving a handoff does
   * not check claims, so `held` is evidence, not a gate. */
  held: boolean | null;
  /** Owner label of the blocking claim when held and known; null otherwise. */
  holder: string | null;
  /** The receive surface that acts on this handoff — `'handoff-receive'`
   * (`ashlr fleet handoff-receive --id <id> --to <to>`) — present on every
   * live handoff the section lists, since receiving never consults the hold
   * evidence `held` reports; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineHandoffs =
  | { status: 'ok';
      /** complete: both claim stores were read, so `held` is provable per item; unknown: a store could not be read. */
      holds: 'complete' | 'unknown';
      /** Every live worker-handoff envelope addressed to the agent, before the display cap. */
      matched: number;
      items: BusWorkMineHandoff[];
      /** True only when matched items remain beyond the shown page. */
      truncated: boolean;
      /** Damaged retained rows the shared bus scan skipped while reading —
       * the same coverage qualifier `agents bus inbox` reports. */
      skipped: number }
  | { status: 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One live dead-letter report whose original mail named the agent — as addressee or as sender. */
export interface BusWorkMineDeadLetter {
  cursor: number;
  /** Letter envelope id — the handle `agents bus show <id>` resolves. */
  id: string;
  /** Which side of the lost mail the agent provably was: `addressed` when
   * the original `to` satisfied the pending-address rule `next` claims by,
   * `sent` when the original `from` is one of the agent's labels — the
   * agent's own undelivered send. A report satisfying both (self-mail)
   * reports `addressed`. */
  direction: 'addressed' | 'sent';
  /** Original envelope id the letter's summary names; null when the summary lacks it. */
  originalId: string | null;
  priority: BusPriority;
  /** ISO receipt time of the letter — when the failure was recorded. */
  ts: string;
  /** ISO expiry of the retained letter; it stops listing then. */
  expiresAt: string;
  /** Original recipient routing label — null when the letter's summary
   * lacks it; only a `sent` report can carry a null `to` (the `addressed`
   * match required a provable recipient). */
  to: string | null;
  /** Original sender routing label; null when the letter's summary lacks it. */
  from: string | null;
  /** Resolved handle of that sender; null when unregistered or the registry is unreadable. */
  fromAgent: string | null;
  /** Original transport kind (`task`/`result`/`review`/`status`/`question`), verbatim; null when the summary lacks it. */
  kind: string | null;
  /** Delivery-failure reason (`exhausted`/`expired`/`no-route` or verbatim); null when the summary lacks it. */
  reason: string | null;
  /** Attempt count the letter's summary recorded; null when absent or not an array. */
  attempts: number | null;
  /** True when the letter kept only routing metadata — the original payload was too large to retain. */
  payloadDropped: boolean;
  /** Scrubbed one-line report summary, clipped to the digest bound. */
  summary: string;
}

export type BusWorkMineDeadLetters =
  | { status: 'ok';
      /** Every live dead-letter report naming the agent on the original
       * mail — addressed to it or sent by it — before the display cap. */
      matched: number;
      items: BusWorkMineDeadLetter[];
      /** True only when matched items remain beyond the shown page. */
      truncated: boolean;
      /** Damaged retained rows the shared bus scan skipped while reading —
       * the same coverage qualifier `agents bus inbox` reports. */
      skipped: number }
  | { status: 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One pending context-reply spool record whose reply is addressed to the agent. */
export interface BusWorkMineContextReply {
  /** Reply envelope id — the wire id `agents bus show` resolves once the drain republishes it. */
  id: string;
  priority: BusPriority;
  /** ISO of the record's `preparedAt` — when the reply publication failed and the record was spooled. */
  ts: string;
  /** ISO of `preparedAt + ttl` — the reply's own deadline; the drain refuses it 'expired' past this. */
  expiresAt: string;
  /** Recipient routing label — always one of the agent's addressed-to matches. */
  to: string;
  /** Sender routing label. */
  from: string;
  /** Resolved handle of that sender; null when unregistered or the registry is unreadable. */
  fromAgent: string | null;
  /** The worker's recorded exit code — the reply was spooled after the worker returned. */
  workerExitCode: number;
  /** Scrubbed one-line reply summary, clipped to the digest bound. */
  summary: string;
  /** The republish surface that clears this record — `'context-drain'`
   * (`phm fleet context-drain --json --apply`; the dry-run `--json`
   * previews the same sweep) — present on every listed record; the drain
   * is a batch verb over the spool, so the field names the surface, never
   * a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineContextReplies =
  | { status: 'ok'; source: 'missing' | 'available';
      /** Every pending spooled reply addressed to the agent, before the display cap. */
      matched: number;
      items: BusWorkMineContextReply[];
      /** True when matched items remain beyond the shown page or the bounded spool scan stopped early. */
      truncated: boolean;
      /** Record-pattern files that failed the strict record parse or the deterministic-name binding — corrupt, never deliverable; the same coverage qualifier `skipped` reports for the bus scan. */
      corrupt: number }
  | { status: 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One conversation thread whose latest message still wants this agent's answer. */
export interface BusWorkMineThread {
  /** Conversation key the thread groups under: a declared thread label, `job:<id>` or the root message id. */
  id: string;
  /** Envelope id of the message now waiting — `agents bus show <messageId>` resolves it. */
  messageId: string;
  /** The waiting message's kind: an ask or a handoff. */
  kind: 'ask' | 'handoff';
  /** Who must answer, as the conversation projection names it: the agent's own label or a `group:<channel>:<topic>` address. */
  waitingOn: string;
  /** How long the thread has waited at the frozen read instant, ms. */
  waitingMs: number;
  /** ISO of the waiting (latest) message — the wait's start. */
  lastAt: string;
  messageCount: number;
  /** Sender name of the waiting message, routing prefixes stripped as `agents conversations` shows it. */
  from: string;
  /** Resolved handle of that sender; null when unregistered or the registry is unreadable. */
  fromAgent: string | null;
  /** Scrubbed one-line subject of the waiting message. */
  subject: string;
}

export type BusWorkMineThreads =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      items: BusWorkMineThread[]; truncated: boolean; skipped: number }
  | { status: 'unavailable'; reason: string };

/** One conversation thread whose latest message the agent sent and which still waits on another party's reply. */
export interface BusWorkMineAwaitingItem {
  /** Conversation key the thread groups under: a declared thread label, `job:<id>` or the root message id. */
  id: string;
  /** Envelope id of the agent's waiting (latest) message — `agents bus show <messageId>` resolves it. */
  messageId: string;
  /** The waiting message's kind: an ask or a handoff. */
  kind: 'ask' | 'handoff';
  /** Who owes the reply, as the conversation projection names it: the recipient label of the agent's waiting message — an agent label, a topic or a `group:<channel>:<topic>` address. */
  waitingOn: string;
  /** Resolved handle of the party owing the reply; null when the label names no registered identity — a topic or channel address — or the registry is unreadable. */
  waitingOnAgent: string | null;
  /** How long the thread has waited at the frozen read instant, ms. */
  waitingMs: number;
  /** ISO of the waiting (latest) message — the wait's start. */
  lastAt: string;
  messageCount: number;
  /** Sender name of the waiting message — the agent's own label, as the projection shows it. */
  from: string;
  /** Resolved handle of that sender; null when unregistered or the registry is unreadable. */
  fromAgent: string | null;
  /** Scrubbed one-line subject of the waiting message. */
  subject: string;
}

export type BusWorkMineAwaiting =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      items: BusWorkMineAwaitingItem[]; truncated: boolean; skipped: number }
  | { status: 'unavailable'; reason: string };

/** One conversation thread in a blocked state the agent is a party to. */
export interface BusWorkMineBlockedItem {
  /** Conversation key the thread groups under: a declared thread label, `job:<id>` or the root message id. */
  id: string;
  /** Envelope id of the latest message — the block report `agents bus show` resolves. */
  messageId: string;
  /** The latest message's kind as the conversation projection classifies it. */
  kind: AgentMessageKind;
  /** Sender name of the latest message, routing prefixes stripped as `agents conversations` shows it. */
  from: string;
  /** Resolved handle of that sender; null when unregistered or the registry is unreadable. */
  fromAgent: string | null;
  /** Recipient name of the latest message — who the block report was addressed to. */
  to: string;
  /** ISO of the latest message — when the thread entered or last moved in its blocked state. */
  lastAt: string;
  /** How long the thread has stood blocked at the frozen read instant, ms. */
  blockedMs: number;
  messageCount: number;
  /** Scrubbed one-line subject of the latest message. */
  subject: string;
}

export type BusWorkMineBlocked =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      items: BusWorkMineBlockedItem[]; truncated: boolean; skipped: number }
  | { status: 'unavailable'; reason: string };

/** One pending seat handoff record — work a draining or idle-with-work seat still holds. */
export interface BusWorkMineSeatHandoff {
  /** Deterministic record id the `phm bots handoff --seat <id> --apply` journal dedupes on. */
  handoffId: string;
  /** The held work: a live coordination claim key or a fenced node job id. */
  work: { kind: 'node-job' | 'bus-claim'; ref: string };
  /** Branch the held claim row carried; null when it named none. */
  branch: string | null;
  /** Pull request a `pr:` claim key names; null otherwise. */
  pr: string | null;
  /** The drain surface that acts on this record — `'seat-handoff-apply'`
   * (`phm bots handoffs --apply`, or `phm bots handoff --seat <seatId>
   * --apply` per seat) — present on every pending record the section
   * lists; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

/** One bot seat the agent denotes that still has pending (unjournaled) handoff work. */
export interface BusWorkMineSeat {
  /** Seat config id — the `--seat` handle the handoff verbs take. */
  seatId: string;
  /** The bus routing label the seat's claims and messages answer to. */
  participantId: string;
  /** Projected lifecycle state at the read instant — the same state `phm bots handoffs` reports. */
  state: SeatState['state'];
  /** Pending handoff records in plan order. */
  handoffs: BusWorkMineSeatHandoff[];
}

export type BusWorkMineSeats =
  | { status: 'ok'; matched: number; seats: BusWorkMineSeat[]; truncated: boolean;
      /** The seat-handoff notice debt `readSeatHandoffNotices` projects — journaled
       * records whose bus or owner notice never confirmed. Absent only when the
       * caller shaped the section from a bare plan without reading the ledger. */
      notices?: BusWorkMineSeatNotices }
  | { status: 'unavailable'; reason: string;
      /** The notice-debt read is independent of the plan: a plan failure still
       * attaches the proven debt (or its own read state) so a corrupt roster
       * never hides owed notices — the same degraded-floor rule the unified
       * inbox's seats source applies. */
      notices?: BusWorkMineSeatNotices };

/** One journaled seat handoff whose bus or owner notice never reached a
 * confirmed receipt — the debt `applySeatHandoff` retries on its next
 * apply, whatever the seat's work-handoff eligibility. `handoffId` is both
 * the journal dedupe id and the bus
 * notice's envelope id when it posted, so `--id` can match it exactly. */
export interface BusWorkMineSeatNotice {
  /** Journal dedupe id and the bus notice envelope id when posted. */
  handoffId: string;
  /** Seat config id the journaled record belongs to. */
  seatId: string;
  /** The bus routing label the seat denotes — null when the seat left the
   * roster and no participant label is provable. */
  participantId: string | null;
  /** Projected lifecycle state of the seat at the plan read instant; null
   * when the seat is no longer on the roster. */
  state: SeatState['state'] | null;
  /** The held work the journaled record cites. */
  work: { kind: 'node-job' | 'bus-claim'; ref: string };
  /** Channels still owed a confirmed notice — 'bus', 'owner' or both. */
  owed: readonly ('bus' | 'owner')[];
  /** The recorded receipt status per channel; absent when the channel was
   * never attempted or its receipt is not a clean bounded status string. */
  bus?: string;
  owner?: string;
  /** The journaled record's creation stamp; null when it carried none. */
  createdAt: string | null;
  /** The drain surface that retries this owed notice — `'seat-handoff-apply'`
   * (`phm bots handoffs --apply`, or `phm bots handoff --seat <seatId>
   * --apply` per seat) — present on every notice the section lists; the
   * field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

/** The notice-debt sub-read inside `seats` — the same
 * `readSeatHandoffNotices` ledger the unified inbox's seats source lists
 * fleet-wide, narrowed to seats the agent denotes. `skipped` is the
 * verified damaged-record count; `matched` recounts after the section's
 * job/contains/time/id filters, so every count stays the filtered total. */
export type BusWorkMineSeatNotices =
  | { status: 'ok'; source: 'ok' | 'missing'; matched: number;
      notices: BusWorkMineSeatNotice[]; truncated: boolean; skipped: number }
  | { status: 'unavailable' };

/** One fleet-forum post still owed an outcome that denotes the agent — an
 * open/overdue commitment it owns, an open proposal it authored, a
 * review-request naming it `reviewer` that no later agent post in the
 * thread has answered, or a post whose body `@`-mentions it that no later
 * agent post in the thread has answered. Every stored field is re-checked
 * before it reaches the digest: the forum store validates only the document
 * shell, so a post is data, never a trusted shape. */
export interface BusWorkMineForumItem {
  /** Forum post id — the `--id`/`--done` argument the forum verbs take. */
  postId: string;
  /** Forum thread the post sits in — the `phm forum read --thread` argument. */
  threadId: string;
  /** Forum channel id — the board's own namespace, never a bus channel name. */
  channelId: string;
  kind: 'commitment' | 'proposal' | 'review-request' | 'mention';
  /** Scrubbed one-line display text: the commitment summary, proposal title, review-request subject or mention body excerpt. */
  text: string;
  /** Forum author id of the post. */
  authorId: string;
  /** Commitment payload owner — absent on proposals, review-requests and mentions. */
  owner?: string;
  /** Commitment deadline text as stored; absent when the payload names none — commitments only. */
  deadline?: string;
  /** Commitment lifecycle at read time — `open` or `overdue`; absent on proposals, review-requests and mentions. */
  status?: 'open' | 'overdue';
  /** Proposal decision — always `open` on a pending proposal; absent on commitments, review-requests and mentions. */
  decision?: 'open';
  /** Job citations the commitment payload carries (`jobId`, `reassignedJobId`) — the `--job` filter's match field. Empty on proposals, review-requests and mentions, which carry no job citation. */
  jobIds: string[];
  /** Post creation instant as stored, ISO — the `--since`/`--before` match field. */
  createdAt: string;
  /** The forum outcome that acts on this post — `'forum-commitment-done'`
   * (`phm forum commitments --done --id <postId> --author <authorId>`) on a
   * commitment, `'forum-reply'` (`phm forum reply`, the same-thread post
   * that answers a review request or replies to a mention) on a
   * review-request or mention — present on every item the section lists
   * EXCEPT a proposal: an open proposal is the agent's own post awaiting
   * the board's decision, its `decision` field immutable once written and
   * no agent-run verb flipping it, so it carries no `act` rather than
   * name a reply that cannot settle it. The field names the surface,
   * never a grant. */
  act?: BusWorkMineActVerb;
}

export type BusWorkMineForum =
  | { status: 'ok'; matched: number; items: BusWorkMineForumItem[]; truncated: boolean; skipped: number }
  | { status: 'unavailable'; reason: string };

/** One registry channel the agent belongs to — membership says who may post, never presence or authority. */
export interface BusWorkMineChannel {
  name: string;
  /** Registered member count; the digest carries no member list — `agents bus channel list` does. */
  memberCount: number;
}

/**
 * The registry channels the agent belongs to — the routing context behind
 * every `group:<channel>:<topic>` item the other sections match. `source`
 * follows the registry read: `missing` is a verified-empty membership (the
 * agent provably belongs to no channel), `available` lists real memberships;
 * an unreadable registry is `unavailable`, never an empty list. An agent ref
 * that resolves to no identity has no handle and so provably belongs to no
 * channel — `channels` is then empty, not unknown.
 */
export type BusWorkMineChannels =
  | { status: 'ok'; source: 'missing' | 'available'; channels: BusWorkMineChannel[] }
  | { status: 'unavailable'; reason: string };

/**
 * The outbound send-gate verdict — the same `LocalWriteGateProbe`
 * `probeLocalWriteGate` composes for `agents bus status`'s `sendGate`
 * section, so the digest and the health probe can never disagree on
 * whether bus writes are being refused. `state` is 'open' (neither the
 * kill-switch sentinel nor the comms pause flag blocks), 'blocked' (at
 * least one provably refuses) or 'unknown' (no gate provably blocks but
 * a source could not be inspected — the send path fails closed on both,
 * so unknown is never open). Fleet-wide context like `channels`, not
 * pending work: every filter leaves the section whole.
 */
export type BusWorkMineSendGate = LocalWriteGateProbe;

/** One org.membership bus event the org-plane ledger recorded but `phm fleet org-sync --apply` has not yet confirmed posted — the same stable envelope id the apply pass would post and dedupe on. */
export interface BusWorkMineOrgOutboxEvent {
  /** Stable bus envelope id (`org-<storeId>-<revision>-<roleId>`) the apply pass dedupes on. */
  id: string;
  /** Ledger revision the event belongs to (contiguous, 1-based). */
  revision: number;
  /** Org role id the membership event covers. */
  roleId: string;
  /** The role's bus-facing tier (`LEADER`/`ORCHESTRATOR`/`WORKER_SESSION`). */
  tier: string;
  /** The role status the event would post — `edit.after?.status ?? 'retired'`, the same rule the apply pass's `envelopes` applies. */
  status: string;
  /** The proposing actor recorded on the ledger entry. */
  actor: string;
  /** ISO time the ledger entry was applied — the timestamp `since`/`before` bound. */
  at: string;
  /** The drain surface that posts this pending delivery — `'org-sync-apply'`
   * (`phm fleet org-sync --apply`) — present on every event the section
   * lists; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

/**
 * The org-plane outbox's pending deliveries — the `org.membership` bus
 * events `readAgentPlane`'s ledger still marks `busDelivered:false`, the
 * same set `previewOrgOutbox` would replay and the unified inbox's
 * `org-outbox` source itemizes, folded into the digest so an agent
 * polling `work mine` sees org staffing changes owed to the bus beside
 * its other pending work instead of behind `phm fleet org-board` or the
 * inbox. `source` follows the store read: `missing` is a verified-absent
 * `org/agents.json`, `available` lists real undelivered events in ledger
 * replay order (the order `org-sync --apply` posts them); an absent-
 * looking but unsafe, oversized, secret-shaped, schema-invalid,
 * chart-invalid, non-contiguous-ledger or otherwise refused store — and
 * an undelivered edit that names no role the apply pass could form an
 * event from — reports `unavailable`, never an empty backlog passed off
 * as fact. `matched` is the filtered total of pending events; `events`
 * shows the first `WORK_MINE_ORG_OUTBOX_MAX` in replay order and
 * `truncated` is definitive. `options.job` empties the section — an
 * org.membership event carries no job citation the digest could prove;
 * `id` keeps only the event whose stable envelope id matches, `contains`
 * matches the event's scrubbed role/tier/status/actor/id text, and
 * `since`/`before` bound the ledger entry's `at` on the same
 * `[since, before)` window every bus read applies; every other filter
 * leaves the section whole, the same "unknown stays unfiltered" rule
 * `channels`/`sendGate` follow — an org event is not yet a posted bus
 * envelope, so it carries no band, room, sender label, body kind,
 * result or thread the digest could prove.
 */
export type BusWorkMineOrgOutbox =
  | { status: 'ok'; source: 'missing' | 'available';
      matched: number; events: BusWorkMineOrgOutboxEvent[]; truncated: boolean }
  | { status: 'unavailable'; reason: string };

/**
 * The dispatch→bus mirror's lag verdict — the same `BusMirrorLagProbe`
 * `agents bus status`'s `busMirror` section serves through the shared
 * `probeBusMirrorLagSync` read, so the digest, the health probe and the
 * unified inbox's `bus-mirror` source can never disagree on whether
 * launches, publishes, lane holds, incidents and inbox arrivals are
 * reaching the bus. The mirror only runs inside the verse server's bus
 * API and its run state is in-process — until this section existed, a
 * stopped server, a crashed loop or a host that never armed it left
 * recent dispatch events silently absent from every bus read the agent
 * polls, with the lag visible only behind `agents bus status` or the
 * unified inbox. `state` is 'ok' with `pending`/`stale` counts of feed
 * events the persisted cursor has not covered inside the scanned window
 * (`stale` the subset whose timestamp proves them older than the stale
 * bound — the debt a live mirror would already have cleared), 'missing'
 * on a verified feed with no complete dispatch events (real zeros —
 * nothing to mirror, and the cursor was never evaluated) or
 * 'unavailable' when the feed or its coverage cannot be proven (every
 * count null, never a guessed 0). `cursor` reports the cursor file's own
 * `present`/`missing`/`unreadable` state, `pendingSince` the oldest
 * pending event's proven instant (null when none parses), and
 * `omitted`/`windowed` the feed's coverage qualifiers (null when
 * unobserved). Counts and cursor state only — never event text, job
 * ids, envelope ids or bodies. Fleet-wide bus-health context like
 * `sendGate`, not pending work: every filter leaves the section whole.
 */
export type BusWorkMineBusMirror = BusMirrorLagProbe;

/** One open session-handoff checkpoint — a job whose latest checkpoint still awaits resume or failover. */
export interface BusWorkMineSession {
  /** Job id the journal belongs to — the `phm checkpoint handoff show|plan|failover` argument the request names. */
  job: string;
  /** Attempt label the journal's revisions share. */
  attempt: string;
  /** Latest checkpoint revision number. */
  revision: number;
  /** ISO time the latest revision recorded — the timestamp `since`/`before` bound. */
  at: string;
  /** Lane label the checkpointing run reported. */
  lane: string;
  /** Model label the checkpointing run reported. */
  model: string;
  /** Minimum tier a resuming executor must satisfy — the checkpoint draft's declared floor. */
  minTier: SessionHandoffListEntry['minTier'];
  /** owner/name repo slug the checkpoint covers. */
  repo: string;
  /** Latest signal kind — anything but 'completed' leaves the journal open. */
  signal: SessionHandoffListEntry['signal']['kind'];
  /** The same `handoffPressure` verdict `planSessionFailover` applies — true means the checkpoint asks for failover now. */
  pressure: boolean;
  /** Capability labels the checkpoint declares a resumer must satisfy. */
  needs: string[];
  /** repoState.head the checkpoint recorded — the commit the work stood at. */
  head: string;
  /** ISO bound: `planSessionResume` refuses checkpoints older than 24h, so resume work expires here. */
  resumeBy: string;
  /** The planning surface that acts on this checkpoint —
   * `'session-handoff-failover'` (`phm checkpoint handoff failover
   * <request.json>`) when `pressure` is true, `'session-handoff-plan'`
   * (`phm checkpoint handoff plan <request.json>`) otherwise — present on
   * every open checkpoint the section lists; the field names the verb,
   * never a grant. */
  act?: BusWorkMineActVerb;
}

/**
 * The fleet's open session-handoff checkpoints — the same
 * `listSessionHandoffs` read `phm checkpoint handoff list`,
 * `fleet_session_handoffs` and the bus status probe serve, folded into the
 * digest so a polling agent sees checkpointed work beside feed jobs and
 * seat handoffs instead of behind a third command. `source` follows the
 * store read: `missing` is a verified-absent handoffs directory,
 * `available` lists real journals; an uninspectable or unsafe store is
 * `unavailable`, never an empty list. `matched` is the filtered total of
 * open checkpoints; `sessions` shows the newest `WORK_MINE_SESSIONS_MAX`
 * in the store's newest-first order and `truncated` marks both the row
 * cap and the scan's own journal bound. `unreadable` counts journals that
 * failed the same validation `checkpoint handoff show` applies — the
 * `job` filter still narrows it (the filename proves the id), the other
 * filters cannot — so open work may hide behind the count, never inside a
 * fabricated row.
 */
export type BusWorkMineSessions =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      sessions: BusWorkMineSession[]; truncated: boolean; unreadable: number }
  | { status: 'unavailable'; reason: string };

/** One unsettled `subagent.v1` record — a held child plan `phm subagent spawn --apply` persisted, awaiting the scoped-dispatch path. */
export interface BusWorkMineSubagent {
  /** Record id (`sa-<16 hex>`) — the `phm subagent result <id>` argument. */
  id: string;
  /** Parent session/job label the spawn named — a routing label, never a proven bus identity or job citation. */
  parentId: string;
  /** Depth under the spawn root (1..3). */
  depth: number;
  /** Router tier the child was planned at. */
  tier: SubagentStoreRecord['tier'];
  /** Lane the router picked; null while unrouted. */
  lane: string | null;
  /** Model the router picked; null while unrouted. */
  model: string | null;
  /** Lifecycle state — only the unsettled states (`planned`/`held`/`running`) list. */
  state: SubagentStoreRecord['state'];
  /** ISO plan time — the timestamp `since`/`before` bound. */
  createdAt: string;
  /** Router/scope reason codes recorded at plan time. */
  reasonCodes: string[];
  /** Repo-relative write scope the child may touch. */
  writeScope: string[];
  /** Settlement reference a recorded result carries; null while the record is unsettled. */
  resultRef: string | null;
}

/**
 * The fleet's unsettled subagent records — the held child plans
 * `phm subagent spawn --apply` persists under `~/.ashlr/subagents/` —
 * folded into the digest through the same `readSubagentStoreSource` scan
 * the unified inbox's `subagents` source and `agents bus status`'s
 * `subagents` probe serve, so "what child work is still owed" lists beside
 * feed jobs, session checkpoints and seat handoffs instead of behind
 * `phm subagent list --parent` (which needs the parent id up front) or
 * `phm comms inbox --source subagents` (the owner-facing view). The slice
 * is fleet-wide like `sessions`/`orgOutbox`: `parent_id` is a free-form
 * session-or-job label with no provable join to a bus identity, so no
 * per-agent narrowing is honest — every unsettled record lists and the
 * row's own `parentId` says who spawned it. Only `planned`/`held`/
 * `running` records are pending work; `completed`/`failed`/`refused` are
 * settled and never list. `source` follows the store read: `missing` a
 * verified-absent directory, `available` the bounded scan;
 * `unavailable` means the record set is unknown, never an empty list.
 * `matched` is the filtered total of unsettled records, `subagents` the
 * newest `WORK_MINE_SUBAGENTS_MAX` by `created_at` (id breaks ties) and
 * `truncated` marks both the row cap and the scan's own file/byte bounds.
 * `unreadable` counts `sa-*.json` files that failed the shared
 * `subagent.v1` mirror — torn or hostile writes could hide a held plan,
 * so they surface as a count, never as rows with invented fields.
 * `contains` matches the row's scrubbed rendered fields, `since`/`before`
 * bound `created_at` as the `[since, before)` window every bus read
 * applies, and `job` never matches — a record carries no job citation the
 * digest could prove (`parent_id` is a session label, the same rule the
 * unified inbox's subagents source documents), so the section comes back
 * honestly empty under it. Every other filter leaves the section whole:
 * a record carries no envelope, band, room, sender, body kind, result or
 * thread label the digest could prove, the same "unknown stays
 * unfiltered" rule `sessions`/`channels`/`seats` follow.
 */
export type BusWorkMineSubagents =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      subagents: BusWorkMineSubagent[]; truncated: boolean; unreadable: number }
  | { status: 'unavailable'; reason: string };

/** One resumable agent session stuck in `rescheduling` — the pending-work class the unified inbox's `agent-sessions` source itemizes and `phm sessions resume` clears. */
export interface BusWorkMineAgentSession {
  /** `sesn_…` session id — the `phm sessions resume|show` argument. */
  id: string;
  /** Agent profile id + version the session runs. */
  agentId: string;
  agentVersion: number;
  /** Environment id the session runs under. */
  environmentId: string;
  /** Latest turn number — 0 when the folded log records no turn (defensive; `rescheduling` implies at least one observed turn). */
  turn: number;
  /** Last recorded turn's queue job id — the `--job` citation and the `--key` feed join's seat; null when no turn is recorded. */
  jobId: string | null;
  /** Last observed queue status of that job — last-observed, never fresh, when `queueError` is set. */
  queueStatus: string | null;
  /** ISO session update time — the timestamp `since`/`before` bound. */
  at: string;
  /** True when the session's queue could not be read — its `status`, `jobId` and `queueStatus` are last observed, never fresh. */
  queueError: boolean;
  /** The resume surface that clears this session — `'session-resume'`
   * (`phm sessions resume <id>`) — present on every rescheduling session
   * the section lists; the field names the verb, never a grant. */
  act?: BusWorkMineActVerb;
}

/**
 * The fleet's resumable agent sessions — `agent-session.v1` directories
 * whose folded status is `rescheduling`, meaning the last observed queue
 * job sits BLOCKED awaiting `phm sessions resume <id>` — folded into the
 * digest through the same `inspectAgentSessions` census
 * `phm sessions list`, `agents bus status`'s `agentSessions` probe and
 * the unified inbox's `agent-sessions` source serve, so a polling agent
 * sees resumable session work beside feed jobs, seat handoffs and
 * subagent plans instead of behind `phm sessions` or
 * `phm comms inbox --source agent-sessions`. The slice is fleet-wide
 * like `sessions`/`subagents`: a session names no bus identity the
 * digest could scope to, so every rescheduling session lists and the
 * row's own `agentId`/`environmentId` say who runs it. Only
 * `rescheduling` is pending work — `idle`/`running` sessions are live
 * and `terminated` is settled, so neither lists. `source` follows the
 * store read: `missing` a verified-absent sessions directory,
 * `available` the census; `unavailable` means the session set is
 * unknown, never an empty list. `matched` is the filtered total of
 * rescheduling sessions, `sessions` the newest
 * `WORK_MINE_AGENT_SESSIONS_MAX` by `updatedAt` (id breaks ties) and
 * `truncated` marks the row cap. `degraded` counts session logs that
 * failed to fold plus sessions whose queue could not be read — each
 * could hide a rescheduling verdict the digest cannot prove, so
 * `matched` is a stated floor, never a proven total, while `degraded`
 * is above zero (the same honesty the unified inbox's
 * `agent-sessions` source keeps). `job`/`id` match the last turn's
 * recorded `jobId` and the session's own `sesn_…` id, `contains`
 * matches the row's scrubbed rendered fields, `since`/`before` bound
 * `updatedAt` as the `[since, before)` window every bus read applies,
 * and `key` keeps only sessions whose last turn's `jobId` names a feed
 * job the claim key provably blocks — resolved lazily over a single
 * feed read under the digest's frozen clock, so a feed that cannot
 * complete leaves every session unproven under `key`. Every other filter leaves the
 * section whole: a session record carries no envelope, band, room,
 * sender, body kind, result or thread label the digest could prove,
 * the same "unknown stays unfiltered" rule `sessions`/`channels`/
 * `seats` follow.
 */
export type BusWorkMineAgentSessions =
  | { status: 'ok'; source: 'missing' | 'available'; matched: number;
      sessions: BusWorkMineAgentSession[]; truncated: boolean; degraded: number }
  | { status: 'unavailable'; reason: string };

/** One live coordination-ledger message pending for the agent — a `post` addressed to its labels or `all`. */
export interface BusWorkMineCoordinationMessage {
  /** Ledger record id. */
  id: string;
  /** Recorded sender label — a coordination name, never a resolved bus identity. */
  from: string;
  /** Recorded recipient label — one of the agent's labels or `all`. */
  to: string;
  /** Scrubbed body, single-lined and clipped like every other section's summary; the full body stays in the ledger reads. */
  body: string;
  /** ISO stamps of the record's `at` and `expiresAt`. */
  at: string;
  expiresAt: string;
}

/** One live coordination-ledger assignment proposal addressed to the agent — an advisory offer that never authorizes execution. */
export interface BusWorkMineCoordinationProposal {
  /** Ledger record id. */
  id: string;
  /** `owner/name` repo slug the proposal covers. */
  repo: string;
  /** Scrubbed task text, single-lined and clipped; the full text stays in the ledger reads. */
  task: string;
  /** Recorded assignee label — one of the agent's labels. */
  to: string;
  /** ISO stamps of the record's `at` and `expiresAt`. */
  at: string;
  expiresAt: string;
}

/** One unpublished coordination RESULT intent the agent owes — a concluded claim whose receipt publish never landed. */
export interface BusWorkMineCoordinationReturn {
  /** Claim id the durable return intent belongs to. */
  id: string;
  /** Returning agent label — the agent that owes the publish retry. */
  agent: string;
  /** ISO stamp of when the durable intent was recorded. */
  at: string;
  /** The receipt awaiting publish — the same field shape a ledger message carries. */
  message: BusWorkMineCoordinationMessage;
}

/** One pending class of the coordination section: the filtered total, the shown slice and the definitive truncation flag. */
export interface BusWorkMineCoordinationClass<T> {
  matched: number;
  items: T[];
  truncated: boolean;
}

/**
 * The advisory fleet coordination ledger's (`fleet.coordination.v1`,
 * `~/.ashlr/fleet/coordination.jsonl`) pending surface addressed to or owed
 * by the agent — the same three classes the unified inbox's `coordination`
 * source and `phm fleet coordination inbox` enumerate, scoped to the
 * agent's labels so the digest answers "what does the ledger want from me"
 * without a fleet-wide read. `messages` are live `post`s addressed to any
 * of the agent's labels or `all`; `proposals` are live `assign` offers
 * addressed to its labels (advisory — `executionAuthorized:false`, never
 * spawning work); `returns` are unpublished RESULT intents the agent's
 * labels owe — a claim concluded `intended` whose receipt `postFleetMessage`
 * never landed, retryable only with the owner-held lease. Ledger labels are
 * coordination names matched against the agent's `agentLabels` set (or the
 * literal ref when no identity resolves) exactly — never resolved through
 * the bus registry on the ledger side. `source` follows the store read:
 * `missing` is a verified-absent ledger (verified-empty `ok`), `available`
 * lists real records; an unreadable or throwing read reports
 * `unavailable`, never an empty list passed off as fact. Each class caps
 * at `WORK_MINE_COORDINATION_MAX` newest-first with `matched` the filtered
 * total and `truncated` definitive. `options.job` empties every class —
 * ledger records carry no job citation the digest could prove; `contains`,
 * `since`/`before`, the `from`/`excludeFrom` exact sender-label match and
 * the `with` exact pairwise exchange match narrow the records — messages
 * and return intents pair their recorded `from`/`to` against the agent's
 * label set and the peer value verbatim, proposals record no sender and
 * never match under a positive sender filter — every other filter leaves
 * the section whole.
 */
export type BusWorkMineCoordination =
  | { status: 'ok'; source: 'missing' | 'available';
      messages: BusWorkMineCoordinationClass<BusWorkMineCoordinationMessage>;
      proposals: BusWorkMineCoordinationClass<BusWorkMineCoordinationProposal>;
      returns: BusWorkMineCoordinationClass<BusWorkMineCoordinationReturn> }
  | { status: 'unavailable'; reason: string };

/** How one work-board request involves the agent — every role that matched, in canonical order. */
export type BusWorkMineWorkBoardRole = 'addressed' | 'sent' | 'owner';

/**
 * One coordination work-board request still needing a decision that
 * involves the agent — the same `listWorkBoard`/`classifyWorkItem`
 * projection `phm fleet work-board`, `fleet_work_board` and the unified
 * inbox's work-board source serve, narrowed to the agent's involvement
 * instead of the fleet-wide listing. `state` is the board's own
 * classification: RECEIVED (no named owner or durable claim receipt yet),
 * ASSIGNED (owned but its running evidence is stale or absent) and
 * BLOCKED (a reply named what it waits on); RUNNING and VERIFIED never
 * list — done or provably progressing is not pending. `roles` names why
 * the item involves the agent: `addressed` — the request's `to` satisfies
 * the shared `agentPendingAddressMatcher` rule `bus next` claims by (any
 * label of the resolved identity or a member channel's `group:<name>:`
 * address, minus the agent's own channel posts); `sent` — the request's
 * `from` is the agent under the same identity scope the thread sections
 * use; `owner` — the claim owner bound to the receipt denotes the agent.
 * `from`/`to` are the request envelope's raw routing labels — untrusted
 * data, never authenticated identity — and are null only when a
 * hand-built board item carried none (`listWorkBoard` always sets them).
 * `missing` is the classifier's missing-evidence list and `blockedOn`
 * the dependency a BLOCKED reply named — the board's own `result`
 * projection, never message prose. An item may also appear under `next`,
 * `handoffs`, `inbox` or the thread sections with its raw envelope view —
 * this section adds the ownership/verification classification those
 * projections do not compute, the same split the unified inbox keeps
 * between its `bus` and `work-board` sources.
 */
export interface BusWorkMineWorkBoardItem {
  /** Envelope wire id — `agents bus show <id>` and `phm fleet work-trace --id <id>` read it. */
  id: string;
  state: 'RECEIVED' | 'ASSIGNED' | 'BLOCKED';
  /** ISO of the request envelope's recorded `receivedAt` — the timestamp `since`/`before` bound. */
  receivedAt: string;
  /** Envelope channel label ('bus' when the envelope carries none) and exact channel_ref when present. */
  channel: string;
  channelRef: string | null;
  from: string | null;
  to: string | null;
  /** Named claim owner bound to the receipt, or null when no claim row matches its coordinates. */
  owner: string | null;
  /** `bus-claim:<id>:<cursor>:<receivedAt>` claim receipt citation, or null. Never a fencing token. */
  claimReceipt: string | null;
  /** The classifier's missing-evidence list — what the state still lacks. */
  missing: string[];
  /** BLOCKED items only: the dependency the reply named; null otherwise. */
  blockedOn: string | null;
  roles: BusWorkMineWorkBoardRole[];
}

/**
 * The `workBoard` digest section: the coordination work board's requests
 * still needing a decision (RECEIVED/ASSIGNED/BLOCKED — the same pending
 * states the unified inbox's work-board source lists) that involve the
 * agent under any of its labels — addressed to it, sent by it or naming
 * it claim owner — through the same `listWorkBoard` read `phm fleet
 * work-board`, `fleet_work_board` and the unified inbox serve, so the
 * digest, those surfaces and `fleet_agent_work` can never disagree on an
 * item's state, owner, claim receipt or missing evidence. The board read
 * is the shared bounded newest-`WORK_BOARD_MAX_LIMIT` request scan, so
 * `matched` counts involving pending items inside that read before the
 * display cap and `truncated` marks the board's own cap or the display
 * cap cutting more — never an invented total. `claims`/`coordination`/
 * `skipped` echo the board's own sub-read states and inbox coverage:
 * `unavailable` means claim or lease evidence is unknown — owners may be
 * null — never an empty verified set, and `skipped` counts the damaged
 * retained rows the board's tolerant inbox scan dropped so partial
 * coverage never passes as complete. An unreadable inbox scan reports
 * `unavailable`, never an empty board passed off as fact. `job` and `inReplyTo` come back
 * honestly empty — a board item is a request envelope that carries no
 * job citation the projection exposes and, by the board's own request
 * rule, no in-reply-to citation — while `contains` matches the item's
 * scrubbed state/channel/missing-evidence/dependency text, `since`/
 * `before` bound `receivedAt` on the `[since, before)` window,
 * `channel` keeps requests whose `to` carries `group:<name>:`,
 * `from`/`excludeFrom` match the request's `from` label (an item naming
 * no provable `from` never lists under either), `with` keeps requests
 * whose `from`/`to` endpoints pair an agent-identity label with the
 * peer's in either direction under the same `agentRefAddressMatcher`
 * rule — a request the agent only owns, or meets through a third party
 * or a room, never lists — `id` keeps the request
 * whose envelope id equals the value, and `priority`/`bodyKind`/`result`/
 * `thread` leave the section whole — the board projection carries no
 * per-item band, body kind, wire result outcome or thread label.
 */
export type BusWorkMineWorkBoard =
  | { status: 'ok'; matched: number; items: BusWorkMineWorkBoardItem[]; truncated: boolean;
      /** The claims table state behind owner evidence, echoed from the board read. */
      claims?: 'missing' | 'available' | 'unavailable';
      /** The coordination lease table state behind the claim veto, echoed from the board read. */
      coordination?: 'missing' | 'available' | 'unavailable';
      /** Damaged retained rows the board's settled inbox scan skipped —
       * echoed from the board read so partial coverage never passes as
       * complete; absent when the scan was unreadable (coverage unknown). */
      skipped?: number }
  | { status: 'unavailable'; reason: string };

export type BusWorkMineResult =
  | { status: 'ok'; agent: BusWorkMineAgent; asOf: string;
      /** The job filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      job?: string;
      /** The text filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      contains?: string;
      /** The time filter the read applied, echoed as ISO for JSON consumers; absent on an unfiltered read. */
      since?: string;
      /** The exclusive upper time bound the read applied, echoed as ISO for JSON consumers; absent on an unfiltered read. */
      before?: string;
      /** The band filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      priority?: BusPriority;
      /** The room filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      channel?: string;
      /** The group-address topic filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      topic?: string;
      /** The sender filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      from?: string;
      /** The sender-exclusion filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      excludeFrom?: string;
      /** The envelope-id filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      id?: string;
      /** The reply-citation filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      inReplyTo?: string;
      /** The body-kind filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      bodyKind?: string;
      /** The result-outcome filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      result?: WorkResultOutcome;
      /** The thread-label filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      thread?: string;
      /** The exchange-peer filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      with?: string;
      /** The claim-key filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      key?: string;
      /** The repo filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      repo?: string;
      /** The work-status filter the read applied, echoed for JSON consumers; absent on an unfiltered read. Named `jobStatus` because `status` is this result's own discriminant. */
      jobStatus?: WorkJob['status'];
      /** The provider filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      provider?: WorkJob['provider'];
      /** The dispatch-tier filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      tier?: WorkDispatch['tier'];
      /** The divergence filter the read applied, echoed for JSON consumers; absent on an unfiltered read. */
      diverged?: true;
      claims: BusWorkMineClaims; claimDrift: BusWorkMineClaimDrift;
      workClaims: BusWorkMineWorkClaims;
      jobs: BusWorkMineJobs; announced: BusWorkMineAnnounced; statuses: BusWorkMineStatuses;
      next: BusWorkMineNext;
      handoffs: BusWorkMineHandoffs; deadLetters: BusWorkMineDeadLetters;
      contextReplies: BusWorkMineContextReplies;
      threads: BusWorkMineThreads; awaiting: BusWorkMineAwaiting;
      blocked: BusWorkMineBlocked;
      wakes: BusWorkMineWakes; inbox: BusWorkMineInbox; mailbox: BusWorkMineMailbox;
      board: BusWorkMineBoard; workBoard: BusWorkMineWorkBoard;
      sessions: BusWorkMineSessions;
      subagents: BusWorkMineSubagents;
      coordination: BusWorkMineCoordination;
      channels: BusWorkMineChannels;
      /** Outbound send-gate verdict — fleet-wide context like `channels`,
       * present on every read (sync or async) since both gate probes are
       * synchronous; every filter leaves it whole. */
      sendGate: BusWorkMineSendGate;
      /** Org-plane outbox pending deliveries — fleet-wide context like
       * `channels`, present on every read (sync or async) since the
       * `readAgentPlane` replay is synchronous; `job`/`id`/`contains`/
       * `since`/`before` narrow it, every other filter leaves it whole. */
      orgOutbox: BusWorkMineOrgOutbox;
      /** Dispatch→bus mirror lag verdict — fleet-wide bus-health context
       * like `sendGate`, present on every read (sync or async) since the
       * `readBusMirrorLagSync` probe is synchronous; every filter leaves
       * it whole. */
      busMirror: BusWorkMineBusMirror;
      /** Seat handoff digest — present only on the async
       * `readBusWorkMineWithSeats` read the CLI serves; the synchronous
       * `readBusWorkMine` leaves it absent rather than reporting a section
       * it never read. */
      seats?: BusWorkMineSeats;
      /** Fleet-forum pending-work digest — present only on the async
       * `readBusWorkMineWithSeats` read alongside `seats`; the synchronous
       * `readBusWorkMine` leaves it absent the same way. */
      forum?: BusWorkMineForum;
      /** Peer-mail digest — admitted envelopes this agent's enrolled peer
       * callsigns provably receive, present only on the async
       * `readBusWorkMineWithSeats` read; the synchronous `readBusWorkMine`
       * leaves it absent the same way. */
      peers?: import('./bus-work-mine-peers.js').BusWorkMinePeers;
      /** Unpublished peer work-result digest — journal receipts this
       * agent's enrolled peer callsigns consumed whose recorded outcome
       * was never confirmed published, present only on the async
       * `readBusWorkMineWithSeats` read; the synchronous `readBusWorkMine`
       * leaves it absent the same way. */
      peerDispatch?: import('./bus-work-mine-peer-dispatch.js').BusWorkMinePeerDispatch;
      /** Expired stigmergy trail-marker digest — the stalled-work pickup
       * surface (`phm trail resume|claim`, docs/STIGMERGY.md) — present
       * only on the async `readBusWorkMineWithSeats` read; the
       * synchronous `readBusWorkMine` leaves it absent the same way. */
      trail?: import('./bus-work-mine-trail.js').BusWorkMineTrail;
      /** Resumable agent-session digest — `agent-session.v1` sessions
       * whose folded status is `rescheduling`, the pending-work class
       * `phm sessions resume` clears and the unified inbox's
       * `agent-sessions` source itemizes — present only on the async
       * `readBusWorkMineWithSeats` read; the synchronous
       * `readBusWorkMine` leaves it absent the same way. */
      agentSessions?: BusWorkMineAgentSessions }
  | { status: 'invalid'; reason: string };

/** Newest open jobs, newest wake hints and next inbox page a digest shows; totals stay honest via `open`/`matched`/`truncated`. */
const WORK_MINE_JOBS_MAX = 50;
const WORK_MINE_WAKES_MAX = 20;
const WORK_MINE_INBOX_MAX = 20;
/** Pending legacy `phm bus` mailbox rows a digest shows, drain order; `matched` keeps the true total. */
const WORK_MINE_MAILBOX_MAX = 20;
/** Open session-handoff checkpoints a digest shows, newest revision first; `matched` keeps the true total. */
const WORK_MINE_SESSIONS_MAX = 20;
/** Unsettled subagent records a digest shows, newest plan first; `matched` keeps the true total. */
const WORK_MINE_SUBAGENTS_MAX = 20;
/** Pending coordination-ledger records a digest shows per class, newest first; each class's `matched` keeps the true total. */
const WORK_MINE_COORDINATION_MAX = 20;
/** Undelivered org.membership bus events a digest shows, ledger replay order; `matched` keeps the true total. */
const WORK_MINE_ORG_OUTBOX_MAX = 20;
/** Involving work-board requests a digest shows, newest received first; `matched` keeps the true total inside the bounded board read. */
const WORK_MINE_WORK_BOARD_MAX = 20;
/** Claimable envelopes, handoffs and dead-letter reports a digest shows in claim order; `matched` keeps the true total. */
const WORK_MINE_NEXT_MAX = 10;
const WORK_MINE_HANDOFFS_MAX = 20;
const WORK_MINE_DEAD_LETTERS_MAX = 20;
/** Pending context-reply spool records a digest shows, claim order; `matched` keeps the true total. */
const WORK_MINE_CONTEXT_REPLIES_MAX = 20;
/** Claim-store drift rows naming the agent a digest shows, verdict order; `total` keeps the true count. */
const WORK_MINE_CLAIM_DRIFT_MAX = 20;
/** Expired work-claim journal rows a digest shows, newest first; `matched` keeps the true total. */
const WORK_MINE_WORK_CLAIMS_MAX = 20;
/** Live announced jobs a digest shows, newest update first; `matched` keeps the true total. */
const WORK_MINE_ANNOUNCED_MAX = 50;
/** Feed-forgotten announced registry rows a digest shows, newest update first; `matched` keeps the true total. */
const WORK_MINE_STATUSES_MAX = 50;
/** Live hold entries one statuses row shows before `holdersTruncated` marks the cut. */
const WORK_MINE_STATUS_HOLDERS_MAX = 20;
/** Waiting conversation threads a digest shows per direction, longest wait first; `matched` keeps the true total. */
const WORK_MINE_THREADS_MAX = 20;
/** Blocked conversation threads a digest shows, longest-standing first; `matched` keeps the true total. */
const WORK_MINE_BLOCKED_MAX = 20;
/** Display clip for one mail summary; the digest carries no raw body, so JSON and human output share it. */
const WORK_MINE_SUMMARY_MAX = 200;

const AGENT_REF = /^[\x21-\x7e]{1,128}$/;

/**
 * The hold-coverage rule every "is this job claimable" surface shares lives
 * in `busWorkFeedJobHold` (`bus-work-feed-read.ts`); this adds the two
 * agent-relative flags on top. `claimable` is true only on a provably free
 * key, false only when every declared key is provably held, and `null`
 * whenever coverage is `truncated` or `unknown` — never a guess.
 */
export function busWorkMineJobAnnotation(
  job: BusWorkFeedJob, held: ReadonlySet<string> | undefined, coverage: BusWorkMineHoldCoverage,
  addressed: boolean, announced = false, holds?: readonly BusWorkFeedHold[],
): BusWorkMineJob {
  const hold = busWorkFeedJobHold(job, held, coverage);
  return { ...job, addressed, announced, ...hold,
    ...(hold.claimable === true ? { act: 'claim-work' as const } : {}),
    holders: busWorkMineHolders(holds, coverage),
    ...(busWorkJobDivergedResult(job) === undefined ? {} : { diverged: true as const }) };
}

/**
 * The announced-side annotation: the same per-key hold evidence the jobs
 * section reports, summarized as `held` — whether any declared key has a
 * shown live hold. A shown hold is real under any coverage; `false` takes a
 * complete hold list or a job with no declared keys (nothing a hold could
 * cover, provable without reading the table); `null` is everything coverage
 * cannot prove, including a truncated list with no shown holds. A
 * non-terminal job reporting `running`/`idle` with `held:false` has no live
 * claim on its declared scope — the digest shows that evidence; only the
 * announcer may move the job.
 */
export function busWorkMineAnnouncedAnnotation(
  job: BusWorkFeedJob, held: ReadonlySet<string> | undefined, coverage: BusWorkMineHoldCoverage,
  holds?: readonly BusWorkFeedHold[],
): BusWorkMineAnnouncedJob {
  // The feed annotates open jobs with `claimable`; announced items report the
  // `held` tri-state instead, so the feed-level field does not leak through.
  const { claimable: _claimable, ...rest } = job;
  const { heldKeys, freeKeys } = busWorkFeedJobHold(job, held, coverage);
  const heldState = job.claimKeys.length === 0 ? false
    : heldKeys !== null && heldKeys.length > 0 ? true
    : coverage === 'unknown' || coverage === 'truncated' ? null
    : false;
  return { ...rest, held: heldState, heldKeys, freeKeys,
    holders: busWorkMineHolders(holds, coverage),
    ...(busWorkJobDivergedResult(job) === undefined ? {} : { diverged: true as const }) };
}

/**
 * The shown hold rows of one job as digest entries: claim key, owner label,
 * lease expiry and claim class — never the fencing token or lease source id.
 * `unknown` coverage means the coordination table could not be read, so the
 * list is null rather than an empty one; `truncated` keeps the shown rows as
 * the same lower bound `heldKeys` reports.
 */
function busWorkMineHolders(holds: readonly BusWorkFeedHold[] | undefined,
  coverage: BusWorkMineHoldCoverage): BusWorkMineJobHold[] | null {
  if (coverage === 'unknown') return null;
  return (holds ?? []).map(hold => ({ claimKey: hold.claimKey, owner: hold.owner,
    leaseUntil: hold.leaseUntil, origin: hold.origin }));
}

/**
 * The hold evidence behind one ok feed read, shared by the jobs and
 * announced sections — `busWorkFeedHoldIndex` over the read's claims join.
 * `unknown` means the coordination table could not be read; `truncated`
 * means shown holds are real but later ones are unseen.
 */
function feedHoldIndex(feed: Extract<BusWorkFeedReadResult, { status: 'ok' }>): {
  coverage: BusWorkMineHoldCoverage;
  heldByJob: ReadonlyMap<string, ReadonlySet<string>>;
  holdsByJob: ReadonlyMap<string, readonly BusWorkFeedHold[]>;
} {
  return busWorkFeedHoldIndex(feed.claims);
}

/** True when the feed job cites at least one retained receipt of this body
 * kind — the citation-slot twin of `busWorkFeedJobCitesEnvelope`. The feed
 * fixes each slot's kind: `postId` is always the `work.post` announcement
 * (so `work.post` keeps every job), `statusId` the newest `work.status`
 * receipt (null until one moves the job), `result` the newest `work.result`
 * receipt. Any other kind cites nothing a job line carries and is an
 * honest empty match. */
function busWorkFeedJobCitesBodyKind(job: BusWorkFeedJob, bodyKind: string): boolean {
  if (bodyKind === 'work.post') return true;
  if (bodyKind === 'work.status') return job.statusId !== null;
  if (bodyKind === 'work.result') return job.result !== undefined;
  return false;
}

/** True when the feed job's newest retained `work.result` citation carries
 * this outcome — the same `job.result?.outcome` match the feed's own
 * `--result` filter applies. A job with no result receipt never matches:
 * unknown stays out of a positive filter, never counted as any outcome. */
function busWorkFeedJobCitesResultOutcome(job: BusWorkFeedJob, outcome: WorkResultOutcome): boolean {
  return job.result?.outcome === outcome;
}

function jobsSection(feed: BusWorkFeedReadResult, agent: string, root: string | undefined,
  jobId?: string, contains?: string, sinceMs?: number, beforeMs?: number, channelPrefix?: string,
  from?: string, excludeFrom?: string, envelopeId?: string, bodyKind?: string,
  resultOutcome?: WorkResultOutcome, topic?: string, withPeer?: string,
  priority?: BusPriority, key?: string, diverged?: boolean, repo?: string,
  status?: WorkJob['status'], provider?: WorkJob['provider'], tier?: WorkDispatch['tier']): BusWorkMineJobs {
  if (feed.status === 'refused') return { status: 'refused', reason: feed.reason, receipts: feed.receipts,
    skipped: feed.skipped,
    ...(feed.receipt === undefined ? {} : { receipt: feed.receipt }) };
  if (feed.status !== 'ok') return { status: feed.status };
  const { coverage, heldByJob, holdsByJob } = feedHoldIndex(feed);
  // The announcer is the sender of a work.post: `from` keeps announcements
  // whose owner label resolves to the ref and `excludeFrom` drops those
  // resolving to the excluded one — the same `busWorkFeedOwnerMatcher`
  // label rule the feed `--owner` filter applies, so an unresolvable ref
  // or unreadable registry keeps exact-label matching and never widens.
  const fromOwner = from === undefined ? undefined : busWorkFeedOwnerMatcher(from, { root });
  const excludeOwner = excludeFrom === undefined ? undefined : busWorkFeedOwnerMatcher(excludeFrom, { root });
  // `with` keeps only the exchange the agent and one peer name: the
  // announcement's `owner` (the work.post sender) and `to` labels must
  // pair an agent label with the peer's, in either direction — the same
  // `agentRefAddressMatcher` identity-label rule every bus `--with` read
  // applies through the feed's own matcher, so a job announced into a
  // `group:` room (a `to` that is no agent label) or by a third party
  // never pairs.
  const agentLabel = busWorkFeedOwnerMatcher(agent, { root });
  const peerLabel = withPeer === undefined ? undefined : busWorkFeedOwnerMatcher(withPeer, { root });
  const exchange = (owner: string, to: string) => peerLabel !== undefined &&
    ((agentLabel(owner) && peerLabel(to)) || (peerLabel(owner) && agentLabel(to)));
  const open = feed.jobs
    .filter(job => BUS_FEED_OPEN_STATUSES.has(job.status) && job.claimKeys.length > 0 &&
      (jobId === undefined || job.id === jobId) &&
      (contains === undefined || busWorkFeedJobSearchText(job).includes(contains)) &&
      (sinceMs === undefined || job.updatedAt >= sinceMs) &&
      (beforeMs === undefined || job.updatedAt < beforeMs) &&
      (channelPrefix === undefined || job.to.startsWith(channelPrefix)) &&
      (topic === undefined || groupAddressTopicOf(job.to) === topic) &&
      (fromOwner === undefined || fromOwner(job.owner)) &&
      (excludeOwner === undefined || !excludeOwner(job.owner)) &&
      (peerLabel === undefined || exchange(job.owner, job.to)) &&
      (envelopeId === undefined || busWorkFeedJobCitesEnvelope(job, envelopeId)) &&
      (bodyKind === undefined || busWorkFeedJobCitesBodyKind(job, bodyKind)) &&
      (resultOutcome === undefined || busWorkFeedJobCitesResultOutcome(job, resultOutcome)) &&
      (priority === undefined || job.priority === priority) &&
      (key === undefined || job.claimKeys.some(declared => claimKeysOverlap(key, declared))) &&
      // `--repo` keeps only jobs whose announced repo equals the
      // normalized key — the same `job.repo.toLowerCase() === repo`
      // comparison the feed's own `--repo` filter applies.
      (repo === undefined || job.repo.toLowerCase() === repo) &&
      // `--status`/`--provider`/`--tier` keep only jobs whose own recorded
      // fields equal the filter — the same `job.status`/`job.provider`/
      // `job.dispatch?.tier` equalities the feed's `--status`/`--provider`/
      // `--tier` filters apply, so a job announcing no dispatch spec
      // declares no tier and never matches `--tier`.
      (status === undefined || job.status === status) &&
      (provider === undefined || job.provider === provider) &&
      (tier === undefined || job.dispatch?.tier === tier) &&
      // `--diverged` keeps only the jobs whose newest terminal `work.result`
      // postdates the last status move — the same verdict the item marker
      // reports, so the filter never hides a job the marker would not flag.
      (diverged !== true || busWorkJobDivergedResult(job) !== undefined))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // `addressed` is the pending-work rule the feed `--to` filter and the
  // next/handoffs sections share: identity labels plus member `group:`
  // channel addresses, minus the agent's own posts — so a job `work feed
  // --to <agent>` lists never reads addressed:false here.
  const toMatch = busWorkFeedPendingToMatcher(agent, { root });
  const ownerMatch = busWorkFeedOwnerMatcher(agent, { root });
  return {
    status: 'ok', holds: coverage, open: open.length, receipts: feed.receipts,
    truncated: open.length > WORK_MINE_JOBS_MAX, skipped: feed.skipped,
    jobs: open.slice(0, WORK_MINE_JOBS_MAX).map(job =>
      busWorkMineJobAnnotation(job, heldByJob.get(job.id), coverage, toMatch(job.to, job.owner),
        ownerMatch(job.owner), holdsByJob.get(job.id))),
  };
}

/**
 * Feed statuses that end a job's board life for its announcer. `failed`
 * stays listed: only the announcer may move a job, and a failed job can
 * still be rescheduled or terminated — it is exactly the announcement that
 * needs the agent's next decision.
 */
const ANNOUNCED_DONE: ReadonlySet<BusWorkFeedJob['status']> = new Set(['done', 'terminated']);

/**
 * The outbound side of the jobs section: every feed job this agent announced
 * that has not reached `done` or `terminated`, newest update first. `jobs`
 * answers "what can I still claim"; this answers "what did I post and where
 * does it stand" — an announced job leaves the open set the moment a worker
 * claims it or its status moves past `queued`/`rescheduled`, yet only the
 * announcer may post its next status, so a live announcement is work the
 * agent still drives. Each item carries the same per-key hold coverage the
 * jobs section computes, so a job whose status says in progress but whose
 * declared keys have no live hold reads as such without a second read.
 * Matching reuses the jobs section's owner matcher, so an unresolvable ref
 * or unreadable registry keeps exact-label matching and never widens; a
 * non-ok feed reports its own state, never an empty list.
 */
function announcedSection(feed: BusWorkFeedReadResult, agent: string, root: string | undefined,
  jobId?: string, contains?: string, sinceMs?: number, beforeMs?: number, channelPrefix?: string,
  from?: string, excludeFrom?: string, envelopeId?: string, bodyKind?: string,
  resultOutcome?: WorkResultOutcome, topic?: string, withPeer?: string,
  priority?: BusPriority, key?: string, diverged?: boolean, repo?: string,
  status?: WorkJob['status'], provider?: WorkJob['provider'], tier?: WorkDispatch['tier']): BusWorkMineAnnounced {
  if (feed.status === 'refused') return { status: 'refused', reason: feed.reason, receipts: feed.receipts,
    skipped: feed.skipped,
    ...(feed.receipt === undefined ? {} : { receipt: feed.receipt }) };
  if (feed.status !== 'ok') return { status: feed.status };
  const ownerMatch = busWorkFeedOwnerMatcher(agent, { root });
  // The same announcer-as-sender rule `jobsSection` applies: `from` keeps
  // announcements whose owner resolves to the ref, `excludeFrom` drops
  // those resolving to the excluded one — under the same
  // `busWorkFeedOwnerMatcher` label rule, never widened on unknown state.
  const fromOwner = from === undefined ? undefined : busWorkFeedOwnerMatcher(from, { root });
  const excludeOwner = excludeFrom === undefined ? undefined : busWorkFeedOwnerMatcher(excludeFrom, { root });
  // `with` keeps only the exchange the agent and one peer name: every
  // listed job is already the agent's own announcement (`ownerMatch`), so
  // the pairwise verdict reduces to the announcement's `to` matching the
  // peer's labels — the same `agentRefAddressMatcher` identity-label rule
  // every bus `--with` read applies through the feed's own matcher, so an
  // announcement into a `group:` room or naming no peer label never
  // pairs.
  const peerLabel = withPeer === undefined ? undefined : busWorkFeedOwnerMatcher(withPeer, { root });
  const { coverage, heldByJob, holdsByJob } = feedHoldIndex(feed);
  const live = feed.jobs
    .filter(job => !ANNOUNCED_DONE.has(job.status) && ownerMatch(job.owner) &&
      (jobId === undefined || job.id === jobId) &&
      (contains === undefined || busWorkFeedJobSearchText(job).includes(contains)) &&
      (sinceMs === undefined || job.updatedAt >= sinceMs) &&
      (beforeMs === undefined || job.updatedAt < beforeMs) &&
      (channelPrefix === undefined || job.to.startsWith(channelPrefix)) &&
      (topic === undefined || groupAddressTopicOf(job.to) === topic) &&
      (fromOwner === undefined || fromOwner(job.owner)) &&
      (excludeOwner === undefined || !excludeOwner(job.owner)) &&
      (peerLabel === undefined || peerLabel(job.to)) &&
      (envelopeId === undefined || busWorkFeedJobCitesEnvelope(job, envelopeId)) &&
      (bodyKind === undefined || busWorkFeedJobCitesBodyKind(job, bodyKind)) &&
      (resultOutcome === undefined || busWorkFeedJobCitesResultOutcome(job, resultOutcome)) &&
      (priority === undefined || job.priority === priority) &&
      (key === undefined || job.claimKeys.some(declared => claimKeysOverlap(key, declared))) &&
      // `--repo` keeps only the agent's own announcements whose repo
      // equals the normalized key — the same `job.repo.toLowerCase()`
      // comparison the feed's `--repo` filter applies.
      (repo === undefined || job.repo.toLowerCase() === repo) &&
      // `--status`/`--provider`/`--tier` keep only announcements whose own
      // recorded fields equal the filter — the same `job.status`/
      // `job.provider`/`job.dispatch?.tier` equalities the feed's
      // `--status`/`--provider`/`--tier` filters apply, so "which of my
      // live announcements sit in this state, target this provider or
      // run at this tier" is one filtered read.
      (status === undefined || job.status === status) &&
      (provider === undefined || job.provider === provider) &&
      (tier === undefined || job.dispatch?.tier === tier) &&
      // `--diverged` keeps only the announcements whose newest terminal
      // `work.result` postdates the last status move — the same verdict
      // the item marker reports, and the section where the announcer
      // actually sees its own pending reconciliations.
      (diverged !== true || busWorkJobDivergedResult(job) !== undefined))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { status: 'ok', matched: live.length,
    items: live.slice(0, WORK_MINE_ANNOUNCED_MAX)
      .map(job => busWorkMineAnnouncedAnnotation(job, heldByJob.get(job.id), coverage,
        holdsByJob.get(job.id))),
    truncated: live.length > WORK_MINE_ANNOUNCED_MAX, skipped: feed.skipped };
}

/** The status-row fields `--contains` searches — the same set `work statuses
 * --contains` matches, so a hit is always visible in the row it selects. */
function busWorkMineStatusContains(row: WorkStatusView, needle: string): boolean {
  return busReadContainsMatch(row.jobId, needle) ||
    busReadContainsMatch(row.owner, needle) ||
    busReadContainsMatch(row.provider, needle) ||
    busReadContainsMatch(row.repo, needle) ||
    busReadContainsMatch(row.status, needle) ||
    row.claimKeys.some(key => busReadContainsMatch(key, needle));
}

/**
 * The `statuses` digest section: this agent's slice of the durable
 * work-status registry — the coordination `statuses` table `setWorkStatus`
 * upserts on every accepted `work.status` — restricted to non-terminal rows
 * the live feed no longer projects. `announced` answers "what did I post and
 * where does it stand" only while the announcement's retained receipts live;
 * this section keeps answering it after they roll off, because the registry
 * row survives feed retention and still records the last accepted status —
 * including the `running`/`idle`/`blocked`/`failed` states only the
 * announcer may move and the open `queued`/`rescheduled` rows a worker can
 * still claim through `claim acquire --key` (which needs no feed job). The
 * read is one `listCoordination` peek at the digest's frozen instant — the
 * same store `agents bus status` counts and `agents bus work statuses`
 * lists — so `source` reports 'missing' as verified-empty and 'unavailable'
 * as unknown, never an empty list. Hold coverage needs no claims join of its
 * own: statuses exist only when the coordination read is 'available', which
 * lists every claim row, so the live-claim overlap index over those rows is
 * complete by construction and `held`/`heldKeys`/`freeKeys` are never the
 * tri-state the feed sections report. A row whose job the feed still shows
 * stays under `announced` — the live projection is authoritative — and a
 * non-ok feed cannot prove coverage, so no job id is excluded then and every
 * owned non-terminal row lists rather than none. `matched` counts the rows
 * the applied filters keep before the display cap; `truncated` is
 * definitive. See the `BusWorkMineStatuses` contract for the filter rules.
 */
function statusesSection(agent: string, options: BusWorkMineOptions,
  feed: BusWorkFeedReadResult, nowMs: number, contains: string | undefined,
  busScan: BusInboxScan): BusWorkMineStatuses {
  const listed = listCoordination(options.root, nowMs);
  if (listed.source === 'unavailable') return { status: 'unavailable' };
  // `result`/`diverged` join the retained `work.result` citations the
  // standalone `work statuses` read answers from — the same
  // `busWorkResultCitationIndex` over the digest's one tolerant bus
  // scan — lazily, only when either filter is given. An unreadable scan
  // leaves the filtered question unproven, so the section reports
  // `unavailable` rather than silently ignoring the filter; a
  // verified-missing store indexes nothing and the filters match
  // honestly empty.
  let citations: Map<string, WorkFeedResultCitation> | undefined;
  let resultsScan: { source: 'missing' | 'available'; skipped: number } | undefined;
  if (options.result !== undefined || options.diverged === true) {
    if (busScan.source === 'unavailable') return { status: 'unavailable' };
    citations = busWorkResultCitationIndex(busScan.rows);
    resultsScan = { source: busScan.source, skipped: busScan.skipped };
  }
  const citationFor = (jobId: string): WorkFeedResultCitation | undefined => citations?.get(jobId);
  // The store upserts one row per job id; a damaged duplicate keeps the
  // newest stamp so the same job can never list twice — the unified inbox's
  // registry source applies the same dedup.
  const latest = new Map<string, WorkStatusView>();
  for (const row of listed.statuses) {
    const prev = latest.get(row.jobId);
    if (prev === undefined || row.updatedAt >= prev.updatedAt) latest.set(row.jobId, row);
  }
  const ownerMatch = busWorkFeedOwnerMatcher(agent, { root: options.root });
  // `from`/`excludeFrom` keep the announced section's announcer-as-sender
  // rule: the registry's owner IS the job's announcer label, matched under
  // the same identity-label contract, never widened on unknown state.
  const fromOwner = options.from === undefined ? undefined : busWorkFeedOwnerMatcher(options.from, { root: options.root });
  const excludeOwner = options.excludeFrom === undefined ? undefined : busWorkFeedOwnerMatcher(options.excludeFrom, { root: options.root });
  const repoKey = busWorkMineRepoKey(options);
  // Job ids the live feed still projects — those rows stay under `announced`.
  // A non-ok feed cannot prove coverage, so nothing is excluded then.
  const feedJobIds = feed.status === 'ok' ? new Set(feed.jobs.map(job => job.id)) : undefined;
  const live = listed.claims.filter(row => row.live);
  const blockingRows = busWorkFeedClaimOverlapIndex(live);
  const rows = [...latest.values()]
    .filter(row => row.status !== 'done' && row.status !== 'terminated' &&
      ownerMatch(row.owner) &&
      (feedJobIds === undefined || !feedJobIds.has(row.jobId)) &&
      (options.job === undefined || row.jobId === options.job) &&
      (contains === undefined || busWorkMineStatusContains(row, contains)) &&
      (options.since === undefined || row.updatedAt >= options.since) &&
      (options.before === undefined || row.updatedAt < options.before) &&
      (fromOwner === undefined || fromOwner(row.owner)) &&
      (excludeOwner === undefined || !excludeOwner(row.owner)) &&
      (options.key === undefined || row.claimKeys.some(declared => claimKeysOverlap(options.key!, declared))) &&
      // `--repo` keeps only registry rows whose recorded repo equals the
      // normalized key — the same `row.repo.toLowerCase()` comparison the
      // standalone `work statuses --repo` filter applies.
      (repoKey === undefined || row.repo.toLowerCase() === repoKey) &&
      // `--status`/`--provider` keep only registry rows whose recorded
      // fields equal the filter — the same `row.status`/`row.provider`
      // equalities the standalone `work statuses --status`/`--provider`
      // filters apply. `--tier` stays unfiltered here: the registry row
      // keeps no dispatch spec, the same announcement-scoped field
      // `priority`/`channel`/`topic` carry that this section leaves whole.
      (options.status === undefined || row.status === options.status) &&
      (options.provider === undefined || row.provider === options.provider) &&
      (options.result === undefined || citationFor(row.jobId)?.outcome === options.result) &&
      (options.diverged !== true || busWorkDivergedResult(citationFor(row.jobId), row.status, row.updatedAt)))
    .sort((a, b) => b.updatedAt - a.updatedAt || (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
  return { status: 'ok', source: listed.source, matched: rows.length,
    ...(resultsScan === undefined ? {} : { results: resultsScan }),
    items: rows.slice(0, WORK_MINE_STATUSES_MAX).map(row => {
      const heldKeys: string[] = [];
      const freeKeys: string[] = [];
      for (const key of row.claimKeys) {
        (blockingRows(key).length === 0 ? freeKeys : heldKeys).push(key);
      }
      // The per-key verdicts above are exact under complete coverage; only
      // the holder detail list is capped, and `holdersTruncated` marks the
      // cut so a shown prefix never passes as the whole hold set.
      const holders: BusWorkMineJobHold[] = [];
      let holdersTruncated = false;
      for (const key of heldKeys) {
        for (const claim of blockingRows(key)) {
          if (holders.length >= WORK_MINE_STATUS_HOLDERS_MAX) { holdersTruncated = true; break; }
          holders.push({ claimKey: key, owner: claim.owner, leaseUntil: claim.leaseUntil, origin: claim.origin });
        }
        if (holdersTruncated) break;
      }
      const citation = citationFor(row.jobId);
      return { jobId: row.jobId, status: row.status, updatedAt: row.updatedAt,
        owner: row.owner, provider: row.provider, repo: row.repo,
        claimKeys: [...row.claimKeys], held: heldKeys.length > 0,
        heldKeys, freeKeys, holders, holdersTruncated,
        ...(citation === undefined ? {} : { result: citation }),
        ...(citation !== undefined && busWorkDivergedResult(citation, row.status, row.updatedAt)
          ? { diverged: true as const } : {}) };
    }),
    truncated: rows.length > WORK_MINE_STATUSES_MAX };
}

/**
 * The next page of mail addressed to the agent — the same matching, order and
 * owner-share receipt checks `agents bus inbox` applies, capped at the oldest
 * WORK_MINE_INBOX_MAX pending messages. The read asks for the matched total
 * too, so `matched` reports every pending row the same filters accept across
 * the whole retained store, not just the shown window. One extra row is read
 * past the cap so `truncated` is definitive: a full window proves mail remains
 * beyond `nextCursor`, a short one proves the scan reached the store's end.
 * When the window overflows the newest row is the one dropped, so `nextCursor`
 * resumes strictly before it and `agents bus inbox --after` redelivers nothing
 * shown and skips nothing pending.
 */
/** The shared-read filters `work mine`'s inbox section forwards verbatim. */
function workMineInboxFilters(options: BusWorkMineOptions, contains?: string) {
  return {
    ...(options.job === undefined ? {} : { job: options.job }),
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.before === undefined ? {} : { before: options.before }),
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.topic === undefined ? {} : { topic: options.topic }),
    ...(options.from === undefined ? {} : { from: options.from }),
    ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.inReplyTo === undefined ? {} : { inReplyTo: options.inReplyTo }),
    ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
    ...(options.result === undefined ? {} : { result: options.result }),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
    ...(options.with === undefined ? {} : { with: options.with }),
    ...(options.key === undefined ? {} : { key: options.key }),
    ...(options.repo === undefined ? {} : { repo: options.repo }),
    ...(contains === undefined ? {} : { contains }),
  };
}

/** One inbox row's digest item. */
function workMineInboxItem(message: InboxMessage): BusWorkMineInboxMessage {
  return {
    cursor: message.cursor, id: message.envelope.id, ts: new Date(message.receivedAt).toISOString(),
    priority: message.priority, kind: message.kind, channel: message.channel,
    from: message.envelope.from, fromAgent: message.fromAgent,
    summary: mineField(busBodySummary(message.envelope.body) ?? busBodyFallbackSummary(message.envelope.body),
      WORK_MINE_SUMMARY_MAX),
    // Claimable work and worker-handoff mail keep the hold evidence the
    // inbox read already computed; other kinds carry no held field at all.
    ...(message.held === undefined ? {} : { held: message.held, holder: message.holder ?? null }),
    // Work-feed citations keep the same live job state the inbox read
    // resolved; other bodies carry no job field at all.
    ...(message.job === undefined ? {} : { job: message.job }),
    // The same verb-hint rules the `next`/`handoffs` sections apply: a
    // worker-handoff body names 'handoff-receive' unconditionally
    // (receiving never consults the hold evidence — the answered-pending
    // verdict stays with the `handoffs` section, which alone runs the
    // reply-citation check this read does not), and claimable work names
    // 'claim-message' only while its hold is provably clear — held or
    // unknown-coverage mail carries no act, never a hint passed off as
    // free.
    ...(isWorkerHandoffBody(message.envelope.body) ? { act: 'handoff-receive' as const }
      : claimableKind(message.envelope.body) !== null && message.held === false
        ? { act: 'claim-message' as const } : {}),
  };
}

function inboxSection(agent: string, options: BusWorkMineOptions, nowMs: number,
  contains?: string): BusWorkMineInbox {
  const filters = workMineInboxFilters(options, contains);
  const page = readAgentInbox(agent, { ...filters, limit: WORK_MINE_INBOX_MAX + 1, matched: true },
    { root: options.root, now: () => nowMs });
  if (page.status !== 'ok') return { status: page.status, reason: page.reason };
  let shown = page.messages, nextCursor = page.nextCursor, truncated = false;
  if (page.messages.length > WORK_MINE_INBOX_MAX) {
    truncated = true;
    let newest = 0;
    for (let i = 1; i < page.messages.length; i += 1) {
      if (page.messages[i]!.cursor > page.messages[newest]!.cursor) newest = i;
    }
    shown = page.messages.filter((_, index) => index !== newest);
    nextCursor = Math.max(...shown.map(message => message.cursor));
  }
  return {
    status: 'ok', agent: page.agent, nextCursor, truncated,
    matched: page.matched ?? shown.length,
    messages: shown.map(workMineInboxItem),
    ...(page.skipped === undefined ? {} : { skipped: page.skipped }),
  };
}

/**
 * Pending mail in the legacy `phm bus` mailbox store (`$ASHLR_HOME/bus-mailbox`)
 * addressed to any of the agent's labels — the records `phm bus inbox --to
 * <label>` reads and `phm bus ack` clears. The unified bus store never carried
 * them, so without this section a migrated agent cannot discover leftover
 * mail. Labels are the resolved identity's `agentLabels` set, or the literal
 * ref alone when no identity resolves — an unreadable registry or unregistered
 * ref never widens the match. An absent store is a verified-empty `ok`; an
 * unreadable one reports `unavailable`, never an empty list passed off as fact.
 */
function mailboxSection(agent: string, identity: AgentIdentity | undefined,
  options: BusWorkMineOptions, nowMs: number, contains?: string,
  registry?: AgentRegistry): BusWorkMineMailbox {
  const home = options.mailboxHome ?? (options.root === undefined ? undefined : dirname(options.root));
  const job = options.job;
  const since = options.since;
  const before = options.before;
  const priority = options.priority;
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  // The same `agentRefAddressMatcher` sender rule every bus `--from`/
  // `--exclude-from` read applies: identity labels of the resolved ref,
  // exact-label fallback on an unresolvable ref or unreadable registry.
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  // `with` keeps only the exchange the agent and one peer name: the
  // envelope's `to` is already one of the agent's own labels by
  // `pendingFor` construction, so the pairwise verdict reduces to the
  // `from` matching the peer — the same identity-label rule every bus
  // `--with`/`--from` read applies, never widened on unknown state.
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const repoKey = busWorkMineRepoKey(options);
  const match = job === undefined && contains === undefined && since === undefined && before === undefined &&
      priority === undefined && channelPrefix === undefined && options.topic === undefined &&
      fromMatch === undefined && excludeFromMatch === undefined && withPeer === undefined &&
      options.id === undefined && options.inReplyTo === undefined && options.bodyKind === undefined &&
      options.result === undefined && options.thread === undefined &&
      options.key === undefined && repoKey === undefined ? undefined
    : (message: BusMailboxPendingMessage) =>
      (job === undefined || busBodyJobMatch(message.envelope.body, job)) &&
      (since === undefined || message.acceptedAt >= since) &&
      (before === undefined || message.acceptedAt < before) &&
      (priority === undefined || message.envelope.priority === priority) &&
      (channelPrefix === undefined || message.envelope.to.startsWith(channelPrefix)) &&
      (options.topic === undefined || groupAddressTopicOf(message.envelope.to) === options.topic) &&
      (fromMatch === undefined || fromMatch(message.envelope.from)) &&
      (excludeFromMatch === undefined || !excludeFromMatch(message.envelope.from)) &&
      (withPeer === undefined || withPeer(message.envelope.from)) &&
      (options.id === undefined || message.envelope.id === options.id) &&
      (options.inReplyTo === undefined || busBodyInReplyToMatch(message.envelope.body, options.inReplyTo)) &&
      (options.bodyKind === undefined || busBodyKind(message.envelope.body) === options.bodyKind) &&
      (options.key === undefined || busBodyClaimKeyMatch(message.envelope.body, options.key)) &&
      (repoKey === undefined || busBodyRepoMatch(message.envelope.body, repoKey)) &&
      (options.result === undefined || busBodyResultOutcome(message.envelope.body) === options.result) &&
      (options.thread === undefined || busBodyThread(message.envelope.body) === options.thread) &&
      (contains === undefined || busReadContainsMatch(message.envelope.body, contains));
  let read: ReturnType<ReturnType<typeof createBusMailbox>['pendingFor']>;
  try {
    read = createBusMailbox(home, () => nowMs)
      .pendingFor(identity === undefined ? [agent] : agentLabels(identity), WORK_MINE_MAILBOX_MAX, match);
  } catch {
    return { status: 'unavailable', reason: 'mailbox-unreadable' };
  }
  return { status: 'ok', agent, matched: read.matched, truncated: read.matched > read.messages.length,
    messages: read.messages.map(row => ({
      id: row.envelope.id, to: row.envelope.to, from: row.envelope.from,
      priority: row.envelope.priority, ts: new Date(row.acceptedAt).toISOString(),
      expiresAt: new Date(row.acceptedAt + row.envelope.ttl).toISOString(),
      summary: mineField(busBodySummary(row.envelope.body) ?? busBodyFallbackSummary(row.envelope.body),
        WORK_MINE_SUMMARY_MAX),
      act: 'mailbox-ack',
    })) };
}

/** Scrubbed, single-line, clipped board text: the board's own invisible-byte neutralisation, then the digest clip. */
function boardText(text: string): string {
  return mineField(neutralisePageText(text), WORK_MINE_SUMMARY_MAX);
}

/**
 * The shared task board's pending digest (`phm bus board pending`) under
 * every routing label the agent answers to — the one pending-work store the
 * unified bus never carried, so without this section an agent on the board
 * still needs a separate `phm bus board pending --peer` read per label.
 * Labels are the resolved identity's `agentLabels` set unioned with the
 * host's own board peer — `fleet.sharedQueue.machineId ?? hostname()`, the
 * label `phm bus board` acts under when `--peer` is omitted — or the
 * literal ref plus that host peer when no identity resolves, so the
 * default-peer board mail the agent's own board commands see is never a
 * second read away. The same narrowing the mailbox section
 * applies keeps an unreadable registry or unregistered ref from widening
 * the agent-label match; the host peer is host-scoped pending work the
 * board itself still has to confirm as a member. Board paths derive exactly like the board CLI: `<dirname(root)>/bus`
 * and `<root>/bus-queue` (the fleet root's parent `bus/` dir and
 * `<ashlrHome>/fleet/bus-queue` when `root` is unset), or the configured
 * shared queue's `path` and `path/bus` under `fleet.sharedQueue.mode:
 * filesystem` with `trustedCoherentStorage`. A board that was never used —
 * no `state.json` — is a verified-empty `ok`: the read never creates the
 * directory or lock file the board's own transaction would leave, while the
 * queue read still reports claim-store readability honestly. An unreadable
 * board, a malformed shared-queue config, a relative path override or a
 * disabled event bus reports `unavailable`, never an empty list passed off
 * as fact.
 */
function boardSection(agent: string, identity: AgentIdentity | undefined,
  options: BusWorkMineOptions, nowMs: number, contains?: string,
  registry?: AgentRegistry): BusWorkMineBoard {
  const unavailable: BusWorkMineBoard = { status: 'unavailable', reason: 'board-unreadable' };
  if ((options.board?.root !== undefined && !isAbsolute(options.board.root)) ||
      (options.board?.queueRoot !== undefined && !isAbsolute(options.board.queueRoot))) {
    return unavailable;
  }
  let cfg: AshlrConfig;
  try {
    cfg = options.board?.config ?? loadConfigReadOnlyStrict();
  } catch {
    return unavailable;
  }
  const shared = cfg.fleet?.sharedQueue;
  const paths = busBoardStoragePaths(options.root ?? join(ashlrHome(), 'fleet'), cfg);
  if (paths.status !== 'ok') return unavailable;
  const boardRoot = options.board?.root ?? paths.boardRoot;
  const queueRoot = options.board?.queueRoot ?? paths.queueRoot;
  const fleet = new SharedStore(queueRoot, options.board?.leaseMs ?? shared?.leaseMs);
  // A board delivery's stored text is canonical envelope JSON the digest
  // never parses for claim keys or repos and a task records neither field
  // — under `--key`/`--repo` no item can prove a scope, so the section
  // reports the same honestly-empty digest a missing board does, with the
  // claim index's own read state preserved.
  if (options.key !== undefined || busWorkMineRepoKey(options) !== undefined) {
    const index = fleet.readClaimIndex();
    return { status: 'ok', peers: [], claims: index.readable ? 'readable' : 'unreadable',
      threads: [], deliveries: { matched: 0, items: [], truncated: false },
      tasks: { matched: 0, items: [], truncated: false } };
  }
  if (!existsSync(join(boardRoot, 'state.json'))) {
    const index = fleet.readClaimIndex();
    return { status: 'ok', peers: [], claims: index.readable ? 'readable' : 'unreadable',
      threads: [], deliveries: { matched: 0, items: [], truncated: false },
      tasks: { matched: 0, items: [], truncated: false } };
  }
  try {
    // `phm bus board` acts as the host's own board peer —
    // `shared.machineId ?? hostname()` — whenever `--peer` is omitted, so a
    // delivery or task addressed to that default label is pending work this
    // digest would otherwise hide behind a second `phm bus board pending`
    // read. Union it with the agent's routing labels; the Set keeps one
    // entry when an alias already spells the host label, and the board
    // still decides membership — a host label no thread carries matches
    // nothing.
    const hostPeer = shared?.machineId ?? hostname();
    const labels = [...new Set([...(identity === undefined ? [agent] : agentLabels(identity)), hostPeer])];
    // The board's deliveries carry a `sender` peer label and a `recipient`
    // that is always one of the agent's own labels (`labels.has` inside the
    // digest), so the exchange-peer filter reduces to the sender matching
    // the peer — composed into the same `from` slot `options.from` fills,
    // include-then-exclude order preserved. `from`/`excludeFrom`/`with`
    // keep only posts whose `sender` the `agentRefAddressMatcher` accepts
    // — the same identity-label rule every bus `--from`/`--exclude-from`/
    // `--with` read applies, degrading to exact-label matching on an
    // unresolvable ref or unreadable registry. Tasks record no author and
    // thread rollups keep no endpoints, so under any positive sender
    // filter they never match — unknown stays out — while under
    // `excludeFrom` alone they stay listed: nothing proves a task came
    // from the excluded sender.
    const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
    const withMatch = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
    const senderFrom = fromMatch === undefined && withMatch === undefined ? undefined
      : (value: string) => (fromMatch === undefined || fromMatch(value)) && (withMatch === undefined || withMatch(value));
    const sender = senderFrom === undefined && options.excludeFrom === undefined ? undefined : {
      ...(senderFrom === undefined ? {} : { from: senderFrom }),
      ...(options.excludeFrom === undefined ? {} : { excludeFrom: agentRefAddressMatcher(options.excludeFrom, registry) }),
    };
    const digest = new BusBoard({ root: boardRoot, fleet, cfg })
      .pendingFor(labels, nowMs, options.job, contains, options.since, options.before, sender);
    return {
      status: 'ok', peers: digest.peers, claims: digest.claims, threads: digest.threads,
      deliveries: {
        matched: digest.deliveries.matched, truncated: digest.deliveries.truncated,
        items: digest.deliveries.items.map(delivery => ({
          id: delivery.id, threadId: delivery.threadId, sender: delivery.sender,
          recipient: delivery.recipient, createdAt: delivery.createdAt,
          summary: boardText(busBoardDeliveryText(delivery)),
          act: 'board-delivery-ack' as const,
        })),
      },
      tasks: {
        matched: digest.tasks.matched, truncated: digest.tasks.truncated,
        items: digest.tasks.items.map(task => ({
          id: task.id, threadId: task.threadId, itemId: task.itemId,
          title: boardText(task.content.text), claimed: task.claimed, hold: task.hold, owner: task.owner,
          // The claim verb is named only where the queue's own hold read
          // proves the task open; held/ambiguous/unknown tasks stay
          // unmarked — the claim path's fences decide those.
          ...(task.hold === 'open' ? { act: 'board-task-claim' as const } : {}),
        })),
      },
    };
  } catch {
    return unavailable;
  }
}

/** The claimable body kind an envelope carries: legacy `work` or protocol-v1 `task`. */
function claimableKind(body: unknown): 'work' | 'task' | null {
  if (!isClaimableWork(body)) return null;
  const record = body as Record<string, unknown>;
  return Object.hasOwn(record, BUS_PROTOCOL_KEY) ? 'task' : 'work';
}

interface NextCandidate {
  cursor: number;
  receivedAt: number;
  priority: BusPriority;
  id: string;
  to: string;
  kind: 'work' | 'task';
  from: string;
  fromAgent: string | null;
  summary: string;
  expiresAt: number;
}

interface HandoffCandidate {
  cursor: number;
  receivedAt: number;
  priority: BusPriority;
  id: string;
  to: string;
  taskId: string;
  from: string;
  fromAgent: string | null;
  summary: string;
  expiresAt: number;
}

/** One shared-scan failure shared by the `next`, `handoffs` and `deadLetters` sections — same store, same read. */
type PendingWorkScanFail = { status: 'unavailable' | 'retryable' | 'invalid'; reason: string };

/** One live dead-letter letter whose original mail provably names the agent — as addressee or as sender. */
interface DeadLetterCandidate {
  cursor: number;
  receivedAt: number;
  priority: BusPriority;
  /** Letter wire id. */
  id: string;
  /** ISO expiry of the retained letter. */
  expiresAt: number;
  /** Which side of the lost mail the agent provably was. */
  direction: 'addressed' | 'sent';
  /** Original recipient label — null when the letter's summary lacks it;
   * only a `sent` report can carry one (the addressed match required it). */
  to: string | null;
  report: BusDeadLetterReport;
  summary: string;
  /** Normalized `--contains` haystack — the report facts, never labels or ids. */
  containsText: string;
  /** The ORIGINAL failed envelope's body the letter retained — the
   * `busDeadLetterRetainedBody` join `dead-letters --key`/`--job` read;
   * a dropped payload or a keyless body can never match, so unknown
   * stays out. */
  originalBody: unknown;
}

/**
 * The pending work `fleet bus-next` and `fleet handoff-receive` would find for
 * this agent, from the digest's one shared tolerant scan of the retained
 * store (`scanBusInbox`, the same snapshot every sibling bus read takes):
 * every live envelope whose body is claimable work (`kind:'work'` or a
 * protocol-v1 `task`) or a
 * receivable `worker-handoff`, and whose `to`/`from` pair satisfies the shared
 * `agentPendingAddressMatcher` rule `bus next` claims by — any label of the
 * resolved identity or a `group:<channel>:<topic>` address of a channel the
 * identity belongs to, minus the agent's own channel posts — ordered the way
 * `claimNextBusWork` claims — priority band, then cursor. The same scan also
 * collects the transport dead-letter reports (`bus.dead-letter` letters) whose
 * ORIGINAL recipient satisfies that same addressed-to rule on the summary's
 * kept `to`/`from` — or whose ORIGINAL sender is one of the agent's own
 * labels, the agent's sends the router proved undeliverable — mail provably
 * never delivered still wants the agent's attention even though the
 * conversations, messages and inbox projections exclude the letter as
 * "not agent mail". Damaged retained rows are skipped
 * and counted in each section's `skipped`, never fatal; an unreadable store
 * fails all three sections together.
 * Each item reports its hold state against the same two stores the unified
 * inbox consults: a taken message-id claim row (live lease or completed) on
 * the exact receipt, or a live coordination row blocking `queue:<envelope
 * id>`. An unreadable claims or coordination store degrades `holds` to
 * `unknown` and every item's `held` to null — candidates are still listed
 * rather than hidden, matching the unified inbox's degraded rule. Read-only:
 * no claims, no mutations.
 */
function pendingWorkSections(agent: string, options: BusWorkMineOptions, nowMs: number,
  registry: AgentRegistry | undefined, contains: string | undefined,
  scan: BusInboxScan):
  { next: BusWorkMineNext; handoffs: BusWorkMineHandoffs; deadLetters: BusWorkMineDeadLetters } {
  const scanFail = (result: PendingWorkScanFail) => ({ next: result, handoffs: result, deadLetters: result });
  if (scan.source === 'unavailable') {
    return scanFail({ status: 'unavailable', reason: 'Bus store is not readable.' });
  }
  // "Addressed to this agent" is the shared pending-work rule `bus next`
  // claims by: any label of the resolved identity or a member channel's
  // `group:<name>:` address, minus the agent's own channel posts — never
  // widened on an unreadable registry or unresolvable ref.
  const pendingAddress = agentPendingAddressMatcher(agent, registry);
  // The answered check resolves reply labels through the same registry the
  // pending rule reads; an unreadable registry keeps literal-label matching.
  const answerScope = handoffAnswerScope(registry);
  // A room filter keeps only envelopes whose `to` carries `group:<name>:` —
  // the same raw prefix the feed `--channel` rule and every other bus read's
  // channel filter match, registry-free so unknown channel state never
  // widens it. A topic filter keeps only envelopes whose `to` parses to
  // `group:<room>:<topic>` — the same `groupAddressTopicOf` verdict every
  // bus read's shared group-topic filter applies, composing with the room
  // prefix into one room AND topic.
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  const topic = options.topic;
  // The same `agentRefAddressMatcher` sender rule every bus `--from`/
  // `--exclude-from` read applies: identity labels of the resolved ref,
  // exact-label fallback on an unresolvable ref or unreadable registry —
  // `excludeFrom` composes after `from`, so a sender both included and
  // excluded matches nothing, the same order the inbox read applies.
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  // `with` keeps only the exchange the agent and one peer name — the same
  // pairwise rule `inbox --with`/`conversations --with` apply, decided on
  // each envelope's own `to`/`from`: one endpoint must be an
  // agent-identity label (`agentAddress` — a member-channel `group:`
  // address is a room, never the agent, so channel-addressed assignments
  // drop) and the other must match the peer's labels (`withPeer`), in
  // either direction. An unresolvable ref keeps exact-label matching on
  // both sides and unknown identity state never widens.
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const agentAddress = agentRefAddressMatcher(agent, registry);
  const withExchange = (to: string, from: string) =>
    withPeer !== undefined &&
    ((agentAddress(to) && withPeer(from)) || (withPeer(to) && agentAddress(from)));
  const repoKey = busWorkMineRepoKey(options);
  const nextCandidates: NextCandidate[] = [];
  const handoffCandidates: HandoffCandidate[] = [];
  const deadLetterCandidates: DeadLetterCandidate[] = [];
  // Live reply citations collected across the same scan — a handoff's answer
  // routes back to its assigner, so it is gathered for every envelope, not
  // only the ones pendingAddress keeps.
  const replyCites: BusReplyCitation[] = [];
  const sender = (from: string): string | null =>
    registry === undefined ? null : resolveAgent(registry, from)?.handle ?? null;
  const summaryOf = (body: unknown): string =>
    mineField(busBodySummary(body) ?? busBodyFallbackSummary(body), WORK_MINE_SUMMARY_MAX);
  // The scan's envelopes are the stored originals — TTL unrewritten, the same
  // receipts `includeOriginalEnvelope` produced — so an item's expiry is the
  // receipt time plus the wire ttl the sender set, the live deadline.
  for (const row of scan.rows) {
    const envelope = row.envelope;
    replyCites.push(...busReplyCitations(envelope));
    // A dead letter is the router's delivery-failure report, never claimable
    // work or a handoff itself — but the mail its summary names may be this
    // agent's lost work. The letter's own `to`/`from` are the sink's
    // (`bus-router` -> `bus.dead-letter`), so the addressed-to check runs on
    // the ORIGINAL recipient and sender the summary kept; a letter whose
    // summary cannot be read names no provable side and never lists. The
    // symmetric sent check runs on the ORIGINAL sender through the same
    // identity-label matcher: a report whose `from` is one of the agent's
    // labels is the agent's own undelivered send — its failed channel posts
    // included, which the addressed rule's self-post exclusion keeps out of
    // inbound — and lists as `sent` unless the addressed rule already
    // claimed it (self-mail stays `addressed`). A `sent` report's `to` may
    // be null when the summary lacks the recipient; the send itself is the
    // provable fact, so the letter still lists with `to` unknown.
    if (envelope.to === BUS_DEAD_LETTER_ADDRESS) {
      const report = busDeadLetterReport(envelope.body);
      if (report !== null) {
        const direction = report.to !== null && pendingAddress(report.to, report.from ?? '')
          ? 'addressed' as const
          : report.from !== null && agentAddress(report.from) ? 'sent' as const : null;
        if (direction !== null) {
          deadLetterCandidates.push({
            cursor: row.cursor, receivedAt: row.receivedAt, priority: envelope.priority,
            id: envelope.id, expiresAt: row.receivedAt + envelope.ttl, direction, to: report.to,
            report, summary: busDeadLetterSummary(report),
            containsText: busDeadLetterContainsText(report).toLowerCase().replace(/\s+/g, ' '),
            originalBody: busDeadLetterRetainedBody(envelope.body),
          });
        }
      }
      continue;
    }
    if (!pendingAddress(envelope.to, envelope.from)) continue;
    // A job filter keeps only envelopes whose body names the job — the same
    // `busBodyJobMatch` citation rule `agents bus inbox --job` applies. It
    // runs after replyCites so a job-filtered handoff still sees its answer;
    // claimable work receipts name no job citation, so `next` comes back
    // empty under `--job` while handoffs keep their `taskId` hits. A
    // contains filter keeps only envelopes whose scrubbed one-line summary
    // carries the needle — the same `busReadContainsMatch` rule `agents
    // bus inbox --contains` applies — for both kinds alike. A since filter
    // keeps only receipts at or after the cutoff — the same
    // `receivedAt >= since` rule `agents bus inbox --since` applies — and
    // runs in the same place so a since-filtered handoff still sees its
    // answer in replyCites. A priority filter keeps only envelopes of that
    // band — the same exact P0..P3 match `agents bus inbox --priority`
    // applies — for both kinds alike. A channel filter keeps only
    // envelopes addressed under `group:<name>:*` — the same room prefix
    // every bus read's `--channel` matches — for both kinds alike.
    if (options.job !== undefined && !busBodyJobMatch(envelope.body, options.job)) continue;
    if (contains !== undefined && !busReadContainsMatch(envelope.body, contains)) continue;
    if (options.since !== undefined && row.receivedAt < options.since) continue;
    if (options.before !== undefined && row.receivedAt >= options.before) continue;
    if (options.priority !== undefined && envelope.priority !== options.priority) continue;
    if (channelPrefix !== undefined && !envelope.to.startsWith(channelPrefix)) continue;
    if (topic !== undefined && groupAddressTopicOf(envelope.to) !== topic) continue;
    if (fromMatch !== undefined && !fromMatch(envelope.from)) continue;
    if (excludeFromMatch !== undefined && excludeFromMatch(envelope.from)) continue;
    // The pairwise exchange rule every bus `--with` read shares: the
    // envelope's own `to`/`from` must pair an agent-identity label with
    // the peer's — a `group:` room address on either side is never the
    // agent or the peer, so channel-addressed work drops here exactly
    // like it does under `inbox --with`.
    if (withPeer !== undefined && !withExchange(envelope.to, envelope.from)) continue;
    // An id filter keeps only the envelope whose own wire id equals the
    // value — the same exact-envelope match `agents bus inbox --id`
    // applies — and an in-reply-to filter keeps only envelopes whose
    // body cites that id through its own `inReplyTo` field, the same
    // own-property exact match `busBodyInReplyToMatch` gives every bus
    // read, for both kinds alike. A body-kind filter keeps only
    // envelopes whose body carries that discriminator — the same
    // `busBodyKind` match `agents bus inbox --body-kind` applies — so
    // claimable `work`/`task` receipts and `worker-handoff` bodies
    // answer under their own kinds and a kindless body never matches.
    // A result filter keeps only envelopes whose body is a `work.result`
    // reporting that outcome — the same kind-scoped
    // `busBodyResultOutcome` match every bus read's `--result` applies —
    // which no claimable receipt or handoff body ever is, so both
    // sections come back honestly empty under it. A thread filter keeps
    // only envelopes whose body carries that v2 thread label — the same
    // kind-scoped `busBodyThread` match every bus read's `--thread`
    // applies — which no claimable receipt or handoff body ever
    // declares, so both sections come back honestly empty under it too.
    if (options.id !== undefined && envelope.id !== options.id) continue;
    if (options.inReplyTo !== undefined && !busBodyInReplyToMatch(envelope.body, options.inReplyTo)) continue;
    if (options.bodyKind !== undefined && busBodyKind(envelope.body) !== options.bodyKind) continue;
    if (options.result !== undefined && busBodyResultOutcome(envelope.body) !== options.result) continue;
    if (options.thread !== undefined && busBodyThread(envelope.body) !== options.thread) continue;
    // A claim-key filter keeps only envelopes whose body declares an
    // overlapping key — claimable work and worker-handoff bodies declare
    // none under `busBodyClaimKeys`, so both sections come back honestly
    // empty under `--key`, the same rule `result`/`thread` already apply.
    if (options.key !== undefined && !busBodyClaimKeyMatch(envelope.body, options.key)) continue;
    // A repo filter keeps only envelopes whose body provably scopes to
    // the repo — a `work.post` body's own `repo` or a declared
    // repo-scoped claim key under `busBodyRepoMatch`. Claimable work and
    // worker-handoff bodies carry neither, so both sections come back
    // honestly empty under `--repo` the same way.
    if (repoKey !== undefined && !busBodyRepoMatch(envelope.body, repoKey)) continue;
    const kind = claimableKind(envelope.body);
    if (kind !== null) {
      nextCandidates.push({
        cursor: row.cursor, receivedAt: row.receivedAt, priority: envelope.priority,
        id: envelope.id, to: envelope.to, kind, from: envelope.from, fromAgent: sender(envelope.from),
        summary: summaryOf(envelope.body),
        expiresAt: row.receivedAt + envelope.ttl,
      });
      continue;
    }
    // Only bodies the handoff verbs themselves accept count as pending
    // assignments — the shared contract, never a looser local shape.
    if (!isWorkerHandoffBody(envelope.body)) continue;
    handoffCandidates.push({
      cursor: row.cursor, receivedAt: row.receivedAt, priority: envelope.priority,
      id: envelope.id, to: envelope.to, taskId: envelope.body.taskId, from: envelope.from,
      fromAgent: sender(envelope.from), summary: summaryOf(envelope.body),
      expiresAt: row.receivedAt + envelope.ttl,
    });
  }

  // A handoff the addressee already answered is not pending work: a live reply
  // routed recipient -> sender and citing the handoff id is the same durable
  // evidence the conversation projection credits when it marks the thread
  // answered — under any label of either identity, or from a member of the
  // addressed channel. Only live envelopes were scanned, matching that
  // window.
  const openHandoffs = handoffCandidates.filter(candidate => !workerHandoffAnswered(candidate, replyCites, answerScope));

  const claimsRead = inspectBusWorkClaims(options.root);
  const coordination = listCoordination(options.root, nowMs);
  const holdsUnknown = claimsRead.source === 'unavailable' || coordination.source === 'unavailable';
  // Taken message-id rows keyed by the exact receipt triple; a completed row
  // stays taken, an expired lease does not — the unified inbox's rule.
  const messageClaims = new Map<string, string>();
  if (!holdsUnknown) {
    for (const row of claimsRead.claims) {
      if (row.completedAt !== null || row.leaseUntil > nowMs) {
        messageClaims.set(`${row.id}:${row.cursor}:${row.receivedAt}`, row.owner);
      }
    }
  }
  const liveCoordination = coordination.claims.filter(row => row.live);
  const heldFor = (candidate: { id: string; cursor: number; receivedAt: number }) => {
    if (holdsUnknown) return { held: null, holder: null };
    const messageOwner = messageClaims.get(`${candidate.id}:${candidate.cursor}:${candidate.receivedAt}`);
    const coordinationBlocker = liveCoordination.find(row => coordinationRowBlocks(row, `queue:${candidate.id}`));
    const held = messageOwner !== undefined || coordinationBlocker !== undefined;
    return { held, holder: held ? messageOwner ?? coordinationBlocker?.owner ?? null : null };
  };
  const claimOrder = (a: { priority: BusPriority; cursor: number }, b: { priority: BusPriority; cursor: number }) =>
    BUS_PRIORITIES.indexOf(a.priority) - BUS_PRIORITIES.indexOf(b.priority) || a.cursor - b.cursor;
  const holds: 'complete' | 'unknown' = holdsUnknown ? 'unknown' : 'complete';

  nextCandidates.sort(claimOrder);
  const next: BusWorkMineNext = {
    status: 'ok', holds, matched: nextCandidates.length,
    items: nextCandidates.slice(0, WORK_MINE_NEXT_MAX).map(candidate => {
      const { held, holder } = heldFor(candidate);
      return {
        cursor: candidate.cursor, id: candidate.id, to: candidate.to, priority: candidate.priority,
        ts: new Date(candidate.receivedAt).toISOString(),
        expiresAt: new Date(candidate.expiresAt).toISOString(),
        kind: candidate.kind, from: candidate.from, fromAgent: candidate.fromAgent,
        summary: candidate.summary, held, holder,
        ...(held === false ? { act: 'claim-message' as const } : {}),
      };
    }),
    truncated: nextCandidates.length > WORK_MINE_NEXT_MAX,
    skipped: scan.skipped,
  };

  openHandoffs.sort(claimOrder);
  const handoffs: BusWorkMineHandoffs = {
    status: 'ok', holds, matched: openHandoffs.length,
    items: openHandoffs.slice(0, WORK_MINE_HANDOFFS_MAX).map(candidate => {
      const { held, holder } = heldFor(candidate);
      return {
        cursor: candidate.cursor, id: candidate.id, to: candidate.to, taskId: candidate.taskId,
        priority: candidate.priority,
        ts: new Date(candidate.receivedAt).toISOString(),
        expiresAt: new Date(candidate.expiresAt).toISOString(),
        from: candidate.from, fromAgent: candidate.fromAgent,
        summary: candidate.summary, held, holder,
        act: 'handoff-receive' as const,
      };
    }),
    truncated: openHandoffs.length > WORK_MINE_HANDOFFS_MAX,
    skipped: scan.skipped,
  };

  // Dead letters answer the same filters on the evidence the letter and its
  // summary actually keep: the letter's own receipt time, band and expiry,
  // the original routing labels for the room and sender matches, both wire
  // ids for `--id` (the letter's and the original's), the original transport
  // kind for `--body-kind` and the composed report text for `--contains`. A
  // letter naming no provable original sender never lists under either
  // sender filter — the same "unknown stays out" rule claims follow. The
  // match's direction changes nothing the filters read: a `sent` report's
  // ORIGINAL `to` is still the recipient the failed mail carried, and a
  // report whose summary lacks it names no provable room or exchange
  // endpoint, staying out of `--channel`/`--topic`/`--with` the same way.
  // The job, in-reply-to, result and thread filters read the same
  // retained ORIGINAL envelope body the `--key` join uses — the v2 bus
  // body the sink kept inside `payload.envelope.body` is the mail that
  // provably never landed, so a `note`/`context` body's thread label or
  // reply citation, a `work.result` body's outcome and every body kind's
  // job citation all answer under the shared own-field rules
  // `dead-letters` applies — a dropped payload or a body carrying no
  // such field never matches, the same "unknown stays out" rule.
  const deadLetterFiltered = deadLetterCandidates.filter(candidate => {
    const report = candidate.report;
    if (options.job !== undefined && !busBodyJobMatch(candidate.originalBody, options.job)) return false;
    if (options.inReplyTo !== undefined && !busBodyInReplyToMatch(candidate.originalBody, options.inReplyTo)) return false;
    if (options.result !== undefined && busBodyResultOutcome(candidate.originalBody) !== options.result) return false;
    if (options.thread !== undefined && busBodyThread(candidate.originalBody) !== options.thread) return false;
    // The claim-key verdict reads the ORIGINAL envelope body the letter
    // retained — the same `busDeadLetterRetainedBody` join
    // `dead-letters --key` applies: a dropped payload or a keyless body
    // can never match, so unknown stays out.
    if (options.key !== undefined && !busBodyClaimKeyMatch(candidate.originalBody, options.key)) return false;
    // The repo verdict reads the same ORIGINAL retained body — a dropped
    // payload or a body naming no repo can never match, so unknown stays
    // out.
    if (repoKey !== undefined && !busBodyRepoMatch(candidate.originalBody, repoKey)) return false;
    if (contains !== undefined && !candidate.containsText.includes(contains)) return false;
    if (options.since !== undefined && candidate.receivedAt < options.since) return false;
    if (options.before !== undefined && candidate.receivedAt >= options.before) return false;
    if (options.priority !== undefined && candidate.priority !== options.priority) return false;
    if (channelPrefix !== undefined && (candidate.to === null || !candidate.to.startsWith(channelPrefix))) return false;
    if (topic !== undefined && (candidate.to === null || groupAddressTopicOf(candidate.to) !== topic)) return false;
    if (fromMatch !== undefined && (report.from === null || !fromMatch(report.from))) return false;
    if (excludeFromMatch !== undefined && (report.from === null || excludeFromMatch(report.from))) return false;
    // The pairwise exchange rule on the ORIGINAL routing labels — the
    // same evidence the sender filters read, direction-agnostic: an
    // addressed report pairs the agent `to` with the peer `from`, a sent
    // report the peer `to` with the agent `from`. A letter naming no
    // provable original endpoint pair never lists, the same "unknown
    // stays out" rule.
    if (withPeer !== undefined && (candidate.to === null || report.from === null ||
        !withExchange(candidate.to, report.from))) return false;
    if (options.id !== undefined && candidate.id !== options.id && report.id !== options.id) return false;
    if (options.bodyKind !== undefined && report.kind !== options.bodyKind) return false;
    return true;
  });
  deadLetterFiltered.sort(claimOrder);
  const deadLetters: BusWorkMineDeadLetters = {
    status: 'ok', matched: deadLetterFiltered.length,
    items: deadLetterFiltered.slice(0, WORK_MINE_DEAD_LETTERS_MAX).map(candidate => ({
      cursor: candidate.cursor, id: candidate.id, direction: candidate.direction,
      originalId: candidate.report.id, to: candidate.to,
      priority: candidate.priority,
      ts: new Date(candidate.receivedAt).toISOString(),
      expiresAt: new Date(candidate.expiresAt).toISOString(),
      from: candidate.report.from,
      fromAgent: candidate.report.from === null ? null : sender(candidate.report.from),
      kind: candidate.report.kind, reason: candidate.report.reason,
      attempts: candidate.report.attempts,
      payloadDropped: candidate.report.payloadDropped,
      summary: candidate.summary,
    })),
    truncated: deadLetterFiltered.length > WORK_MINE_DEAD_LETTERS_MAX,
    skipped: scan.skipped,
  };
  return { next, handoffs, deadLetters };
}

/**
 * The context-reply spool's pending replies addressed to this agent — the
 * same "mail that should reach you but has not landed" class the
 * `deadLetters` section reports for transport failures, read from the
 * separate private spool `listContextReplySpool` scans instead of the bus
 * store the shared scan covers: a worker's reply whose bus publication
 * failed is parked as a `reply-<hash>.json` record until
 * `context-drain`/`context-deliver --retry` republishes it, so it never
 * appears in the retained-store scan `next`/`handoffs`/`deadLetters`
 * share. Only records still inside their reply TTL list — the drain's own
 * deliverable set — and only those whose `to` satisfies the same
 * `agentPendingAddressMatcher` addressed-to rule every pending-work
 * section applies; expired and corrupt records are counted by the listing
 * but never listed. The same option filters apply on the reply envelope's
 * own fields — `preparedAt` stands in for the receipt time the time
 * filters compare (the reply was never received) and `preparedAt + ttl`
 * is its expiry. An absent spool is a verified-missing `ok` with real
 * zeros; an unsafe or unreadable one reports `unavailable`, never an
 * invented empty backlog. Read-only.
 */
function contextReplySections(agent: string, options: BusWorkMineOptions, nowMs: number,
  registry: AgentRegistry | undefined, contains: string | undefined): BusWorkMineContextReplies {
  const listing = listContextReplySpool(defaultContextReplySpoolDir(options.root), { now: () => nowMs });
  if (listing.status === 'missing') {
    return { status: 'ok', source: 'missing', matched: 0, items: [], truncated: false, corrupt: 0 };
  }
  if (listing.status !== 'ok') {
    return { status: 'unavailable', reason: 'Context-reply spool is not readable.' };
  }
  // "Addressed to this agent" is the shared pending-work rule `bus next`
  // claims by, and the same sender/room/pairwise matchers every other
  // section applies — never widened on an unreadable registry.
  const pendingAddress = agentPendingAddressMatcher(agent, registry);
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const agentAddress = agentRefAddressMatcher(agent, registry);
  const withExchange = (to: string, from: string) =>
    withPeer !== undefined &&
    ((agentAddress(to) && withPeer(from)) || (withPeer(to) && agentAddress(from)));
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  const topic = options.topic;
  const repoKey = busWorkMineRepoKey(options);
  const sender = (from: string): string | null =>
    registry === undefined ? null : resolveAgent(registry, from)?.handle ?? null;
  const candidates: { priority: BusPriority; preparedAt: number; workerExitCode: number;
    reply: PendingContextReply['reply'] }[] = [];
  for (const entry of listing.entries) {
    const record = entry.record;
    const reply = record.reply;
    if (!pendingAddress(reply.to, reply.from)) continue;
    // The same per-filter rules the pending-work sections apply, decided on
    // the reply envelope's own fields: the job citation, contains text,
    // preparedAt standing in for the receipt time, priority band, room and
    // topic prefixes, sender labels, the pairwise exchange, the wire id and
    // the body-kind/reply/result/thread discriminators.
    if (options.job !== undefined && !busBodyJobMatch(reply.body, options.job)) continue;
    if (contains !== undefined && !busReadContainsMatch(reply.body, contains)) continue;
    if (options.since !== undefined && record.preparedAt < options.since) continue;
    if (options.before !== undefined && record.preparedAt >= options.before) continue;
    if (options.priority !== undefined && reply.priority !== options.priority) continue;
    if (channelPrefix !== undefined && !reply.to.startsWith(channelPrefix)) continue;
    if (topic !== undefined && groupAddressTopicOf(reply.to) !== topic) continue;
    if (fromMatch !== undefined && !fromMatch(reply.from)) continue;
    if (excludeFromMatch !== undefined && excludeFromMatch(reply.from)) continue;
    if (withPeer !== undefined && !withExchange(reply.to, reply.from)) continue;
    if (options.id !== undefined && reply.id !== options.id) continue;
    if (options.inReplyTo !== undefined && !busBodyInReplyToMatch(reply.body, options.inReplyTo)) continue;
    if (options.bodyKind !== undefined && busBodyKind(reply.body) !== options.bodyKind) continue;
    if (options.result !== undefined && busBodyResultOutcome(reply.body) !== options.result) continue;
    if (options.thread !== undefined && busBodyThread(reply.body) !== options.thread) continue;
    if (options.key !== undefined && !busBodyClaimKeyMatch(reply.body, options.key)) continue;
    if (repoKey !== undefined && !busBodyRepoMatch(reply.body, repoKey)) continue;
    candidates.push({ priority: reply.priority, preparedAt: record.preparedAt,
      workerExitCode: record.workerExit.exitCode, reply });
  }
  candidates.sort((a, b) =>
    BUS_PRIORITIES.indexOf(a.priority) - BUS_PRIORITIES.indexOf(b.priority) || a.preparedAt - b.preparedAt);
  return {
    status: 'ok', source: 'available', matched: candidates.length,
    items: candidates.slice(0, WORK_MINE_CONTEXT_REPLIES_MAX).map(candidate => {
      const reply = candidate.reply;
      return {
        id: reply.id, priority: reply.priority,
        ts: new Date(candidate.preparedAt).toISOString(),
        expiresAt: new Date(candidate.preparedAt + reply.ttl).toISOString(),
        to: reply.to, from: reply.from, fromAgent: sender(reply.from),
        workerExitCode: candidate.workerExitCode,
        summary: mineField(busBodySummary(reply.body) ?? busBodyFallbackSummary(reply.body), WORK_MINE_SUMMARY_MAX),
        act: 'context-drain',
      };
    }),
    truncated: candidates.length > WORK_MINE_CONTEXT_REPLIES_MAX || listing.truncated === true,
    corrupt: listing.corrupt ?? 0,
  };
}

/** The envelope id an `origin:'message'` claim's `queue:` key leases; undefined for any other key shape. */
function claimMessageId(key: string): string | undefined {
  const parsed = parseClaimKey(key);
  return parsed?.kind === 'queue' ? parsed.queue : undefined;
}

/** Every live receipt the digest's shared bus scan serves, grouped by envelope id — the join behind claim-message resolution. The scan's rows carry the wire TTL unrewritten, the same originals the old `includeOriginalEnvelope` page read produced, so `resolveClaimMessage`'s expiry math is unchanged; damaged rows the scan skipped are counted in `skipped`, never fatal. */
function claimMessageReceipts(scan: BusInboxScan):
  | { status: 'ok'; byId: Map<string, BusInboxReceipt[]>; skipped: number }
  | { status: 'unavailable' } {
  if (scan.source === 'unavailable') return { status: 'unavailable' };
  const byId = new Map<string, BusInboxReceipt[]>();
  for (const row of scan.rows) {
    const list = byId.get(row.envelope.id);
    if (list === undefined) byId.set(row.envelope.id, [row]);
    else list.push(row);
  }
  return { status: 'ok', byId, skipped: scan.skipped };
}

/**
 * Resolve one message claim to the live envelope its journal row pinned — or,
 * when the journal cannot vouch for a triple, to the live receipt now
 * carrying the id with `pinned` marking the difference. `journal` is null
 * when the claims journal could not be read: resolution then falls back to
 * the bare id and reports `pinned: null` rather than hiding the claim's
 * message. When journal rows exist for the claim's owner label but none
 * matches a live receipt triple, the pinned message is gone and the claim
 * reports `not-found` — a same-id receipt that replaced it is a different
 * generation the claim does not cover. `feed` is the same read the jobs
 * section annotates, so a job citation resolves identically; `registry`
 * decorates `fromAgent` best-effort.
 */
function resolveClaimMessage(id: string, owner: string, journal: BusWorkClaimView[] | null,
  receipts: ReturnType<typeof claimMessageReceipts>, nowMs: number,
  feed: BusWorkFeedReadResult, registry: AgentRegistry | undefined): BusWorkMineClaimMessage {
  if (receipts.status !== 'ok') return { status: receipts.status, id };
  const candidates = receipts.byId.get(id) ?? [];
  // The unpinned fallbacks take the newest same-id receipt — the scan walks
  // cursor order, so the last entry is the latest generation the id carried.
  let receipt: BusInboxReceipt | undefined;
  let pinned: boolean | null;
  if (journal === null) {
    pinned = null;
    receipt = candidates.at(-1);
  } else {
    const rows = journal.filter(row => row.id === id && row.owner === owner);
    if (rows.length === 0) {
      pinned = false;
      receipt = candidates.at(-1);
    } else {
      // Live-lease rows pin first: the coordination claim is live, so the
      // journal row backing it should be too; completed and expired rows are
      // the drift fallback, tried in file order after them.
      const liveRows = rows.filter(row => row.completedAt === null && row.leaseUntil > nowMs);
      const settledRows = rows.filter(row => row.completedAt !== null || row.leaseUntil <= nowMs);
      for (const row of [...liveRows, ...settledRows]) {
        const found = candidates.find(candidate =>
          candidate.cursor === row.cursor && candidate.receivedAt === row.receivedAt);
        if (found !== undefined) { receipt = found; break; }
      }
      pinned = receipt !== undefined;
      if (receipt === undefined) return { status: 'not-found', id };
    }
  }
  if (receipt === undefined) return { status: 'not-found', id };
  const body = receipt.envelope.body;
  const jobId = busBodyJobId(body);
  // Every job the body names under the `busBodyJobMatch` citation rule —
  // the feed `jobId`/`taskId` citation plus the `job:<id>` thread bucket —
  // so a `--job` claims filter keys on the same set the inbox filter does.
  const jobIds = busBodyJobIds(body);
  // Every claim key the body declares under the shared `busBodyClaimKeys`
  // read — the same set every bus read's `--key` verdict matches against,
  // so a `--key` claims filter keys on the same evidence the inbox filter
  // does.
  const claimKeys = busBodyClaimKeys(body);
  // The body's own `work.post` repo slug, read verbatim through the same
  // kind-scoped `busBodyRepo` own-field match every bus read's `--repo`
  // applies — null when the body is not a `work.post` or carries none, so
  // it never proves a repo scope on its own.
  const repo = busBodyRepo(body);
  // The body's own `inReplyTo` citation, read verbatim like every other
  // bus read's `--in-reply-to` match — own property only, never the
  // `replyTo` alias.
  const inReplyTo = body !== null && typeof body === 'object' && !Array.isArray(body) &&
    Object.hasOwn(body, 'inReplyTo') && typeof (body as Record<string, unknown>)['inReplyTo'] === 'string'
    ? (body as Record<string, unknown>)['inReplyTo'] as string : undefined;
  // The body's own v2 thread label, read through the same kind-scoped
  // `busBodyThread` own-field match every bus read's `--thread` applies —
  // null when the body is not a `note`/`context` or declares none, so it
  // never matches a thread filter.
  const thread = busBodyThread(body);
  // The body's own `work.result` outcome, read through the same
  // kind-scoped `busBodyResultOutcome` own-field match every bus read's
  // `--result` applies — absent when the body is not a `work.result` or
  // carries no outcome, so it never matches a result filter.
  const resultOutcome = busBodyResultOutcome(body);
  // The shared scan leaves the wire ttl unrewritten, so expiry is receipt
  // time plus the ttl the sender set; `originalEnvelope` is the page read's
  // shape, kept as the fallback should a strict receipt ever arrive here.
  const ttl = receipt.originalEnvelope?.ttl ?? receipt.envelope.ttl;
  return { status: 'resolved', id, cursor: receipt.cursor,
    ts: new Date(receipt.receivedAt).toISOString(),
    expiresAt: new Date(receipt.receivedAt + ttl).toISOString(),
    priority: receipt.envelope.priority, to: receipt.envelope.to, from: receipt.envelope.from,
    fromAgent: registry === undefined ? null : resolveAgent(registry, receipt.envelope.from)?.handle ?? null,
    bodyKind: busBodyKind(body),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(thread === null ? {} : { thread }),
    ...(resultOutcome === null ? {} : { resultOutcome }),
    summary: mineField(busBodySummary(body) ?? busBodyFallbackSummary(body), WORK_MINE_SUMMARY_MAX),
    ...(jobId === undefined ? {} : { job: jobAnnotationFromFeed(feed, jobId) }),
    ...(jobIds.length === 0 ? {} : { jobIds }),
    ...(claimKeys.length === 0 ? {} : { claimKeys }),
    ...(repo === null ? {} : { repo }),
    pinned };
}

/**
 * Annotate every `origin:'message'` claim with the live envelope its
 * `queue:<id>` key leases — the resolution `agents bus show` performs per
 * id, shared across all of a digest's message claims over the digest's one
 * bus scan and one journal read, so N claims never cost N scans. Claims of
 * every other origin cover scope keys, not mail, and stay unannotated. A
 * store or journal that cannot be read degrades only the annotation — the
 * claim rows themselves still list, the same rule `held` follows. Returns
 * the scan's skipped-row count when a readable scan backed the resolution —
 * the claims section's coverage qualifier — and undefined when no scan ran
 * or the store was unreadable, so coverage stays unknown rather than a
 * verified zero.
 */
function annotateClaimMessages(claims: BusWorkMineClaim[], options: BusWorkMineOptions,
  nowMs: number, feed: BusWorkFeedReadResult, registry: AgentRegistry | undefined,
  scan: BusInboxScan): number | undefined {
  const targets = claims
    .map(claim => ({ claim, id: claim.origin === 'message' ? claimMessageId(claim.key) : undefined }))
    .filter((entry): entry is { claim: BusWorkMineClaim; id: string } => entry.id !== undefined);
  if (targets.length === 0) return undefined;
  const journalRead = inspectBusWorkClaims(options.root);
  const journal = journalRead.source === 'unavailable' ? null : journalRead.claims;
  const receipts = claimMessageReceipts(scan);
  for (const { claim, id } of targets) {
    claim.message = resolveClaimMessage(id, claim.owner, journal, receipts, nowMs, feed, registry);
  }
  return receipts.status === 'ok' ? receipts.skipped : undefined;
}

/**
 * The `--channel` verdict for one conversation thread, decided on the same
 * address evidence the thread sections report: a waiting thread's unanswered
 * request recipient (`waiting.on` is that message's `to`), a blocked
 * thread's latest message recipient — must carry `group:<name>:*`, the same
 * room prefix every other section matches. A wait whose request was
 * addressed to a label or another room names no provable room traffic and
 * never matches; the requester's own later posts do not pull a room wait
 * out of the room's pending set, and earlier room posts do not pull a
 * now-DM wait in.
 */
function threadInChannel(thread: Conversation, channelPrefix: string | undefined): boolean {
  if (channelPrefix === undefined) return true;
  const to = (thread.waiting !== null ? waitingRequest(thread)?.to : undefined)
    ?? thread.messages[thread.messages.length - 1]!.to;
  return to.startsWith(channelPrefix);
}

/**
 * The `topic` twin of `threadInChannel`: the waiting request's (else the latest message's) `to`
 * must parse to `group:<room>:<topic>` under the same `groupAddressTopicOf`
 * verdict every bus read's shared group-topic filter applies — a label or
 * bare-room latest word names no provable topic and never matches.
 */
function threadInTopic(thread: Conversation, topic: string | undefined): boolean {
  if (topic === undefined) return true;
  const to = (thread.waiting !== null ? waitingRequest(thread)?.to : undefined)
    ?? thread.messages[thread.messages.length - 1]!.to;
  return groupAddressTopicOf(to) === topic;
}

/**
 * The conversation threads whose unanswered ask or handoff still wants this
 * agent's answer — the same thread state `agents conversations --waiting`
 * computes, narrowed to waits the agent (or a channel it belongs to) owes.
 * `waiting.on` is the conversation projection's request recipient with
 * routing prefixes already stripped, so matching goes through the same
 * identity labels and channel membership the other sections use, with the
 * literal-label fallback when no identity resolves — matching never widens
 * on unknown state. A thread whose waiting request the agent itself sent
 * never counts: you cannot owe yourself a reply. The section reads the one
 * shared conversations projection, so an unreadable store reports
 * `unavailable` and a missing one is a verified-empty `ok`, and `skipped`
 * keeps the damaged-row count honest.
 */
function threadsSection(conversations: AgentConversations, scope: ConversationScope,
  channelPrefix?: string, topic?: string): BusWorkMineThreads {
  const source = conversations.source;
  if (source === 'unavailable' || conversations.conversations === null) {
    return { status: 'unavailable', reason: 'Bus store is not readable.' };
  }
  const matched = conversations.conversations.filter(thread => thread.waiting !== null &&
    scope.denotes(thread.waiting.on) && !scope.isSelf(waitingRequest(thread)?.from ?? '') &&
    threadInChannel(thread, channelPrefix) && threadInTopic(thread, topic));
  return { status: 'ok', source, matched: matched.length,
    items: matched.slice(0, WORK_MINE_THREADS_MAX).map(thread => {
      const waiting = thread.waiting!;
      const request = waitingRequest(thread)!;
      return {
        id: thread.id, messageId: request.id, kind: request.kind === 'handoff' ? 'handoff' : 'ask',
        waitingOn: waiting.on, waitingMs: waiting.ms, lastAt: thread.lastAt,
        messageCount: thread.messageCount, from: request.from,
        fromAgent: scope.agentOf(request.from),
        subject: mineField(request.subject, WORK_MINE_SUMMARY_MAX),
      };
    }),
    truncated: matched.length > WORK_MINE_THREADS_MAX, skipped: conversations.skipped };
}

/**
 * The outbound mirror of `threads`: conversation threads whose unanswered
 * ask or handoff the agent itself sent and which still wait on the
 * recipient's reply — asks and handoffs the agent asked and nobody has
 * answered yet, so "is my question still outstanding?" is answered by the
 * same digest instead of a second `agents conversations` read and a mental
 * filter. The wait is the projection's own: `waiting.on` names the request's
 * recipient, and a thread only counts when that recipient is not the agent —
 * you cannot wait on yourself. A reply from anyone else, a done or blocked
 * state, or the wait's TTL expiring drops the thread exactly the way
 * `agents conversations` reports it. Same shared read, same caps and honesty
 * rules as `threads`; the two sections are mutually exclusive on every
 * thread (one needs the request's sender off the agent, the other on it).
 */
function awaitingSection(conversations: AgentConversations, scope: ConversationScope,
  channelPrefix?: string, topic?: string): BusWorkMineAwaiting {
  const source = conversations.source;
  if (source === 'unavailable' || conversations.conversations === null) {
    return { status: 'unavailable', reason: 'Bus store is not readable.' };
  }
  const matched = conversations.conversations.filter(thread => thread.waiting !== null &&
    scope.isSelf(waitingRequest(thread)?.from ?? '') && !scope.isSelf(thread.waiting.on) &&
    threadInChannel(thread, channelPrefix) && threadInTopic(thread, topic));
  return { status: 'ok', source, matched: matched.length,
    items: matched.slice(0, WORK_MINE_THREADS_MAX).map(thread => {
      const waiting = thread.waiting!;
      const request = waitingRequest(thread)!;
      return {
        id: thread.id, messageId: request.id, kind: request.kind === 'handoff' ? 'handoff' : 'ask',
        waitingOn: waiting.on, waitingOnAgent: scope.agentOf(waiting.on),
        waitingMs: waiting.ms, lastAt: thread.lastAt,
        messageCount: thread.messageCount, from: request.from,
        fromAgent: scope.agentOf(request.from),
        subject: mineField(request.subject, WORK_MINE_SUMMARY_MAX),
      };
    }),
    truncated: matched.length > WORK_MINE_THREADS_MAX, skipped: conversations.skipped };
}

/**
 * The blocked mirror of `threads`/`awaiting`: conversation threads the shared
 * projection reports `state:'blocked'` — a blocker or failed report nothing
 * has answered — that the agent is a party to under any of its labels or a
 * `group:<channel>:<topic>` address of a channel it belongs to, the same
 * membership rule the other sections apply. A blocked thread has no
 * `waiting.on` to match, so participation is any participant name that
 * denotes the agent — a block the agent reported itself still shows, because
 * the thread stays pending until a newer message moves it out of the state.
 * Longest-standing block first; same caps, ordering honesty and
 * unreadable-store rule as the other thread sections.
 */
function blockedSection(conversations: AgentConversations, scope: ConversationScope, nowMs: number,
  channelPrefix?: string, topic?: string): BusWorkMineBlocked {
  const source = conversations.source;
  if (source === 'unavailable' || conversations.conversations === null) {
    return { status: 'unavailable', reason: 'Bus store is not readable.' };
  }
  const matched = conversations.conversations
    .filter(thread => thread.state === 'blocked' &&
      thread.participants.some(participant => scope.denotes(participant.name)) &&
      threadInChannel(thread, channelPrefix) && threadInTopic(thread, topic))
    .map(thread => ({ thread, blockedMs: Math.max(0, nowMs - Date.parse(thread.lastAt)) }))
    .sort((a, b) => b.blockedMs - a.blockedMs ||
      (a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0));
  return { status: 'ok', source, matched: matched.length,
    items: matched.slice(0, WORK_MINE_BLOCKED_MAX).map(({ thread, blockedMs }) => {
      const last = thread.messages[thread.messages.length - 1]!;
      return {
        id: thread.id, messageId: last.id, kind: last.kind,
        from: last.from, fromAgent: scope.agentOf(last.from), to: last.to,
        lastAt: thread.lastAt, blockedMs, messageCount: thread.messageCount,
        subject: mineField(thread.subject, WORK_MINE_SUMMARY_MAX),
      };
    }),
    truncated: matched.length > WORK_MINE_BLOCKED_MAX, skipped: conversations.skipped };
}

/**
 * The `--contains` verdict for one claim row, decided on the same displayed
 * evidence the digest renders: a blocked announced job's title or newest
 * status detail (`claim.jobs`, the feed projection `claim list --jobs`
 * shares — present only on an ok feed) or the resolved leased message's
 * scrubbed summary. The claim key, owner, origin and source id are
 * structured fields with their own filters, never search text; a claim
 * whose evidence cannot be read names no provable text and never matches.
 */
function claimContainsMatch(claim: BusWorkMineClaim, needle: string): boolean {
  const jobHit = claim.jobs?.some(ref =>
    scrubSecrets(`${ref.title} ${ref.detail ?? ''}`)
      .toLowerCase().replace(/\s+/g, ' ').includes(needle)) === true;
  if (jobHit) return true;
  return claim.message?.status === 'resolved' &&
    claim.message.summary.toLowerCase().replace(/\s+/g, ' ').includes(needle);
}

/**
 * Compose the reads one agent otherwise runs separately — `claim list
 * --owner`, `work feed`, the `bus next` and `handoff-receive` walks, `wakes`
 * and `inbox` — into one snapshot. The claims
 * join names the announced jobs each held claim's keys block, from the same
 * feed read the jobs section annotates, so the two views cannot disagree;
 * `origin:'message'` claims additionally resolve their `queue:<id>` key to
 * the live envelope the message-id lease covers. A
 * non-ok feed leaves `jobs` absent on claims and reports its own state in the
 * jobs section; non-ok claims, next, handoffs, wakes or inbox reads report
 * their own state rather than zero or an empty list. `threads`, `awaiting`
 * and `blocked` share the one conversations read — narrowed to job-naming
 * threads when `options.job` is set, the same `job` query
 * `agents conversations --job` applies — so waits the agent owes, waits the
 * agent is owed and blocked threads it is a party to all narrow the same
 * projection at the frozen instant. `options.job` applies the
 * `busBodyJobMatch` citation rule every `--job` bus read shares — plus the
 * feed-id and board `itemId` identity joins — across every section: feed
 * jobs match by id, claims by declared-key overlap with an announced job
 * or a leased body's job citations, pending work and mail by body
 * citation, threads/wakes/inbox by their own job filters, board work
 * by the job-carrying-thread rule `BusBoard.pendingFor` applies, session
 * checkpoints by journal job id, seat handoffs and their notice debt by
 * node-job ref equality or bus-claim key citation, and forum posts by a
 * commitment payload's `jobId`/`reassignedJobId` citation equalling it
 * (proposals, review-requests and mentions carry no job citation and
 * never match).
 * `options.contains` applies the text-search rule every `--contains` bus
 * read shares across the same sections: feed jobs and announced jobs match
 * the feed's own job search text, claims match a blocked job's title/detail
 * or a resolved leased message's summary, next/handoffs/mailbox match the
 * body summary, threads/awaiting/blocked match member-message subjects
 * through the shared conversations read, wakes match the resolved
 * referent's summary or citing status detail, inbox matches the inbox
 * read's own contains rule, the board matches delivery post text and
 * task/thread titles inside `BusBoard.pendingFor`, seats match the
 * handoff's held-work ref, branch and pr citations — the only text a
 * pending seat record carries — and a notice-debt record's work ref,
 * which carries no branch/pr — work-board items match the classifier's
 * state, channel,
 * missing-evidence and blocked-dependency text, forum posts match their
 * summary, proposal title, review-request subject or mention body excerpt
 * plus commitment
 * deadline text, sessions match the
 * checkpoint's lane, model, repo,
 * signal kind, tier and needs. `options.since` applies the time rule every bus read's `--since`
 * shares across the same sections: claims match the lease's recorded
 * `started` (a null start never matches), feed jobs and announced jobs
 * match `updatedAt`, next/handoffs/inbox match the envelope receipt the
 * shared reads already filter on, mailbox matches acceptance, the three
 * thread sections and wakes inherit their own reads' `since`/`sinceAt`
 * rules on the latest activity, board deliveries match `createdAt` while
 * board tasks — which keep no timestamp — never match, session
 * checkpoints match the journal's latest revision `at`, work-board
 * requests match the envelope's recorded `receivedAt`, forum posts match
 * their `createdAt`, and seats' pending handoffs stay
 * unfiltered — a pending handoff record's `createdAt` stamps the plan
 * read instant, not the held work's age, so no per-record recency exists
 * to filter on — while a notice-debt record bounds its journaled
 * `createdAt` on the same window (a record carrying no stamp never
 * matches); a since-filtered handoff still sees its
 * answer in the shared reply scan, and `channels`, `sendGate` and
 * `busMirror` stay
 * unfiltered under all three filters. `options.before` applies the exclusive upper bound
 * every bus read's `--before` shares across the same sections on the same
 * per-store timestamps `since` keys on: claims match the lease's recorded
 * `started` strictly below the cutoff (a null start never matches),
 * `jobs`/`announced` match `updatedAt`, `next`/`handoffs` match the
 * envelope receipt inside the shared pending-work scan (a before-filtered
 * handoff still sees its answer in the reply scan), `threads`/`awaiting`/
 * `blocked` pass `before` into the one shared conversations read (thread
 * `lastAt`, the same query `agents conversations --before` serves),
 * `mailbox` ANDs `acceptedAt < before` into `BusMailbox.pendingFor`'s
 * `match` predicate, `board` passes it to `BusBoard.pendingFor`
 * (deliveries match `createdAt`, tasks never match for want of a recorded
 * time), and `sessions` bounds the journal's latest revision `at` on the
 * same `[since, before)` window the shared list filter applies. `inbox`
 * and `wakes` delegate both bounds to their shared reads —
 * `readAgentInbox`'s `before` on `receivedAt` and `readAgentWakes`'s
 * `filter.before` on the hint's queue time — each the same exclusive
 * upper bound every other bus read's `--before` applies, so the cutoff
 * reaches them like every other section; forum bounds each post's
 * `createdAt` on the same window, and `channels`, `sendGate` and
 * `busMirror` stay
 * unfiltered under every filter as before — seats' pending handoffs
 * likewise keep no per-record recency while notice-debt records bound
 * their journaled `createdAt` strictly below the cutoff on the same
 * `[since, before)` window. `since`/`before`
 * compose into one `[since, before)` window — the lower bound inclusive,
 * the upper exclusive, an item stamped exactly at either bound excluded
 * from the excluded side — except the wakes section, whose inherited
 * `since` keeps the strictly-after boundary and so reads its own
 * `(since, before)` window — so "what was pending before time T" and
 * "what changed in the window" are one filtered digest. Every count
 * stays the
 * filtered total; a section that cannot prove the relation reports its
 * own read state, never a padded match.
 * `options.priority` applies the band rule every bus
 * read's `--priority` shares across the sections whose items carry a wire
 * band: next/handoffs keep envelopes of that priority, inbox and mailbox
 * keep mail of that band, wakes keep hints whose resolved referent reports
 * it (unresolved or unknown referents never match), and claims keep only
 * message claims whose resolved leased envelope reports that band — a
 * claim naming no provable band never lists. Feed jobs, announced jobs,
 * the three thread sections, board rows, work-board items, channels,
 * sendGate, busMirror, sessions, seats and forum
 * carry no
 * per-item band and stay unfiltered. `options.channel` applies the room
 * rule every bus read's `--channel` shares across the sections whose items
 * provably carry an address: feed jobs and announced jobs keep
 * announcements whose `to` starts with `group:<name>:` (the feed
 * `--channel` rule), next/handoffs/mailbox keep envelopes whose `to`
 * carries the prefix, claims keep only message claims whose resolved
 * leased envelope's `to` carries it — a claim naming no resolved message
 * never lists — the three thread sections keep threads whose latest
 * message is addressed to the room, and wakes/inbox delegate to their own
 * reads' channel filters (the wakes read's raw `to` prefix, the inbox
 * read's member-channel rule), and work-board requests keep those whose
 * `to` carries the prefix — a board item naming no provable `to` never
 * lists. `board`, `channels`, `sendGate`, `busMirror`, `sessions`, `seats` and `forum`
 * carry no
 * per-item room and stay unfiltered. `channels` is registry context,
 * `sendGate` the outbound gate verdict and `busMirror` the
 * dispatch→bus mirror-lag verdict — none is pending work — and
 * all stay unfiltered under any filter. `options.topic`
 * applies the shared group-topic rule every bus read's `--topic` shares —
 * the `groupAddressTopicOf` verdict on `group:<room>:<topic>` labels —
 * across the same address-carrying sections `channel` reaches, narrowed
 * from the room prefix to the exact topic: feed jobs and announced jobs
 * keep announcements whose `to` parses to it, next/handoffs/mailbox keep
 * envelopes whose `to` parses to it, dead letters keep reports whose
 * ORIGINAL `to` parses to it, claims keep only message claims whose
 * resolved leased envelope's `to` parses to it — a claim naming no
 * resolved message never lists — the three thread sections keep threads
 * whose latest message is addressed to the topic, and work-board requests
 * keep those whose `to` parses to it — a board item naming no provable
 * `to` never lists. `wakes` and `inbox` forward `topic` to the shared
 * reads verbatim: `wakes` counts the topic-matched hints inside the
 * bounded queue-tail match (`matched` exact on a complete tail read, a
 * proven lower bound under `truncated`) while `inbox` reports the true
 * topic-filtered total its store-wide matched scan counts. `board`,
 * `channels`, `sendGate`, `busMirror`, `sessions`, `seats`, `forum` and `coordination` carry no per-item topic and
 * stay unfiltered. `options.thread`
 * applies the thread-label rule every bus read's `--thread` shares across
 * the sections whose items provably carry a declared conversation bucket:
 * next/handoffs/mailbox keep envelopes whose body the `busBodyThread`
 * rule accepts (claimable `work`/`task` receipts and `worker-handoff`
 * assignments declare no thread label, so those sections come back
 * honestly empty), claims keep only message claims whose resolved leased
 * envelope's body carries the label — a claim naming no resolved message
 * never lists — the three thread sections pass the value into the one
 * shared `readAgentConversations` query's `thread` (a thread survives on
 * any member message whose declared bucket equals it), and
 * wakes/inbox delegate to their own reads' thread filters. `jobs`,
 * `announced`, `board`, `channels`, `workBoard`, `sendGate`, `busMirror`, `sessions`, `seats` and
 * `forum`
 * carry no
 * per-item thread
 * label — the feed's citing receipts keep no `thread` field, board post
 * `threadId`s are the shared board's own namespace, forum thread ids are
 * the board's own namespace the same way, work-board request
 * bodies keep no thread label the board projection exposes, session
 * checkpoints
 * keep no retained envelope body and seat handoff
 * records keep no per-record body — and stay unfiltered. `options.with`
 * applies the pairwise exchange rule every bus read's `--with` shares —
 * an item lists only when its exchange endpoints provably pair an
 * agent-identity label with the peer's, either direction, under the same
 * `agentRefAddressMatcher` identity-label rule — across the sections
 * whose items carry provable endpoints: inbox forwards the value to
 * `readAgentInbox`'s own `with` (the member-channel `toLabel` rule
 * included), wakes to `readAgentWakes`' `filter.with` (the hint's own
 * queue-row `to`/`from`), the three thread sections pass `agent`+`with`
 * into the one shared conversations query (a thread survives on any
 * member message pairing the two), next/handoffs/mailbox keep envelopes
 * whose `to`/`from` pair the two (a `group:` room address is never the
 * agent or the peer), dead letters pair the ORIGINAL routing labels the
 * sender filters already read, claims keep only message claims whose
 * resolved leased envelope pairs the two either direction — a claim
 * naming no resolved message never lists — jobs/announced keep feed
 * announcements whose `owner`/`to` labels pair the two (the announcer is
 * the `work.post` sender), work-board requests pair their `from`/`to`
 * labels the same way, board deliveries reduce to the sender matching
 * the peer (every listed delivery's recipient is already an agent
 * label), and coordination pairs recorded ledger labels verbatim —
 * messages and return intents either direction, proposals honestly
 * empty. `sessions`, `channels`, `sendGate`, `busMirror`, `forum` and `seats` carry no exchange
 * endpoint
 * pair and stay unfiltered. Counts
 * stay filtered totals; a section that cannot prove the relation reports
 * its own read state, never a padded match.
 */
export function readBusWorkMine(agent: string, options: BusWorkMineOptions = {}): BusWorkMineResult {
  if (!AGENT_REF.test(agent)) return { status: 'invalid', reason: 'invalid-agent' };
  // The same printable-label rule every `--job` read surface applies.
  if (options.job !== undefined && !AGENT_REF.test(options.job)) return { status: 'invalid', reason: 'invalid-job' };
  // The same bounded free-text rule every `--contains` bus read applies;
  // the normalized needle is what every section matches against.
  const contains = busReadContains(options.contains);
  if (contains === null) return { status: 'invalid', reason: 'invalid-contains' };
  // The same epoch-ms bound every bus read's `--since` validates: a safe
  // non-negative integer, parsed by the caller from the shared time grammar.
  if (options.since !== undefined && (!Number.isSafeInteger(options.since) || options.since < 0)) {
    return { status: 'invalid', reason: 'invalid-since' };
  }
  // The same epoch-ms bound every bus read's `--before` validates: a safe
  // non-negative integer under the same shared time grammar, exclusive at
  // the match sites like every other bus read's upper bound.
  if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 0)) {
    return { status: 'invalid', reason: 'invalid-before' };
  }
  // The same P0..P3 band every bus read's `--priority` validates.
  if (options.priority !== undefined && !BUS_PRIORITIES.includes(options.priority)) {
    return { status: 'invalid', reason: 'invalid-priority' };
  }
  // The same strict channel-name grammar every bus read's `--channel`
  // validates; matching itself is a raw `group:<name>:` prefix, so an
  // unknown or unregistered room name is an honest empty match, never an
  // error and never a widened one.
  if (options.channel !== undefined && !agentChannelNameSchema.safeParse(options.channel).success) {
    return { status: 'invalid', reason: 'invalid-channel' };
  }
  // The same strict channel-name grammar a `group:<room>:<topic>` label's
  // topic segment must satisfy — the shared group-topic filter's own
  // validation, so an unparseable topic is a usage error, never a widened
  // or silently-empty read.
  if (options.topic !== undefined && !agentChannelNameSchema.safeParse(options.topic).success) {
    return { status: 'invalid', reason: 'invalid-topic' };
  }
  // The same printable-label bound every bus `--from`/`--exclude-from`
  // read validates: a routing label is 1-128 visible ASCII characters.
  if (options.from !== undefined && (typeof options.from !== 'string' || !AGENT_REF.test(options.from))) {
    return { status: 'invalid', reason: 'invalid-from' };
  }
  if (options.excludeFrom !== undefined && (typeof options.excludeFrom !== 'string' || !AGENT_REF.test(options.excludeFrom))) {
    return { status: 'invalid', reason: 'invalid-exclude-from' };
  }
  // The same printable-label bound every bus `--id`/`--in-reply-to` read
  // validates: a wire id or citation is 1-128 visible ASCII characters.
  if (options.id !== undefined && (typeof options.id !== 'string' || !AGENT_REF.test(options.id))) {
    return { status: 'invalid', reason: 'invalid-id' };
  }
  if (options.inReplyTo !== undefined && (typeof options.inReplyTo !== 'string' || !AGENT_REF.test(options.inReplyTo))) {
    return { status: 'invalid', reason: 'invalid-in-reply-to' };
  }
  // The same printable-label bound every bus `--body-kind` read
  // validates: the discriminator is 1-128 visible ASCII characters —
  // an unrecognized but printable value is an honest empty match,
  // never an error and never a widened one.
  if (options.bodyKind !== undefined && (typeof options.bodyKind !== 'string' || !AGENT_REF.test(options.bodyKind))) {
    return { status: 'invalid', reason: 'invalid-body-kind' };
  }
  // The same WORK_RESULT_OUTCOMES vocabulary every bus read's `--result`
  // validates: a value outside it is a usage error, never a widened read.
  if (options.result !== undefined && !(WORK_RESULT_OUTCOMES as readonly string[]).includes(options.result)) {
    return { status: 'invalid', reason: 'invalid-result' };
  }
  // The same printable-label bound every bus `--thread` read validates:
  // a thread label is 1-128 visible ASCII characters — an unrecognized but
  // printable value is an honest empty match, never an error.
  if (options.thread !== undefined && (typeof options.thread !== 'string' || !AGENT_REF.test(options.thread))) {
    return { status: 'invalid', reason: 'invalid-thread' };
  }
  // The same printable-label bound every bus `--with`/`--from` read
  // validates: a peer ref is 1-128 visible ASCII characters.
  if (options.with !== undefined && (typeof options.with !== 'string' || !AGENT_REF.test(options.with))) {
    return { status: 'invalid', reason: 'invalid-with' };
  }
  // The same v2 claim-key grammar every bus read's `--key` validates —
  // wider than the printable-label bound a `path:` glob needs, so the
  // check is `parseClaimKey` itself, never the label rule.
  if (options.key !== undefined && parseClaimKey(options.key) === undefined) {
    return { status: 'invalid', reason: 'invalid-key' };
  }
  // The same owner/name slug grammar every bus read's `--repo` validates —
  // `busWorkFeedRepoKey` owns the rule, so a malformed value is
  // `invalid-repo`, never a silent empty digest.
  const repoKey = options.repo === undefined ? undefined : busWorkFeedRepoKey(options.repo);
  if (options.repo !== undefined && repoKey === undefined) {
    return { status: 'invalid', reason: 'invalid-repo' };
  }
  // The same closed enums every sibling bus work read's `--status`/
  // `--provider`/`--tier` validates — `work feed`, `work statuses`,
  // `claim list`, `work claims` and `claim-next` — so a value outside the
  // enum is a named invalid result, never a silent empty digest.
  if (options.status !== undefined && !(WORK_STATUSES as readonly string[]).includes(options.status)) {
    return { status: 'invalid', reason: 'invalid-status' };
  }
  if (options.provider !== undefined && !providerSchema.safeParse(options.provider).success) {
    return { status: 'invalid', reason: 'invalid-provider' };
  }
  if (options.tier !== undefined && !(WORK_TIERS as readonly string[]).includes(options.tier)) {
    return { status: 'invalid', reason: 'invalid-tier' };
  }
  const sinceMs = options.since;
  const beforeMs = options.before;
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  const nowMs = (options.now ?? Date.now)();
  const asOf = new Date(nowMs).toISOString();

  const read = readAgentRegistry({ root: options.root });
  const registry = read.status === 'ok' ? read.registry : undefined;
  const identity = registry === undefined ? undefined : resolveAgent(registry, agent);
  const who: BusWorkMineAgent = { ref: agent, handle: identity?.handle ?? null,
    identity: identity?.id ?? null, registry: read.status === 'ok' ? read.source : 'unavailable' };

  const claimsRead = listBusClaims({ root: options.root, owner: agent, now: nowMs });
  const claims: BusWorkMineClaims = claimsRead.status !== 'ok' ? { status: 'unavailable' }
    : { status: 'ok', source: claimsRead.source, claims: claimsRead.claims,
        owner: claimsRead.owner ?? { ref: agent, identity: null, registry: who.registry } };

  const feed = readBusWorkFeed({ root: options.root, now: () => nowMs, claims: true });
  const jobs = jobsSection(feed, agent, options.root, options.job, contains, sinceMs, beforeMs, channelPrefix,
    options.from, options.excludeFrom, options.id, options.bodyKind, options.result, options.topic, options.with,
    options.priority, options.key, options.diverged, repoKey,
    options.status, options.provider, options.tier);
  const announced = announcedSection(feed, agent, options.root, options.job, contains, sinceMs, beforeMs, channelPrefix,
    options.from, options.excludeFrom, options.id, options.bodyKind, options.result, options.topic, options.with,
    options.priority, options.key, options.diverged, repoKey,
    options.status, options.provider, options.tier);
  // The digest's one tolerant bus scan backs the statuses section's
  // result/divergence citation join, the pending-work sections and claim-
  // message resolution: damaged retained rows are skipped and counted as
  // `skipped` coverage, never fatal; an unreadable store fails the
  // pending sections and degrades claim annotations to `unavailable`.
  const busScan = scanBusInbox({ root: options.root, now: () => nowMs });
  // The durable status registry covers the announced side the feed can no
  // longer project — the same coordination read `agents bus status` counts
  // and `agents bus work statuses` lists, at the digest's frozen instant.
  const statuses = statusesSection(agent, options, feed, nowMs, contains, busScan);
  const { next, handoffs, deadLetters } = pendingWorkSections(agent, options, nowMs, registry, contains, busScan);
  // The context-reply spool is a separate private store the shared bus
  // scan never covers — a reply whose publication failed is parked there
  // until the drain republishes it — so it gets its own bounded read under
  // the same fleet root, frozen clock and addressed-to rule.
  const contextReplies = contextReplySections(agent, options, nowMs, registry, contains);
  // One conversations read backs all three thread views: waits the agent
  // owes, its own unanswered asks and blocked threads it is a party to.
  // A job filter narrows the shared projection to threads naming the job —
  // the same `job` query `agents conversations --job` applies — so all
  // three sections stay consistent at the frozen instant; a contains
  // filter applies the same member-subject text search
  // `agents conversations --contains` serves, the sender filters pass
  // through to the shared read's own `from`/`excludeFrom` member-message
  // rules so a thread survives on any member message the sender matchers
  // accept — the same identity-label matching every other section applies
  // — and `repo` passes through to the shared read's own repo filter so
  // the thread sections stay repo-scoped the same way every other
  // section is.
  const conversations = readAgentConversations(
    { ...(options.job === undefined ? {} : { job: options.job }),
      ...(contains === undefined ? {} : { contains }),
      ...(sinceMs === undefined ? {} : { since: sinceMs }),
      ...(beforeMs === undefined ? {} : { before: beforeMs }),
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
      ...(options.id === undefined ? {} : { id: options.id }),
      ...(options.inReplyTo === undefined ? {} : { inReplyTo: options.inReplyTo }),
      ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
      ...(options.result === undefined ? {} : { result: options.result }),
      ...(options.thread === undefined ? {} : { thread: options.thread }),
      ...(options.key === undefined ? {} : { key: options.key }),
      // `repo` narrows the shared read's member-level scope test the same
      // way — a thread survives only when a member message's body provably
      // scopes to the repo (its own work.post `repo` slug or a declared
      // repo-scoped claim key), the same `busBodyRepoMatch` verdict every
      // other section's repo filter applies.
      ...(repoKey === undefined ? {} : { repo: repoKey }),
      // `with` narrows `agent` in the shared read's own pairwise rule —
      // the same `agent`/`with` query `agents conversations --agent --with`
      // serves — so all three thread sections stay consistent at the
      // frozen instant; `agent` rides along only under `with` because the
      // pairwise verdict needs both endpoints named.
      ...(options.with === undefined ? {} : { agent, with: options.with }) },
    { root: options.root, now: () => nowMs });
  const scope = conversationScope(agent, registry, identity);
  const threads = threadsSection(conversations, scope, channelPrefix, options.topic);
  const awaiting = awaitingSection(conversations, scope, channelPrefix, options.topic);
  const blocked = blockedSection(conversations, scope, nowMs, channelPrefix, options.topic);

  if (claims.status === 'ok') {
    if (feed.status === 'ok') {
      for (const claim of claims.claims) {
        claim.jobs = feed.jobs
          .filter(job => job.claimKeys.some(key => coordinationRowBlocks(claim, key)))
          .map(busClaimJobRef);
      }
    }
    const messageSkipped = annotateClaimMessages(claims.claims, options, nowMs, feed, registry, busScan);
    if (messageSkipped !== undefined) claims.skipped = messageSkipped;
    const job = options.job;
    if (job !== undefined) {
      // A claim lists under a job filter only when it provably relates to the
      // job: a declared-key overlap with an announced job (`jobs`, present
      // only on an ok feed) or a leased message body naming the job
      // (`jobIds`, the `busBodyJobMatch` citation set — a claim on a
      // work.post or handoff envelope relates to the job it cites). A claim
      // whose relation cannot be proven — a scope key, an unreadable feed, an
      // unresolvable message — never lists, matching every other section's
      // "unknown stays out of the match" rule.
      claims.claims = claims.claims.filter(claim =>
        claim.jobs?.some(ref => ref.id === job) === true ||
        (claim.message?.status === 'resolved' && claim.message.jobIds?.includes(job) === true));
    }
    if (contains !== undefined) {
      // A claim lists under a text filter only when its displayed evidence
      // carries the needle: a blocked announced job's title or newest status
      // detail (`claim.jobs`, present only on an ok feed) or the resolved
      // leased message's scrubbed summary. A claim with neither — a bare
      // scope key, an unreadable feed, an unresolvable message — names no
      // provable text and never lists, the same "unknown stays out" rule
      // the job filter applies; the claim key itself is a structured field,
      // never search text.
      claims.claims = claims.claims.filter(claim => claimContainsMatch(claim, contains));
    }
    if (sinceMs !== undefined) {
      // A claim lists under a time filter only when its recorded start
      // reaches the cutoff — `started` is the lease's ISO acquisition time,
      // and a null start is unknown, never a match: the same "unknown stays
      // out" rule every other section's missing timestamp follows. A claim
      // first taken before the cutoff stays pending but is not new.
      claims.claims = claims.claims.filter(claim =>
        claim.started !== null && Date.parse(claim.started) >= sinceMs);
    }
    if (beforeMs !== undefined) {
      // The exclusive upper bound on the same lease `started` timestamp:
      // a claim first taken at or after the cutoff is not part of the
      // window, and a null start is unknown and never matches — the same
      // "unknown stays out" rule `since` applies. A claim still held but
      // started inside the window stays listed.
      claims.claims = claims.claims.filter(claim =>
        claim.started !== null && Date.parse(claim.started) < beforeMs);
    }
    if (options.priority !== undefined) {
      // A claim lists under a band filter only when its leased envelope
      // provably reports that band — the resolved message's own priority,
      // the same evidence `message.priority` carries. A claim with no
      // resolved message — a scope-key claim, an unresolvable or unreadable
      // lease — names no provable band and never lists, the same "unknown
      // stays out" rule the job filter applies.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.priority === options.priority);
    }
    if (channelPrefix !== undefined) {
      // A claim lists under a room filter only when its leased envelope
      // provably sits in that room — the resolved message's raw `to`
      // carrying `group:<name>:`, the same prefix every other section
      // matches. A claim with no resolved message names no provable room
      // and never lists, the same "unknown stays out" rule the band filter
      // applies.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.to.startsWith(channelPrefix));
    }
    if (options.topic !== undefined) {
      // A claim lists under a topic filter only when its leased envelope's
      // `to` parses to `group:<room>:<topic>` — the same `groupAddressTopicOf`
      // verdict every other section's topic match applies. A claim with no
      // resolved message names no provable topic and never lists, the same
      // "unknown stays out" rule the room filter applies.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && groupAddressTopicOf(claim.message.to) === options.topic);
    }
    if (options.from !== undefined || options.excludeFrom !== undefined) {
      // A claim lists under a sender filter only when its leased envelope
      // provably came from — or provably did not come from — the named
      // sender: the resolved message's own `from` through the same
      // `agentRefAddressMatcher` identity-label rule every bus
      // `--from`/`--exclude-from` read applies. A claim with no resolved
      // message — a scope-key claim, an unresolvable or unreadable lease —
      // names no provable sender and never lists, the same "unknown stays
      // out" rule the band and room filters apply; `excludeFrom` keeps a
      // resolved message only when its sender does not match the excluded
      // ref, so a sender both included and excluded matches nothing.
      const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
      const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' &&
        (fromMatch === undefined || fromMatch(claim.message.from)) &&
        (excludeFromMatch === undefined || !excludeFromMatch(claim.message.from)));
    }
    if (options.id !== undefined) {
      // A claim lists under an envelope-id filter only when its leased
      // envelope IS that id — the resolved message's own wire id, the same
      // exact match every bus `--id` read applies. A claim naming no
      // resolved message — a scope-key claim, an unresolvable or unreadable
      // lease — names no provable envelope and never lists, the same
      // "unknown stays out" rule the band and room filters apply.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.id === options.id);
    }
    if (options.inReplyTo !== undefined) {
      // A claim lists under a reply-citation filter only when its leased
      // envelope's body cites that id through its own `inReplyTo` field —
      // the resolved message's verbatim citation, the same own-property
      // exact match `busBodyInReplyToMatch` gives every bus read. A claim
      // naming no resolved message, or one whose body cites nothing
      // through that field, names no provable citation and never lists.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.inReplyTo === options.inReplyTo);
    }
    if (options.bodyKind !== undefined) {
      // A claim lists under a body-kind filter only when its leased
      // envelope's body carries that discriminator — the resolved
      // message's own `bodyKind`, the same `busBodyKind` evidence the
      // claim's display field and every other section's `--body-kind`
      // match report. A claim naming no resolved message — a scope-key
      // claim, an unresolvable or unreadable lease — names no provable
      // kind and never lists, the same "unknown stays out" rule the band
      // and room filters apply.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.bodyKind === options.bodyKind);
    }
    if (options.result !== undefined) {
      // A claim lists under a result-outcome filter only when its leased
      // envelope's body is a `work.result` reporting that outcome — the
      // resolved message's verbatim `resultOutcome`, the same kind-scoped
      // `busBodyResultOutcome` evidence every other section's `--result`
      // match reports. A claim naming no resolved message — a scope-key
      // claim, an unresolvable or unreadable lease — names no provable
      // outcome and never lists, the same "unknown stays out" rule the
      // band and room filters apply.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.resultOutcome === options.result);
    }
    if (options.thread !== undefined) {
      // A claim lists under a thread filter only when its leased
      // envelope's body carries that v2 thread label — the resolved
      // message's verbatim `thread`, the same kind-scoped `busBodyThread`
      // evidence every other section's `--thread` match reports. A claim
      // naming no resolved message — a scope-key claim, an unresolvable
      // or unreadable lease — names no provable thread and never lists,
      // the same "unknown stays out" rule the band and room filters
      // apply.
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' && claim.message.thread === options.thread);
    }
    if (options.with !== undefined) {
      // A claim lists under an exchange-peer filter only when its leased
      // envelope's endpoints provably pair the agent and the peer — the
      // resolved message's own `to`/`from` through the same
      // `agentRefAddressMatcher` identity-label rule every bus `--with`
      // read applies, in either direction (a claim can lease mail the
      // agent sent as well as mail addressed to it). A claim naming no
      // resolved message — a scope-key claim, an unresolvable or
      // unreadable lease — names no provable exchange and never lists,
      // the same "unknown stays out" rule the band and room filters
      // apply.
      const agentAddress = agentRefAddressMatcher(agent, registry);
      const withPeer = agentRefAddressMatcher(options.with, registry);
      claims.claims = claims.claims.filter(claim =>
        claim.message?.status === 'resolved' &&
        ((agentAddress(claim.message.to) && withPeer(claim.message.from)) ||
          (withPeer(claim.message.to) && agentAddress(claim.message.from))));
    }
    if (options.key !== undefined) {
      // A claim lists under a claim-key filter when its own coordination
      // key overlaps the value under the shared `claimKeysOverlap`
      // verdict — a `team:`/`board:`-shaped key the v2 grammar cannot
      // parse never overlaps — or when its resolved leased message's
      // body declares an overlapping key, the same `busBodyClaimKeys`
      // evidence the inbox `--key` filter reads. A claim with neither —
      // a scope key citing nothing, an unresolvable or unreadable
      // lease — names no provable scope and never lists, the same
      // "unknown stays out" rule the band and room filters apply.
      claims.claims = claims.claims.filter(claim =>
        claimKeysOverlap(options.key!, claim.key) ||
        (claim.message?.status === 'resolved' &&
          claim.message.claimKeys?.some(declared => claimKeysOverlap(options.key!, declared)) === true));
    }
    if (repoKey !== undefined) {
      // A claim lists under a repo filter when its own scope provably sits
      // inside the repo — `busClaimRepoMatch`, the same verdict
      // `claim list --repo` applies to the coordination row's key and
      // recorded team target — or when its resolved leased message's body
      // provably scopes to it: the message's own `work.post` repo or a
      // declared repo-scoped claim key, the same `busBodyRepoMatch`
      // evidence the inbox `--repo` filter reads. A claim with neither —
      // a `queue:`/`board:`-shaped key naming no repo, an unresolvable or
      // unreadable lease — names no provable scope and never lists, the
      // same "unknown stays out" rule the band and room filters apply.
      claims.claims = claims.claims.filter(claim =>
        busClaimRepoMatch(claim, repoKey) ||
        (claim.message?.status === 'resolved' &&
          ((claim.message.repo !== undefined && claim.message.repo.toLowerCase() === repoKey) ||
            claim.message.claimKeys?.some(declared => claimKeyRepoMatch(declared, repoKey)) === true)));
    }
    // Soonest lease expiry first: a held claim is committed work the agent
    // must renew or settle before the lease lapses and the scope frees for
    // another claimant, so the claim nearest that boundary is the one
    // needing attention — the same urgency-first order every other
    // section applies to its recency signal. `key` breaks ties so the
    // order stays deterministic; the order is display-only and changes no
    // filter verdict.
    claims.claims.sort((a, b) => a.leaseUntil - b.leaseUntil ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  const page = readAgentWakes(agent, sinceMs,
    { root: options.root, runsRoot: options.runsRoot, now: () => nowMs },
    { ...(options.job === undefined ? {} : { job: options.job }),
      ...(contains === undefined ? {} : { contains }),
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      ...(options.channel === undefined ? {} : { channel: options.channel }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
      ...(options.id === undefined ? {} : { id: options.id }),
      ...(options.inReplyTo === undefined ? {} : { inReplyTo: options.inReplyTo }),
      ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
      ...(options.result === undefined ? {} : { result: options.result }),
      ...(options.thread === undefined ? {} : { thread: options.thread }),
      ...(options.with === undefined ? {} : { with: options.with }),
      ...(beforeMs === undefined ? {} : { before: beforeMs }) });
  // `--key`/`--repo` post-filter the annotated page the way `agents bus
  // wakes --key` filters inside its own read: a `bus.send` hint matches
  // when the live message it points at declares an overlapping key or
  // provably scopes to the repo (joined on the hint's own id — the
  // triggering envelope's wire id — through the digest's one bus scan,
  // last receipt winning like the wakes read's own byId join), and a
  // resolved claim-holder `wh-…` hint matches when the job its citing
  // status names carries the evidence — an overlapping `claimKeys`
  // entry or the row's own `repo` in the durable statuses registry, the
  // same fields `work statuses --key`/`--repo` read, joined once per
  // page. Annotations the read already resolved carry the verdicts:
  // `claimHolder` undefined means the row is no claim-holder hint,
  // `message` undefined means it is no `bus.send` hint, and
  // 'unresolved'/'unknown' either way names no provable scope and never
  // matches — while an unreadable bus store (every referent 'unknown')
  // or an unreadable coordination store (resolved holders needing the
  // statuses join) degrades the section rather than passing an
  // unproven empty page off as fact, the same fail-closed rule the
  // wakes read applies. Both filters compose conjunctively: a hint must
  // satisfy every applied scope filter to list.
  let filteredWakes: AgentWakeRow[] | undefined;
  let wakesFilterFailure: string | undefined;
  if ((options.key !== undefined || repoKey !== undefined) && page.status === 'ok' && page.wakes.length > 0) {
    if (busScan.source === 'unavailable') {
      wakesFilterFailure = 'bus-store-unreadable';
    } else {
      const byId = new Map<string, BusInboxReceipt>();
      if (busScan.source === 'available') {
        for (const receipt of busScan.rows) byId.set(receipt.envelope.id, receipt);
      }
      const holderJobIds = new Set<string>();
      for (const row of page.wakes) {
        const holder = row.claimHolder;
        if (typeof holder === 'object') holderJobIds.add(holder.jobId);
      }
      let claimKeyJobs: ReadonlySet<string> | undefined;
      let repoJobs: ReadonlySet<string> | undefined;
      if (holderJobIds.size > 0) {
        const listed = listCoordination(options.root, nowMs);
        if (listed.source === 'unavailable') {
          wakesFilterFailure = 'coordination-store-unreadable';
        } else {
          claimKeyJobs = options.key === undefined ? undefined : new Set(listed.statuses
            .filter(row => holderJobIds.has(row.jobId) &&
              row.claimKeys.some(declared => claimKeysOverlap(options.key!, declared)))
            .map(row => row.jobId));
          repoJobs = repoKey === undefined ? undefined : new Set(listed.statuses
            .filter(row => holderJobIds.has(row.jobId) && row.repo.toLowerCase() === repoKey)
            .map(row => row.jobId));
        }
      }
      if (wakesFilterFailure === undefined) {
        filteredWakes = page.wakes.filter(row => {
          const holder = row.claimHolder;
          if (typeof holder === 'object') {
            return (options.key === undefined || claimKeyJobs?.has(holder.jobId) === true) &&
              (repoKey === undefined || repoJobs?.has(holder.jobId) === true);
          }
          if (holder !== undefined) return false;
          if (row.message === undefined) return false;
          const receipt = byId.get(row.id);
          if (receipt === undefined) return false;
          return (options.key === undefined || busBodyClaimKeyMatch(receipt.envelope.body, options.key)) &&
            (repoKey === undefined || busBodyRepoMatch(receipt.envelope.body, repoKey));
        });
      }
    }
  }
  const wakes: BusWorkMineWakes = page.status === 'ok'
    ? wakesFilterFailure !== undefined
      ? { status: 'unavailable', reason: wakesFilterFailure }
      : filteredWakes === undefined
      ? { status: 'ok' as const, agent: page.agent, scope: page.scope,
          matched: page.matched,
          truncated: page.truncated || page.matched > WORK_MINE_WAKES_MAX,
          ...(page.skipped === undefined ? {} : { skipped: page.skipped }),
          wakes: page.wakes.slice(-WORK_MINE_WAKES_MAX) }
      : { status: 'ok' as const, agent: page.agent, scope: page.scope,
          matched: filteredWakes.length,
          truncated: page.truncated || filteredWakes.length > WORK_MINE_WAKES_MAX,
          ...(page.skipped === undefined ? {} : { skipped: page.skipped }),
          wakes: filteredWakes.slice(-WORK_MINE_WAKES_MAX) }
    : { status: page.status, reason: page.reason };

  const inbox = inboxSection(agent, options, nowMs, contains);
  const mailbox = mailboxSection(agent, identity, options, nowMs, contains, registry);
  const board = boardSection(agent, identity, options, nowMs, contains, registry);
  // The coordination work board is per-agent like mailbox/board — its
  // requests involve the agent as addressee, sender or claim owner — so
  // it scopes through the same identity label set those sections use.
  const workBoard = workBoardSection(agent, identity, options, nowMs, contains, sinceMs, beforeMs, registry);
  // Session checkpoints are fleet-wide pending work like the feed jobs —
  // any agent may plan a resume or failover — so the section needs no
  // agent scoping, only the shared job/contains/since/before filters.
  const sessions = sessionsSection(options, contains, sinceMs, beforeMs);
  // Unsettled subagent plans are fleet-wide pending work like the session
  // checkpoints — any agent's spawn --apply could have written them — so
  // the section needs no agent scoping either, only the shared
  // contains/since/before filters (`job` never matches, documented above).
  const subagents = subagentsSection(options, contains, sinceMs, beforeMs);
  // The coordination ledger's pending surface is per-agent like the
  // mailbox/board sections — messages, proposals and return intents
  // addressed to or owed by the agent's labels — so it scopes through the
  // same identity label set those sections use.
  const coordination = coordinationSection(agent, identity, options, nowMs, contains, sinceMs, beforeMs);
  // The claim-store drift slice is per-agent like the claims section it
  // complements — only drift rows naming this agent under any of its
  // labels list; `--id` narrows it, every other filter leaves it whole.
  const claimDrift = claimDriftSection(agent, identity, registry, options, nowMs);
  const workClaims = workClaimsSection(agent, options, nowMs, contains);
  // Channel memberships come from the same registry read the other sections
  // resolve addressing through — no second store walk. A `missing` registry
  // is verified-empty; `unavailable` stays unknown, never an empty list. An
  // unregistered ref has no handle and provably belongs to no channel.
  const channels: BusWorkMineChannels = read.status !== 'ok'
    ? { status: 'unavailable', reason: read.reason }
    : { status: 'ok', source: read.source,
        channels: (registry?.channels ?? [])
          .filter(channel => identity !== undefined && channel.members.includes(identity.handle))
          .map(channel => ({ name: channel.name, memberCount: channel.members.length }))
          .sort((a, b) => a.name.localeCompare(b.name)) };
  // The outbound send gate is fleet-wide context like `channels` — the
  // kill-switch/comms-pause verdict every bus write verb passes through,
  // read under `realHome()` exactly as the send path resolves it (never
  // the digest's `root` override). Not pending work, so every filter
  // leaves it whole, the same rule `channels` follows.
  const sendGate = sendGateSection();
  // The org-plane outbox is fleet-wide pending context like the sessions
  // section — org.membership deliveries any agent's `org-sync --apply`
  // pass could post — read under the same `runsRoot` the wakes and
  // sessions sections resolve (`options.runsRoot`, else `orgRunsRoot()`'s
  // ASHLR_RUNS_DIR/~/.ashlr-runs), so the digest, `agents bus status`'s
  // orgOutbox probe and the unified inbox's org-outbox source read the
  // same store.
  const orgOutbox = orgOutboxSection(options, contains, sinceMs, beforeMs);
  // The dispatch→bus mirror lag is fleet-wide bus-health context like
  // `sendGate` — the same `probeBusMirrorLagSync` verdict `agents bus
  // status`'s `busMirror` section serves, read under the same `runsRoot`
  // the wakes and sessions sections resolve (`options.runsRoot`, else
  // `ASHLR_RUNS_DIR`/`~/.ashlr-runs` through the read's own default) and
  // the digest's frozen clock, so the digest, the health probe and the
  // unified inbox's `bus-mirror` source read the same store. Not pending
  // work, so every filter leaves it whole, the same rule `sendGate` and
  // `channels` follow.
  const busMirror = busMirrorSection(options, nowMs);

  return { status: 'ok', agent: who, asOf,
    ...(options.job === undefined ? {} : { job: options.job }),
    ...(options.contains === undefined ? {} : { contains: options.contains }),
    ...(sinceMs === undefined ? {} : { since: new Date(sinceMs).toISOString() }),
    ...(beforeMs === undefined ? {} : { before: new Date(beforeMs).toISOString() }),
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.topic === undefined ? {} : { topic: options.topic }),
    ...(options.from === undefined ? {} : { from: options.from }),
    ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.inReplyTo === undefined ? {} : { inReplyTo: options.inReplyTo }),
    ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
    ...(options.result === undefined ? {} : { result: options.result }),
    ...(options.thread === undefined ? {} : { thread: options.thread }),
    ...(options.with === undefined ? {} : { with: options.with }),
    ...(options.key === undefined ? {} : { key: options.key }),
    // The echo reports the normalized key the filter actually applied —
    // `busWorkFeedRepoKey`'s lowercase owner/name — never the raw argument
    // casing a caller passed.
    ...(repoKey === undefined ? {} : { repo: repoKey }),
    ...(options.status === undefined ? {} : { jobStatus: options.status }),
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.tier === undefined ? {} : { tier: options.tier }),
    ...(options.diverged === true ? { diverged: true as const } : {}),
    claims, claimDrift, workClaims, jobs, announced, statuses, next, handoffs, deadLetters, contextReplies,
    threads, awaiting, blocked, wakes, inbox, mailbox, board,
    workBoard, sessions, subagents, coordination, channels, sendGate, orgOutbox, busMirror };
}

/**
 * The `sendGate` digest section: the outbound send gate verdict
 * `localWriteGate` enforces before `dm`, `post`, `channel post`,
 * `handoff`, `wake` and the work verbs append — the same
 * `probeLocalWriteGate` read `agents bus status`'s `sendGate` section
 * serves, so the digest and the health probe can never disagree on
 * whether writes are being refused. The digest answers "what is pending
 * for me" — this section answers the follow-up "can I act on it": an
 * agent polling `work mine` sees its pending work beside the gate that
 * would refuse the replies and claims answering it, instead of
 * discovering the block only when a send fails. `state` is 'open'
 * (neither gate blocks), 'blocked' (kill active or pause set) or
 * 'unknown' (no gate provably blocks but a source could not be
 * inspected — the send path fails closed on both, so unknown is never
 * open). It resolves under `realHome()`, never the digest's `root`
 * override — the same paths the send path consults. Fleet-wide context
 * like `channels`, not pending work: every filter leaves the section
 * whole. `probeLocalWriteGate` is total by contract; a throwing call
 * still reports unknown — never open — rather than an invented clear
 * gate.
 */
function sendGateSection(): BusWorkMineSendGate {
  try {
    return probeLocalWriteGate();
  } catch {
    return { state: 'unknown',
      kill: { state: 'unknown', reason: 'uninspectable' },
      pause: { state: 'unknown', since: null, reason: 'could not be checked' } };
  }
}

/**
 * The `busMirror` digest section: the dispatch→bus mirror's durable lag —
 * the same `probeBusMirrorLagSync` verdict `agents bus status`'s
 * `busMirror` section serves, so the digest and the health probe can
 * never disagree on whether launches, publishes, lane holds, incidents
 * and inbox arrivals are reaching the bus. The mirror only runs inside
 * the verse server's bus API and its run state is in-process — until
 * this section existed, a stopped server, a crashed loop or a host that
 * never armed it left recent dispatch events silently absent from every
 * bus read the agent polls, with the lag visible only behind
 * `agents bus status` or the unified inbox. It resolves under the same
 * `runsRoot` the wakes and sessions sections read (`options.runsRoot`,
 * else `ASHLR_RUNS_DIR`/`~/.ashlr-runs` through the read's own default)
 * and the digest's frozen clock — the same runs root and instant every
 * other section shares. The verdict carries counts and the cursor's own
 * state only — never event text, job ids, envelope ids or bodies.
 * Fleet-wide bus-health context like `sendGate`, not pending work:
 * every filter leaves the section whole. `probeBusMirrorLagSync` is
 * total by contract; a throwing read still reports `unavailable` —
 * never a guessed count.
 */
function busMirrorSection(options: BusWorkMineOptions, nowMs: number): BusWorkMineBusMirror {
  return probeBusMirrorLagSync({ runsDir: options.runsRoot, now: () => nowMs });
}

/** The `--contains` haystack for one org-outbox event: its scrubbed
 * descriptive fields — role id, tier, status, actor and the stable event
 * id — joined and normalized like every other bus `--contains` haystack.
 * The revision and `at` are identifiers/timestamps, never search text. */
function orgOutboxSearchText(event: BusWorkMineOrgOutboxEvent): string {
  return scrubSecrets([event.roleId, event.tier, event.status, event.actor, event.id].join(' '))
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The `orgOutbox` digest section: the org-plane outbox's pending
 * `org.membership` bus deliveries through the same `readAgentPlane` +
 * `undeliveredLedgerEntries` replay `previewOrgOutbox`, `phm fleet
 * org-sync`/`org-board` and the unified inbox's `org-outbox` source run —
 * the ledger entries still marked `busDelivered:false`, one event per
 * distinct `(revision, role)` edit pair in ledger replay order, the order
 * the apply pass posts them. Existence is probed first, the same
 * convention `agents bus status`'s `orgOutbox` probe applies, so a
 * never-written `org/agents.json` reports `missing` rather than
 * `unavailable`; `readAgentPlane`'s whole acceptance — safe file, stable
 * bounded read, secret-shape gate, schema, chart and ledger-contiguity
 * validation — then decides `available` vs `unavailable`, so the digest
 * and the apply pass can never disagree about whether the store is
 * trustworthy. An undelivered edit naming no role is one the apply
 * pass's `envelopes` cannot form — it would crash the replay — so the
 * section reports `unavailable` rather than listing a partial backlog
 * the real pass refuses, the same honesty the unified inbox's
 * `org-outbox` source keeps. Fleet-wide context like `channels`: the
 * events are planning metadata that grant no execution authority, so the
 * section takes only the filters that provably apply — `job` empties it
 * (an org event carries no job citation), `id` keeps the one event whose
 * stable envelope id matches, `contains` matches the scrubbed
 * role/tier/status/actor/id text, and `since`/`before` bound the ledger
 * entry's `at` on the `[since, before)` window; every other filter
 * leaves it whole.
 */
function orgOutboxSection(options: BusWorkMineOptions, contains: string | undefined,
  sinceMs: number | undefined, beforeMs: number | undefined): BusWorkMineOrgOutbox {
  const unavailable: BusWorkMineOrgOutbox = { status: 'unavailable', reason: 'org-store-unreadable' };
  const orgRoot = options.runsRoot ?? defaultRunsDir();
  try { lstatSync(orgPlanePaths(orgRoot).file); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { status: 'ok', source: 'missing', matched: 0, events: [], truncated: false }
      : unavailable;
  }
  let plane: OrgPlane;
  try { plane = readAgentPlane(orgRoot); }
  catch { return unavailable; }
  const events: BusWorkMineOrgOutboxEvent[] = [];
  const seen = new Set<string>();
  for (const entry of undeliveredLedgerEntries(plane)) {
    for (const edit of entry.edits) {
      const role = edit.after ?? edit.before;
      if (role === null) return unavailable;
      const id = `org-${plane.storeId}-${entry.revision}-${role.id}`;
      if (seen.has(id)) continue;
      seen.add(id);
      events.push({ id, revision: entry.revision, roleId: role.id, tier: role.tier,
        status: edit.after?.status ?? 'retired', actor: entry.proposal.actor, at: entry.at,
        act: 'org-sync-apply' as const });
    }
  }
  const filtered = events.filter(event => {
    // An org.membership event carries no job citation the digest could
    // prove, so a `--job` read empties the section rather than listing
    // deliveries unrelated to the named job — the same rule the
    // coordination section's job-less records follow. A claim-key or
    // repo read empties it the same way: the event records a membership
    // edit, never a claim scope or a repo.
    if (options.job !== undefined || options.key !== undefined ||
        busWorkMineRepoKey(options) !== undefined) return false;
    if (options.id !== undefined && event.id !== options.id) return false;
    const at = Date.parse(event.at);
    if (sinceMs !== undefined && at < sinceMs) return false;
    if (beforeMs !== undefined && at >= beforeMs) return false;
    if (contains !== undefined && !orgOutboxSearchText(event).includes(contains)) return false;
    return true;
  });
  return { status: 'ok', source: 'available', matched: filtered.length,
    events: filtered.slice(0, WORK_MINE_ORG_OUTBOX_MAX),
    truncated: filtered.length > WORK_MINE_ORG_OUTBOX_MAX };
}

/** The resume bound `planSessionResume` enforces — a checkpoint older than 24h refuses resume. */
const SESSION_RESUME_WINDOW_MS = 24 * 3_600_000;

/**
 * The `sessions` section's `--contains` haystack: the checkpoint's
 * scrubbed descriptive fields — lane, model, repo, signal kind, tier and
 * needs — joined and normalized like every other bus `--contains`
 * haystack. The job id, attempt, revision and head are identifiers, never
 * search text; they keep their own fields.
 */
function sessionHandoffSearchText(entry: SessionHandoffListEntry): string {
  return scrubSecrets([entry.lane, entry.model, entry.repo, entry.signal.kind,
    entry.minTier, entry.needs.join(' ')].join(' '))
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The `sessions` digest section: the fleet's open session-handoff
 * checkpoints through the same `listSessionHandoffs` read
 * `phm checkpoint handoff list`, `fleet_session_handoffs` and the bus
 * status probe serve, so checkpointed work pending resume or failover
 * lists beside feed jobs and seat handoffs instead of behind a third
 * command. `job`/`repo`/`since`/`before` delegate to the shared read's
 * own filter — the job id matches on the journal filename and record,
 * the repo on the checkpoint's recorded `repo` compared
 * case-insensitively, the time window bounds the latest revision's `at`
 * as `[since, before)`, the same rule the list grammar applies — while
 * `contains` matches the
 * section's scrubbed descriptive text. Every other filter leaves the
 * section whole: a checkpoint record carries no envelope, band, room,
 * sender, body kind, result or thread label the digest could prove, the
 * same "unknown stays unfiltered" rule `channels`/`seats` follow. The
 * store's `unreadable` count reports journals that failed validation —
 * narrowed by `job` alone, since the filename proves that id — so
 * corrupt journals surface as a count, never as rows with invented
 * fields, and an uninspectable or unsafe store is `unavailable`, never
 * an empty list.
 */
function sessionsSection(options: BusWorkMineOptions, contains: string | undefined,
  sinceMs: number | undefined, beforeMs: number | undefined): BusWorkMineSessions {
  const runs = options.runsRoot ?? envRunsDir();
  let list: SessionHandoffList;
  try {
    list = listSessionHandoffs(runs, {
      state: 'open',
      ...(options.job === undefined ? {} : { job: options.job }),
      ...(options.key === undefined ? {} : { key: options.key }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(sinceMs === undefined ? {} : { since: sinceMs }),
      ...(beforeMs === undefined ? {} : { before: beforeMs }),
    });
  } catch {
    return { status: 'unavailable', reason: 'handoffs-unreadable' };
  }
  if (list.status === 'unavailable' || list.handoffs === null) {
    return { status: 'unavailable', reason: 'handoffs-unreadable' };
  }
  const source = list.status === 'ok' ? 'available' as const : 'missing' as const;
  const open = contains === undefined ? list.handoffs
    : list.handoffs.filter(entry => sessionHandoffSearchText(entry).includes(contains));
  const matched = open.length;
  return { status: 'ok', source, matched,
    unreadable: list.unreadable?.length ?? 0,
    truncated: list.truncated || matched > WORK_MINE_SESSIONS_MAX,
    sessions: open.slice(0, WORK_MINE_SESSIONS_MAX).map(entry => {
      const pressure = handoffPressure(entry.signal);
      return {
        job: entry.job, attempt: entry.attempt, revision: entry.revision, at: entry.at,
        lane: entry.lane, model: entry.model, minTier: entry.minTier, repo: entry.repo,
        signal: entry.signal.kind, pressure, needs: [...entry.needs],
        head: entry.head,
        resumeBy: new Date(Date.parse(entry.at) + SESSION_RESUME_WINDOW_MS).toISOString(),
        act: pressure ? 'session-handoff-failover' : 'session-handoff-plan',
      };
    }) };
}

/** The `subagents` section's `--contains` haystack: the record's scrubbed
 * descriptive fields — parent label, tier, lane, model, state, reason codes
 * and write scope — joined and normalized like every other bus `--contains`
 * haystack. The record id is an identifier, never search text; it keeps its
 * own field. */
function subagentSearchText(record: SubagentStoreRecord): string {
  return scrubSecrets([record.parent_id, record.tier, record.lane ?? '', record.model ?? '',
    record.state, record.reason_codes.join(' '), record.write_scope.join(' ')].join(' '))
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The `subagents` digest section: the fleet's unsettled `subagent.v1`
 * records through the same `readSubagentStoreSource` bounded scan the
 * unified inbox's `subagents` source and `agents bus status`'s `subagents`
 * probe serve, so held child plans awaiting the scoped-dispatch path list
 * beside feed jobs and session checkpoints instead of behind
 * `phm subagent list --parent`. The slice is fleet-wide like `sessions` —
 * `parent_id` is a session-or-job label with no provable bus-identity join,
 * so no per-agent narrowing is honest. `job`, `key` and `repo` never match:
 * a record carries no job citation (`parent_id` is a session label), no
 * claim scope and no repo field the digest could prove, so the section
 * reports an honest empty match under each while still reporting the
 * store's real `source`.
 * `contains` matches the row's scrubbed rendered fields and
 * `since`/`before` bound `created_at` as `[since, before)`; every other
 * filter leaves the section whole — a record carries no envelope, band,
 * room, sender, body kind, result or thread label. An uninspectable or
 * unsafe store is `unavailable`, never an empty list.
 */
function subagentsSection(options: BusWorkMineOptions, contains: string | undefined,
  sinceMs: number | undefined, beforeMs: number | undefined): BusWorkMineSubagents {
  let read: ReturnType<typeof readSubagentStoreSource>;
  try { read = readSubagentStoreSource({ dir: options.subagents?.dir }); }
  catch { return { status: 'unavailable', reason: 'subagents-unreadable' }; }
  if (read.state === 'unavailable') return { status: 'unavailable', reason: 'subagents-unreadable' };
  const source = read.state === 'missing' ? 'missing' as const : 'available' as const;
  const unsettled = read.records.filter(record => SUBAGENT_UNSETTLED_STATES.has(record.state));
  const filtered = unsettled.filter(record => {
    // A subagent plan record carries no job citation, claim scope or repo
    // field the digest could prove — like `job`/`key`, a `--repo` read
    // empties the section rather than listing plans unrelated to the
    // named scope.
    if (options.job !== undefined || options.key !== undefined ||
        busWorkMineRepoKey(options) !== undefined) return false;
    if (contains !== undefined && !subagentSearchText(record).includes(contains)) return false;
    if (sinceMs !== undefined || beforeMs !== undefined) {
      const at = Date.parse(record.created_at);
      if (!Number.isFinite(at) || (sinceMs !== undefined && at < sinceMs) ||
          (beforeMs !== undefined && at >= beforeMs)) return false;
    }
    return true;
  });
  // Newest plan first — the recency order a pending-work digest wants —
  // with the record id breaking ties so the order is deterministic.
  filtered.sort((a, b) => (b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 :
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const matched = filtered.length;
  return { status: 'ok', source, matched,
    unreadable: read.unreadable,
    truncated: read.truncated || matched > WORK_MINE_SUBAGENTS_MAX,
    subagents: filtered.slice(0, WORK_MINE_SUBAGENTS_MAX).map(record => ({
      id: record.id, parentId: record.parent_id, depth: record.depth, tier: record.tier,
      lane: record.lane, model: record.model, state: record.state, createdAt: record.created_at,
      reasonCodes: [...record.reason_codes], writeScope: [...record.write_scope],
      resultRef: record.result_ref })) };
}

/**
 * The `claimDrift` digest section: this agent's slice of the
 * `fleet.claim-drift.v1` verdict `readClaimStoreDrift` computes over the
 * bus claims journal and the coordination table — the same read
 * `agents bus status`'s `claimDrift` probe, `phm fleet claim-drift` and
 * the unified inbox's `claim-drift` source serve, run at the digest's
 * frozen instant so the section describes the same snapshot every other
 * section reports. `claims` lists only the coordination table's rows, so
 * this is the one place a bus-only lease the agent holds — or a
 * coordination-only/owner-mismatch lease naming it — becomes visible
 * before the lease lapses. The fleet-wide verdict's own `state`/`matched`
 * stay `phm fleet claim-drift`'s; the section re-derives its own `state`
 * over the agent's slice — UNKNOWN while either store is unreadable
 * (`missing` names which, `total` null rather than a verified zero the
 * empty row arrays would fake), DRIFT when a drift row names the agent,
 * VERIFIED when none does — and itemizes the naming rows in verdict order
 * under the display cap. Owner matching is the `listBusClaims({owner})` rule:
 * a ref that resolves through the registry matches every label of that
 * identity — an owner-mismatch row counts when EITHER recorded owner
 * denotes the agent, since the disagreement touches its lease either
 * way — while an unresolvable ref or unreadable registry keeps
 * exact-label matching, so unknown identity state never widens or
 * narrows the slice. `--id` narrows the slice to rows whose envelope id
 * matches — the same exact-id rule every bus `--id` read applies, with
 * `state`/`total` re-derived over the filtered rows; `--key` and `--repo`
 * forward to `readClaimStoreDrift`'s own joins — a drift row lists only
 * when its envelope id resolves to a live retained receipt whose body
 * declares an overlapping claim key or provably scopes to the repo, an
 * unproven join reporting the section unavailable rather than an
 * unfiltered slice. Every other filter
 * leaves the section whole (`--job` included — a drift row carries no
 * job citation the projection exposes, so narrowing it would fake a
 * job-scoped verdict). The read never throws by contract; a
 * throwing call degrades the whole section to `unavailable`, never an
 * empty verdict.
 */
function claimDriftSection(agent: string, identity: AgentIdentity | undefined,
  registry: AgentRegistry | undefined, options: BusWorkMineOptions, nowMs: number): BusWorkMineClaimDrift {
  let drift: ClaimStoreDrift;
  try {
    drift = readClaimStoreDrift({ root: options.root, now: nowMs, key: options.key,
      repo: busWorkMineRepoKey(options) });
  } catch {
    return { status: 'unavailable' };
  }
  // A `key`/`repo` read whose retained-store join cannot run leaves every
  // row list empty under `keySource`/`repoSource:'unavailable'` — an
  // unproven verdict the section reports as unreadable rather than an
  // invented verified empty, the same fail-closed rule the fleet
  // claim-drift read's `*Source` fields document. `invalid` cannot reach
  // here: the digest validates `options.key`/`options.repo` before any
  // section runs.
  if ((options.key !== undefined && drift.keySource === 'unavailable') ||
      (options.repo !== undefined && drift.repoSource === 'unavailable')) {
    return { status: 'unavailable' };
  }
  const identityId = identity?.id;
  const denotesAgent = (label: string): boolean =>
    identityId === undefined ? label === agent
      : registry !== undefined && resolveAgent(registry, label)?.id === identityId;
  const items: BusWorkMineClaimDriftItem[] = [];
  for (const row of drift.busOnly) {
    if (denotesAgent(row.owner)) items.push({ ...row, kind: 'bus-only', act: 'claim-drift-resolve' });
  }
  for (const row of drift.coordOnly) {
    if (denotesAgent(row.owner)) items.push({ ...row, kind: 'coordination-only', act: 'claim-drift-resolve' });
  }
  for (const row of drift.ownerMismatch) {
    if (denotesAgent(row.busOwner ?? row.owner) || denotesAgent(row.coordOwner ?? row.owner)) {
      items.push({ ...row, kind: 'owner-mismatch', act: 'claim-drift-resolve' });
    }
  }
  // `--id` is the one provable filter a drift row carries: its `id` IS the
  // leased envelope's wire id, the same exact match the claims section's
  // resolved-message `--id` applies. `state`/`total` re-derive over the
  // filtered slice so a filtered VERIFIED never borrows the unfiltered
  // slice's drift rows.
  const slice = options.id === undefined ? items : items.filter(item => item.id === options.id);
  const unknown = drift.missing.length > 0;
  return { status: 'ok', asOf: drift.asOf, bus: drift.bus, coordination: drift.coordination,
    state: unknown ? 'UNKNOWN' : slice.length > 0 ? 'DRIFT' : 'VERIFIED',
    missing: drift.missing,
    total: unknown ? null : slice.length,
    items: slice.slice(0, WORK_MINE_CLAIM_DRIFT_MAX),
    truncated: !unknown && slice.length > WORK_MINE_CLAIM_DRIFT_MAX };
}

/**
 * The `workClaims` digest section: the agent's expired-unsettled journal
 * rows (see `BusWorkMineWorkClaims`). No `limit` goes to the journal read -
 * the display cap applies after every filter so `matched`/`truncated` stay
 * honest. A non-ok read degrades the section to `unavailable`.
 */
function workClaimsSection(agent: string, options: BusWorkMineOptions,
  nowMs: number, contains: string | undefined): BusWorkMineWorkClaims {
  const listed = listBusWorkClaims({
    root: options.root, now: nowMs, owner: agent, state: 'expired',
    ...(options.job === undefined ? {} : { job: options.job }),
    ...(options.key === undefined ? {} : { key: options.key }),
    ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
    ...(options.from === undefined ? {} : { from: options.from }),
    ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
    ...(options.channel === undefined ? {} : { channel: options.channel }),
    ...(options.topic === undefined ? {} : { topic: options.topic }),
    ...(options.priority === undefined ? {} : { priority: options.priority }),
    ...(options.since === undefined ? {} : { since: options.since }),
    ...(options.before === undefined ? {} : { before: options.before }),
    ...(contains === undefined ? {} : { contains }),
    ...(options.id === undefined ? {} : { id: options.id }),
    // `to` carries the agent so the read's pairwise rule decides both legs.
    ...(options.with === undefined ? {} : { to: agent, with: options.with }),
  });
  if (listed.status !== 'ok') return { status: 'unavailable' };
  return { status: 'ok', source: listed.source,
    claims: listed.claims.slice(0, WORK_MINE_WORK_CLAIMS_MAX), matched: listed.claims.length,
    truncated: listed.claims.length > WORK_MINE_WORK_CLAIMS_MAX,
    owner: listed.owner ?? { ref: agent, identity: null, registry: 'unavailable' },
    ...(listed.messageSkipped === undefined ? {} : { messageSkipped: listed.messageSkipped }) };
}

/** The `--contains` fold every coordination haystack shares — the same lowercase/whitespace-collapse `busReadContains` applies to the needle. */
function coordinationSearchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, ' ');
}

/**
 * The `coordination` digest section: the advisory fleet coordination
 * ledger's (`fleet.coordination.v1`) pending surface addressed to or owed
 * by the agent, through the same `readFleetCoordinationPending` read
 * `phm fleet coordination inbox`, the unified inbox's `coordination`
 * source and `fleet_coordination_inbox`/`_claims`/`_returns` serve — one
 * atomic replay, never the board read's reaping mutation path, so the
 * digest cannot append an expiry row. `messages` are live `post`s whose
 * `to` is one of the agent's labels or `all`; `proposals` are live `assign`
 * offers whose `to` is one of its labels (advisory — `executionAuthorized:
 * false`, never spawning work); `returns` are unpublished RESULT intents
 * whose `agent` — the returning agent that owes the owner-held-lease
 * publish retry — is one of its labels. Labels are the resolved identity's
 * `agentLabels` set, or the literal ref alone when no identity resolves —
 * the same narrowing the mailbox/board sections apply, so an unreadable
 * registry or unregistered ref never widens the match; ledger labels are
 * coordination names matched exactly, never resolved through the bus
 * registry on the ledger side. `job` empties every class — a ledger
 * record carries no job citation the digest could prove, the same "unknown
 * stays out" rule `next` follows for receipts naming no job — while
 * `contains` matches the scrubbed message bodies, proposal repo+task text
 * and return receipt bodies (never record ids or agent labels),
 * `since`/`before` bound each record's `at` stamp on the `[since, before)`
 * window, and `from`/`excludeFrom` match the recorded sender label —
 * message `from` and return `agent` — exactly, proposals carrying no
 * sender dropping out under `from` and staying listed under `excludeFrom`,
 * the same rule `phm fleet coordination inbox --from` applies. `with`
 * keeps only the exchange the agent and one peer name: messages and
 * return intents pair their recorded `from`/`to` labels against the
 * agent's label set and the peer value verbatim — either direction —
 * under the same never-registry-resolved rule, while proposals record
 * no sender and come back honestly empty, the same class rule `from`
 * already applies. `repo` keeps only proposals whose recorded `repo`
 * equals the normalized key — the same case-insensitive comparison
 * `projectCoordinationInbox`'s `repo` and `phm fleet coordination
 * inbox --repo` apply — while ledger messages and RESULT return intents
 * record no repo field and come back honestly empty, the same "positive
 * filters require the field on the row" rule that read documents. Every
 * other
 * filter leaves the section whole: a ledger record carries no envelope,
 * band, room, wire id, body citation, body kind, result or thread label
 * the digest could prove, the same "unknown stays unfiltered" rule
 * `channels`/`sessions`/`seats` follow. `source` is `missing` for a
 * verified-absent ledger and `available` for a parsed one; `unknown` or a
 * throwing read reports `unavailable`, never an empty list passed off as
 * fact.
 */
function coordinationSection(agent: string, identity: AgentIdentity | undefined,
  options: BusWorkMineOptions, nowMs: number, contains: string | undefined,
  sinceMs: number | undefined, beforeMs: number | undefined): BusWorkMineCoordination {
  const empty = (source: 'missing' | 'available'): BusWorkMineCoordination => ({
    status: 'ok', source,
    messages: { matched: 0, items: [], truncated: false },
    proposals: { matched: 0, items: [], truncated: false },
    returns: { matched: 0, items: [], truncated: false },
  });
  let pending: FleetCoordinationPending;
  try {
    pending = readFleetCoordinationPending({
      ...(options.coordination?.path === undefined ? {} : { path: options.coordination.path }),
      now: nowMs,
    });
  } catch {
    return { status: 'unavailable', reason: 'coordination-ledger-unreadable' };
  }
  if (pending.state === 'missing') return empty('missing');
  if (pending.state !== 'known') return { status: 'unavailable', reason: 'coordination-ledger-unreadable' };
  // A ledger record carries no job citation or claim-key scope the digest
  // could prove — `job` and `key` each empty every class rather than
  // listing records unrelated to the named scope, the same "unknown
  // stays out" rule `next` follows for receipts naming neither.
  if (options.job !== undefined || options.key !== undefined) return empty('available');
  const labels = new Set(identity === undefined ? [agent] : agentLabels(identity));
  // `with` pairs the recorded ledger labels exactly — the same
  // never-registry-resolved rule `from`/`excludeFrom` apply here: the
  // peer value is a coordination label matched verbatim, and the agent
  // side is the section's own label set. Messages and return intents
  // carry `from`/`to` endpoints that can pair the two either direction;
  // proposals record no sender, so none can prove the peer exchange and
  // the class comes back honestly empty the same way it does under
  // `from`.
  const withPeer = options.with;
  const exchange = (from: string, to: string) =>
    (labels.has(from) && to === withPeer) || (from === withPeer && labels.has(to));
  const repoKey = busWorkMineRepoKey(options);
  const windowed = (at: number): boolean =>
    (sinceMs === undefined || at >= sinceMs) && (beforeMs === undefined || at < beforeMs);
  const from = options.from;
  const excludeFrom = options.excludeFrom;
  const needle = contains;
  const cap = <T>(rows: T[]): BusWorkMineCoordinationClass<T> => ({
    matched: rows.length, items: rows.slice(0, WORK_MINE_COORDINATION_MAX),
    truncated: rows.length > WORK_MINE_COORDINATION_MAX,
  });
  const messageItem = (message: FleetMessage): BusWorkMineCoordinationMessage => ({
    id: message.id, from: message.from, to: message.to,
    body: mineField(message.body, WORK_MINE_SUMMARY_MAX),
    at: new Date(message.at).toISOString(), expiresAt: new Date(message.expiresAt).toISOString(),
  });
  // `contains` matches each item's scrubbed display text — the same
  // "never raw bodies" rule every other section's haystack follows — so a
  // secret-shaped ledger value stays unfindable and a match is always
  // visible in the row it selects.
  const containsItem = (haystack: string): boolean =>
    needle === undefined || coordinationSearchText(haystack).includes(needle);
  const messages = pending.messages
    // A ledger message records no repo field — under `--repo` the class
    // comes back honestly empty, the same rule `projectCoordinationInbox`
    // applies to its message leg.
    .filter(() => repoKey === undefined)
    .filter(message => message.to === 'all' || labels.has(message.to))
    .filter(message => from === undefined || message.from === from)
    .filter(message => excludeFrom === undefined || message.from !== excludeFrom)
    .filter(message => withPeer === undefined || exchange(message.from, message.to))
    .filter(message => windowed(message.at))
    .sort((a, b) => b.at - a.at)
    .map(messageItem)
    .filter(item => containsItem(item.body));
  const proposals = pending.proposals
    .filter(proposal => labels.has(proposal.to))
    // A proposal's recorded `repo` is the one repo field the ledger
    // keeps — the same case-insensitive comparison
    // `projectCoordinationInbox`'s `repo` applies.
    .filter(proposal => repoKey === undefined || proposal.repo.toLowerCase() === repoKey)
    .filter(() => from === undefined)
    // A proposal records no sender, so no `with` exchange can ever be
    // proven for one — the class comes back honestly empty under the
    // peer filter, the same rule `from` already applies.
    .filter(() => withPeer === undefined)
    .filter(proposal => windowed(proposal.at))
    .sort((a, b) => b.at - a.at)
    .map((proposal: FleetAssignment): BusWorkMineCoordinationProposal => ({
      id: proposal.id, repo: proposal.repo, task: mineField(proposal.task, WORK_MINE_SUMMARY_MAX),
      to: proposal.to, at: new Date(proposal.at).toISOString(),
      expiresAt: new Date(proposal.expiresAt).toISOString(),
    }))
    .filter(item => containsItem(`${item.repo} ${item.task}`));
  const returns = pending.returns
    // A RESULT return intent records no repo field — under `--repo` the
    // class comes back honestly empty like `messages`.
    .filter(() => repoKey === undefined)
    .filter(ret => labels.has(ret.agent))
    .filter(ret => from === undefined || ret.agent === from)
    .filter(ret => excludeFrom === undefined || ret.agent !== excludeFrom)
    // The return intent's exchange evidence is its receipt's recorded
    // `from`/`to` — the same pairwise rule messages apply, decided on the
    // exact labels the ledger wrote, never widened on unknown state.
    .filter(ret => withPeer === undefined || exchange(ret.message.from, ret.message.to))
    .filter(ret => windowed(ret.at))
    .sort((a, b) => b.at - a.at)
    .map((ret: FleetPendingReturn): BusWorkMineCoordinationReturn => ({
      id: ret.id, agent: ret.agent, at: new Date(ret.at).toISOString(), message: messageItem(ret.message),
    }))
    .filter(item => containsItem(item.message.body));
  return {
    status: 'ok', source: 'available',
    messages: cap(messages),
    proposals: cap(proposals),
    returns: cap(returns),
  };
}

/** The board states that still need a coordination decision — the same pending set the unified inbox's work-board source lists. */
const WORK_BOARD_PENDING_STATES: ReadonlySet<WorkItemState> = new Set(['RECEIVED', 'ASSIGNED', 'BLOCKED']);

/** The `--contains` haystack for one board item — the classifier's descriptive facts only: state, channel, missing evidence and the blocked dependency. The envelope id, routing labels, owner and claim receipt stay out — those have their own fields and filters, the same rule `busDeadLetterContainsText` follows. */
function workBoardContainsText(item: WorkBoardItem): string {
  return scrubSecrets([item.state, item.channel, item.channelRef ?? '',
    item.missing.join(' '),
    item.result?.kind === 'blocked' ? item.result.dependency : ''].join(' '))
    .toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The `workBoard` digest section: the coordination work board's requests
 * still needing a decision that involve the agent, through the same
 * `listWorkBoard` read `phm fleet work-board`, `fleet_work_board` and the
 * unified inbox's work-board source serve. Involvement is any of three
 * roles: `addressed` — the request's `to` satisfies the shared
 * `agentPendingAddressMatcher` rule `bus next` claims by; `sent` — the
 * request's `from` is the agent under the `conversationScope` identity
 * scope the thread sections use; `owner` — the claim owner bound to the
 * receipt denotes the agent under the same scope. An item matching no
 * role never lists, so the section answers "which board requests involve
 * me" without a fleet-wide read. The board read is one bounded
 * newest-`WORK_BOARD_MAX_LIMIT` scan of the filtered request set —
 * `matched` counts involving pending items inside that read before the
 * display cap and `truncated` marks the board's own cap or the display
 * cap cutting more.
 * `job`/`inReplyTo` come back honestly empty (a request envelope carries
 * no provable job citation the board exposes and, by the board's own
 * request rule, no in-reply-to citation); `contains` matches the
 * scrubbed state/channel/missing-evidence/dependency text; `since`/
 * `before` bound `receivedAt` on `[since, before)`; `channel` keeps
 * requests whose `to` carries `group:<name>:`; `topic` keeps requests
 * whose `to` parses to `group:<room>:<topic>` under the same
 * `groupAddressTopicOf` verdict every other section applies — a board
 * item naming no provable `to` never lists; `from`/`excludeFrom` match
 * the request's `from` label with an unprovable `from` never listing;
 * `id` keeps the request whose envelope id equals the value; `with`
 * keeps the exchange the agent and one peer name; `repo` keeps requests
 * whose body provably scopes to the repo — forwarded to the board
 * read's own `repo` filter inside its bounded window, the same
 * `busBodyRepoMatch` verdict every other section applies; and
 * `priority`/
 * `bodyKind`/`result` keep requests whose envelope reports that band,
 * body discriminator or `work.result` outcome — the same own-field
 * rules `phm fleet work-board --priority`/`--body-kind`/`--result`
 * apply. Every one of those filters reaches the board read itself, so
 * its window is drawn from the filtered set — a matching request
 * crowded out of the unfiltered top-100 by newer non-matching rows
 * still lists, the same filtered read the fleet board's own flags
 * serve. `thread` leaves the section whole — the board read exposes no
 * v2 thread-label filter. An unreadable inbox scan reports
 * `unavailable`, never an empty board.
 */
function workBoardSection(agent: string, identity: AgentIdentity | undefined,
  options: BusWorkMineOptions, nowMs: number, contains: string | undefined,
  sinceMs: number | undefined, beforeMs: number | undefined,
  registry: AgentRegistry | undefined): BusWorkMineWorkBoard {
  const unavailable: BusWorkMineWorkBoard = { status: 'unavailable', reason: 'work-board-unreadable' };
  let board: WorkBoardResult;
  try {
    // Every filter the board read itself supports goes in before its
    // newest-`WORK_BOARD_MAX_LIMIT` window closes: a matching request
    // crowded out of the unfiltered top-100 by newer non-matching rows
    // would be invisible to every client-side check below, while `phm
    // fleet work-board --priority` — which filters before the cap — still
    // shows it, so the digest and the board read must agree on the
    // filtered set, not just on each item's verdict. `with` pairs with
    // `to: agent` exactly as the fleet board's own --with/--to exchange
    // read does; `contains` stays client-side (its haystack is the
    // item's projected text, not the envelope body the read's own
    // contains matches), `job`/`inReplyTo` stay honestly empty below,
    // `thread` has no board-read counterpart, and the pending-state and
    // role checks remain the section's own.
    board = listWorkBoard({ root: options.root ?? join(ashlrHome(), 'fleet'), now: nowMs, limit: WORK_BOARD_MAX_LIMIT,
      ...(sinceMs === undefined ? {} : { since: sinceMs }),
      ...(beforeMs === undefined ? {} : { before: beforeMs }),
      ...(options.channel === undefined ? {} : { channel: options.channel }),
      ...(options.topic === undefined ? {} : { topic: options.topic }),
      ...(options.id === undefined ? {} : { id: options.id }),
      ...(options.from === undefined ? {} : { from: options.from }),
      ...(options.excludeFrom === undefined ? {} : { excludeFrom: options.excludeFrom }),
      ...(options.priority === undefined ? {} : { priority: options.priority }),
      ...(options.bodyKind === undefined ? {} : { bodyKind: options.bodyKind }),
      ...(options.result === undefined ? {} : { result: options.result }),
      ...(options.key === undefined ? {} : { key: options.key }),
      ...(options.repo === undefined ? {} : { repo: options.repo }),
      ...(options.with === undefined ? {} : { to: agent, with: options.with }) });
  } catch { return unavailable; }
  if (board.inbox !== 'ok') return unavailable;
  const honesty = {
    ...(board.claims === undefined ? {} : { claims: board.claims }),
    ...(board.coordination === undefined ? {} : { coordination: board.coordination }),
    ...(board.skipped === undefined ? {} : { skipped: board.skipped }),
  };
  // `job` and `inReplyTo` can never match a board item: the projection
  // exposes no job citation and every listed envelope is a request, which
  // by definition cites no in-reply-to — the same "unknown stays out"
  // honest-empty rule `coordination`/`deadLetters` follow.
  if (options.job !== undefined || options.inReplyTo !== undefined) {
    return { status: 'ok', matched: 0, items: [], truncated: board.truncated, ...honesty };
  }
  const scope = conversationScope(agent, registry, identity);
  const pendingAddress = agentPendingAddressMatcher(agent, registry);
  const channelPrefix = options.channel === undefined ? undefined : `group:${options.channel}:`;
  const fromMatch = options.from === undefined ? undefined : agentRefAddressMatcher(options.from, registry);
  const excludeFromMatch = options.excludeFrom === undefined ? undefined : agentRefAddressMatcher(options.excludeFrom, registry);
  // `with` keeps only the exchange the agent and one peer name: the
  // request's `from`/`to` endpoints must pair an agent-identity label
  // with the peer's, in either direction — the same
  // `agentRefAddressMatcher` rule every bus `--with` read applies. A
  // request the agent only meets through a third party or a room — the
  // `owner` role alone — names no agent↔peer endpoint pair and never
  // lists; a request naming no provable `from` or `to` never lists
  // either, the same "unknown stays out" rule the sender filters apply.
  const agentAddress = agentRefAddressMatcher(agent, registry);
  const withPeer = options.with === undefined ? undefined : agentRefAddressMatcher(options.with, registry);
  const exchange = (from: string | null, to: string | null) => withPeer !== undefined &&
    from !== null && to !== null &&
    ((agentAddress(from) && withPeer(to)) || (withPeer(from) && agentAddress(to)));
  const candidates = board.items.flatMap((item): { item: WorkBoardItem; roles: BusWorkMineWorkBoardRole[] }[] => {
    if (!WORK_BOARD_PENDING_STATES.has(item.state)) return [];
    const from = item.from ?? null, to = item.to ?? null;
    const roles: BusWorkMineWorkBoardRole[] = [];
    if (from !== null && to !== null && pendingAddress(to, from)) roles.push('addressed');
    if (from !== null && scope.isSelf(from)) roles.push('sent');
    if (item.owner !== null && scope.denotes(item.owner)) roles.push('owner');
    if (roles.length === 0) return [];
    if (withPeer !== undefined && !exchange(from, to)) return [];
    if (sinceMs !== undefined || beforeMs !== undefined) {
      const at = Date.parse(item.receivedAt);
      if (!Number.isFinite(at)) return [];
      if (sinceMs !== undefined && at < sinceMs) return [];
      if (beforeMs !== undefined && at >= beforeMs) return [];
    }
    if (channelPrefix !== undefined && (to === null || !to.startsWith(channelPrefix))) return [];
    if (options.topic !== undefined && (to === null || groupAddressTopicOf(to) !== options.topic)) return [];
    if (fromMatch !== undefined || excludeFromMatch !== undefined) {
      if (from === null) return [];
      if (fromMatch !== undefined && !fromMatch(from)) return [];
      if (excludeFromMatch !== undefined && excludeFromMatch(from)) return [];
    }
    if (options.id !== undefined && item.id !== options.id) return [];
    if (contains !== undefined && !workBoardContainsText(item).includes(contains)) return [];
    return [{ item, roles }];
  });
  const kept = candidates.slice(0, WORK_MINE_WORK_BOARD_MAX);
  return { status: 'ok', matched: candidates.length,
    truncated: board.truncated || candidates.length > kept.length, ...honesty,
    items: kept.map(({ item, roles }) => ({
      id: item.id, state: item.state as BusWorkMineWorkBoardItem['state'],
      receivedAt: item.receivedAt, channel: item.channel, channelRef: item.channelRef,
      from: item.from ?? null, to: item.to ?? null,
      owner: item.owner, claimReceipt: item.claimReceipt, missing: [...item.missing],
      blockedOn: item.result?.kind === 'blocked' ? item.result.dependency : null, roles,
    })) };
}

/** Human suffix naming the message an `origin:'message'` claim leases; '' on every other claim. */
function claimMessageSuffix(message: BusWorkMineClaimMessage | undefined): string {
  if (message === undefined) return '';
  if (message.status === 'resolved') {
    const kind = message.bodyKind === null ? '' : ` ${message.bodyKind}`;
    const job = message.job === undefined ? '' : ` ${busInboxJobMarker(message.job)}`;
    const pinned = message.pinned === true ? '' : ` pinned=${message.pinned === null ? 'unknown' : 'no'}`;
    return ` msg=${message.id}${kind} "${message.summary}" from=${message.from} to=${message.to}${job}${pinned}`;
  }
  return ` msg=${message.id} ${message.status}`;
}

/** Scrubbed, single-line, clipped display field; '' when nothing readable remains. */
function mineField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = scrubSecrets(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** `holders=` display field: '-' when the hold set is unknown, 'none' when coverage shows no holds, else `key>owner@until/origin` entries. */
function mineHolders(list: BusWorkMineJobHold[] | null): string {
  if (list === null) return '-';
  if (list.length === 0) return 'none';
  return mineField(list.map(hold => `${hold.claimKey}>${hold.owner}@` +
    `${new Date(hold.leaseUntil).toISOString()}/${hold.origin}`).join(','), 600);
}

/** ` skipped=N` display suffix for a section's verified damaged-row count —
 * absent when the read proved none (0) or could not prove coverage
 * (undefined): unproven coverage stays unmarked, never an invented clean 0.
 * Every section that carries `skipped` renders it the same way, so a partial
 * store read never passes as complete on the human digest either. */
function mineSkipped(skipped: number | undefined): string {
  return skipped === undefined || skipped === 0 ? '' : ` skipped=${skipped}`;
}

/** Human lines for `agents bus work mine`; JSON carries the full projection. */
export function formatBusWorkMine(result: BusWorkMineResult): string[] {
  if (result.status !== 'ok') return [`${result.status}: ${result.reason}`];
  const lines: string[] = [];
  const who = result.agent;
  lines.push(`agent=${who.handle ?? who.ref} ref=${who.ref} identity=${who.identity ?? '-'} ` +
    `registry=${who.registry} as-of=${result.asOf}` +
    (result.job === undefined ? '' : ` job=${result.job}`) +
    (result.contains === undefined ? '' : ` contains="${result.contains}"`) +
    (result.since === undefined ? '' : ` since=${result.since}`) +
    (result.before === undefined ? '' : ` before=${result.before}`) +
    (result.priority === undefined ? '' : ` priority=${result.priority}`) +
    (result.channel === undefined ? '' : ` channel=${result.channel}`) +
    (result.topic === undefined ? '' : ` topic=${result.topic}`) +
    (result.from === undefined ? '' : ` from=${result.from}`) +
    (result.excludeFrom === undefined ? '' : ` exclude-from=${result.excludeFrom}`) +
    (result.id === undefined ? '' : ` id=${result.id}`) +
    (result.inReplyTo === undefined ? '' : ` in-reply-to=${result.inReplyTo}`) +
    (result.bodyKind === undefined ? '' : ` body-kind=${result.bodyKind}`) +
    (result.result === undefined ? '' : ` result=${result.result}`) +
    (result.thread === undefined ? '' : ` thread=${result.thread}`) +
    (result.with === undefined ? '' : ` with=${result.with}`) +
    (result.key === undefined ? '' : ` key=${result.key}`) +
    (result.repo === undefined ? '' : ` repo=${result.repo}`) +
    (result.jobStatus === undefined ? '' : ` status=${result.jobStatus}`) +
    (result.provider === undefined ? '' : ` provider=${result.provider}`) +
    (result.tier === undefined ? '' : ` tier=${result.tier}`) +
    (result.diverged === true ? ' diverged' : ''));

  const claims = result.claims;
  if (claims.status !== 'ok') {
    lines.push('claims=unknown');
  } else {
    lines.push(`claims=${claims.claims.length} source=${claims.source} ` +
      `owner-match=${claims.owner.identity ?? 'label'} registry=${claims.owner.registry}` +
      mineSkipped(claims.skipped));
    for (const row of claims.claims) {
      const blocked = row.jobs === undefined ? 'unknown'
        : row.jobs.length === 0 ? 'none'
        : row.jobs.map(job => `${job.id}(${job.status})`).join(',');
      lines.push(`  ${row.key} owner=${row.owner} origin=${row.origin} ` +
        `until=${new Date(row.leaseUntil).toISOString()} source=${row.sourceId} jobs=${blocked}` +
        claimMessageSuffix(row.message));
    }
  }

  const claimDrift = result.claimDrift;
  if (claimDrift.status !== 'ok') {
    lines.push('claim-drift=unknown');
  } else {
    lines.push(`claim-drift=${claimDrift.state} total=${claimDrift.total ?? 'unknown'} ` +
      `shown=${claimDrift.items.length}${claimDrift.truncated ? '+truncated' : ''} ` +
      `bus=${claimDrift.bus} coordination=${claimDrift.coordination}` +
      `${claimDrift.missing.length === 0 ? '' : ` missing=${claimDrift.missing.join(',')}`}`);
    for (const item of claimDrift.items) {
      const owners = item.kind === 'owner-mismatch'
        ? ` bus-owner=${item.busOwner ?? item.owner} coord-owner=${item.coordOwner ?? 'unknown'}`
        : ` owner=${item.owner}`;
      lines.push(`  ${item.kind} id=${item.id} cursor=${item.cursor} received=${item.receivedAt}` +
        `${owners} leaseUntil=${item.leaseUntil}` +
        `${item.act === undefined ? '' : ` act=${item.act}`}`);
    }
  }

  const workClaims = result.workClaims;
  if (workClaims.status !== 'ok') {
    lines.push('work-claims=unknown');
  } else {
    lines.push(`work-claims=${workClaims.matched} shown=${workClaims.claims.length}` +
      `${workClaims.truncated ? '+truncated' : ''} source=${workClaims.source}` +
      `${workClaims.messageSkipped === undefined ? '' : ` message-skipped=${workClaims.messageSkipped}`}`);
    for (const row of workClaims.claims) {
      const message = row.message.status === 'resolved'
        ? ` [${row.message.priority} from ${row.message.from} to ${row.message.to}] ${row.message.summary}`
        : ` message=${row.message.status}`;
      lines.push(`  ${row.id} cursor=${row.cursor} owner=${row.owner} state=${row.state} ` +
        `leaseUntil=${new Date(row.leaseUntil).toISOString()}${message}`);
    }
  }

  const jobs = result.jobs;
  if (jobs.status !== 'ok') {
    lines.push(`jobs=unknown feed=${jobs.status}${jobs.status === 'refused'
      ? `:${jobs.reason}${jobs.receipt === undefined ? '' : ` receipt=${jobs.receipt.id}`}` : ''}`);
  } else {
    lines.push(`jobs=${jobs.open} shown=${jobs.jobs.length}${jobs.truncated ? '+truncated' : ''} ` +
      `holds=${jobs.holds} receipts=${jobs.receipts}` +
      mineSkipped(jobs.skipped));
    for (const job of jobs.jobs) {
      const title = mineField(job.title, 80);
      const detail = job.detail === undefined ? '' : mineField(job.detail, 120);
      const keys = (list: string[] | null): string => list === null ? '-' : mineField(list.join(','), 400);
      const claimable = job.claimable === null ? 'unknown' : job.claimable ? 'yes' : 'no';
      lines.push(`  ${job.id} ${job.status}${title === '' ? '' : ` "${title}"`}` +
        `${detail === '' ? '' : ` detail="${detail}"`} ` +
        `claimable=${claimable}${job.act === undefined ? '' : ` act=${job.act}`} addressed=${job.addressed} announced=${job.announced} owner=${job.owner} repo=${job.repo}` +
        `${job.priority === undefined ? '' : ` priority=${job.priority}`}${busWorkJobDispatch(job.dispatch)} ` +
        `free=${keys(job.freeKeys)} held=${keys(job.heldKeys)} holders=${mineHolders(job.holders)} post=${job.postId}` +
        `${job.statusId === null ? '' : ` status=${job.statusId}`}${busWorkJobResultSuffix(job)}` +
        `${job.diverged === true ? ' diverged' : ''}`);
    }
  }

  const announced = result.announced;
  if (announced.status !== 'ok') {
    lines.push(`announced=unknown ${announced.status}` +
      `${announced.status === 'refused'
        ? `:${announced.reason}${announced.receipt === undefined ? '' : ` receipt=${announced.receipt.id}`}` : ''}`);
  } else {
    lines.push(`announced=${announced.matched} shown=${announced.items.length}` +
      `${announced.truncated ? '+truncated' : ''}` +
      mineSkipped(announced.skipped));
    for (const job of announced.items) {
      const title = mineField(job.title, 80);
      const detail = job.detail === undefined ? '' : mineField(job.detail, 120);
      const keys = job.claimKeys.length === 0 ? 'none' : mineField(job.claimKeys.join(','), 400);
      const held = job.held === null ? 'unknown' : job.held ? 'yes' : 'no';
      const keyList = (list: string[] | null): string => list === null ? '-' : mineField(list.join(','), 400);
      lines.push(`  ${job.id} ${job.status}${title === '' ? '' : ` "${title}"`}` +
        `${detail === '' ? '' : ` detail="${detail}"`} ` +
        `owner=${job.owner} to=${job.to} provider=${job.provider} repo=${job.repo}` +
        `${job.priority === undefined ? '' : ` priority=${job.priority}`}${busWorkJobDispatch(job.dispatch)} keys=${keys} ` +
        `held=${held} free=${keyList(job.freeKeys)} heldkeys=${keyList(job.heldKeys)} holders=${mineHolders(job.holders)} ` +
        `updated=${new Date(job.updatedAt).toISOString()} post=${job.postId}` +
        `${job.statusId === null ? '' : ` status=${job.statusId}`}${busWorkJobResultSuffix(job)}` +
        `${job.diverged === true ? ' diverged' : ''}`);
    }
  }

  const statuses = result.statuses;
  if (statuses.status !== 'ok') {
    lines.push('statuses=unknown');
  } else {
    const resultsNote = statuses.results === undefined ? '' :
      ` results=${statuses.results.source}` +
      (statuses.results.skipped > 0 ? `:skipped=${statuses.results.skipped}` : '');
    lines.push(`statuses=${statuses.matched} shown=${statuses.items.length}` +
      `${statuses.truncated ? '+truncated' : ''} source=${statuses.source}${resultsNote}`);
    for (const row of statuses.items) {
      const keys = row.claimKeys.length === 0 ? 'none' : mineField(row.claimKeys.join(','), 400);
      const keyList = (list: string[]): string => list.length === 0 ? 'none' : mineField(list.join(','), 400);
      lines.push(`  ${row.jobId} ${row.status} owner=${row.owner} provider=${row.provider} ` +
        `repo=${row.repo} keys=${keys} held=${row.held ? 'yes' : 'no'} ` +
        `free=${keyList(row.freeKeys)} heldkeys=${keyList(row.heldKeys)} ` +
        `holders=${mineHolders(row.holders)}${row.holdersTruncated ? '+truncated' : ''} ` +
        `updated=${new Date(row.updatedAt).toISOString()}` +
        `${row.result === undefined ? '' : busWorkJobResultSuffix({ result: row.result })}` +
        `${row.diverged === true ? ' diverged' : ''}`);
    }
  }

  const next = result.next;
  if (next.status !== 'ok') {
    lines.push(`next=unknown ${next.status}`);
  } else {
    lines.push(`next=${next.matched} shown=${next.items.length}${next.truncated ? '+truncated' : ''} ` +
      `holds=${next.holds}` + mineSkipped(next.skipped));
    for (const item of next.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from}`;
      const held = item.held === null ? 'unknown' : item.held ? 'yes' : 'no';
      const holder = item.holder === null ? '' : ` holder=${item.holder}`;
      lines.push(`  [${item.priority} ${item.kind} id=${item.id} from ${from} to ${item.to}] ${item.summary} ` +
        `held=${held}${holder}${item.act === undefined ? '' : ` act=${item.act}`} expires=${item.expiresAt}`);
    }
  }

  const handoffs = result.handoffs;
  if (handoffs.status !== 'ok') {
    lines.push(`handoffs=unknown ${handoffs.status}`);
  } else {
    lines.push(`handoffs=${handoffs.matched} shown=${handoffs.items.length}${handoffs.truncated ? '+truncated' : ''} ` +
      `holds=${handoffs.holds}` + mineSkipped(handoffs.skipped));
    for (const item of handoffs.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from}`;
      const held = item.held === null ? 'unknown' : item.held ? 'yes' : 'no';
      const holder = item.holder === null ? '' : ` holder=${item.holder}`;
      lines.push(`  [${item.priority} handoff id=${item.id} task=${item.taskId} from ${from} to ${item.to}] ${item.summary} ` +
        `held=${held}${holder}${item.act === undefined ? '' : ` act=${item.act}`} expires=${item.expiresAt}`);
    }
  }

  const deadLetters = result.deadLetters;
  if (deadLetters.status !== 'ok') {
    lines.push(`dead-letters=unknown ${deadLetters.status}`);
  } else {
    lines.push(`dead-letters=${deadLetters.matched} shown=${deadLetters.items.length}${deadLetters.truncated ? '+truncated' : ''}` +
      mineSkipped(deadLetters.skipped));
    for (const item of deadLetters.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from ?? 'unknown'}`;
      lines.push(`  [${item.priority} dead-letter id=${item.id} dir=${item.direction} from ${from} to ${item.to ?? 'unknown'}] ${item.summary} ` +
        `expires=${item.expiresAt}`);
    }
  }

  const contextReplies = result.contextReplies;
  if (contextReplies.status !== 'ok') {
    lines.push(`context-replies=unknown ${contextReplies.status}`);
  } else {
    lines.push(`context-replies=${contextReplies.matched} shown=${contextReplies.items.length}` +
      `${contextReplies.truncated ? '+truncated' : ''}` +
      `${contextReplies.source === 'missing' ? ' source=missing' : ''} corrupt=${contextReplies.corrupt}`);
    for (const item of contextReplies.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from}`;
      lines.push(`  [${item.priority} reply id=${item.id} from ${from} to ${item.to}] ${item.summary} ` +
        `prepared=${item.ts} expires=${item.expiresAt} exit=${item.workerExitCode}` +
        `${item.act === undefined ? '' : ` act=${item.act}`}`);
    }
  }

  const threads = result.threads;
  if (threads.status !== 'ok') {
    lines.push(`threads=unknown ${threads.status}`);
  } else {
    lines.push(`threads=${threads.matched} shown=${threads.items.length}${threads.truncated ? '+truncated' : ''}` +
      mineSkipped(threads.skipped));
    for (const item of threads.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from}`;
      lines.push(`  [${item.kind} id=${item.messageId} thread=${item.id} from ${from} to ${item.waitingOn}] ` +
        `${item.subject} waiting=${plainAge(item.waitingMs)} messages=${item.messageCount}`);
    }
  }

  const awaiting = result.awaiting;
  if (awaiting.status !== 'ok') {
    lines.push(`awaiting=unknown ${awaiting.status}`);
  } else {
    lines.push(`awaiting=${awaiting.matched} shown=${awaiting.items.length}${awaiting.truncated ? '+truncated' : ''}` +
      mineSkipped(awaiting.skipped));
    for (const item of awaiting.items) {
      const on = item.waitingOnAgent ? `agent:${item.waitingOnAgent}` : `label ${item.waitingOn}`;
      lines.push(`  [${item.kind} id=${item.messageId} thread=${item.id} from ${item.from} to ${on}] ` +
        `${item.subject} waiting=${plainAge(item.waitingMs)} messages=${item.messageCount}`);
    }
  }

  const blocked = result.blocked;
  if (blocked.status !== 'ok') {
    lines.push(`blocked=unknown ${blocked.status}`);
  } else {
    lines.push(`blocked=${blocked.matched} shown=${blocked.items.length}${blocked.truncated ? '+truncated' : ''}` +
      mineSkipped(blocked.skipped));
    for (const item of blocked.items) {
      const from = item.fromAgent ? `agent:${item.fromAgent}` : `label ${item.from}`;
      lines.push(`  [${item.kind} id=${item.messageId} thread=${item.id} from ${from} to ${item.to}] ` +
        `${item.subject} blocked=${plainAge(item.blockedMs)} messages=${item.messageCount}`);
    }
  }

  const wakes = result.wakes;
  if (wakes.status !== 'ok') {
    lines.push(`wakes=unknown ${wakes.status}`);
  } else {
    lines.push(`wakes=${wakes.matched} shown=${wakes.wakes.length}` +
      `${wakes.scope === 'label' ? ' scope=label' : ''}${wakes.truncated ? '+truncated' : ''}` +
      mineSkipped(wakes.skipped));
    for (const wake of wakes.wakes) {
      lines.push(`  ${new Date(wake.at).toISOString()} ${wake.id} ${wake.from} -> ${wake.to}` +
        agentWakeClaimHolderSuffix(wake) + agentWakeMessageSuffix(wake));
    }
  }

  const inbox = result.inbox;
  if (inbox.status !== 'ok') {
    lines.push(`inbox=unknown ${inbox.status}`);
  } else {
    lines.push(`inbox=${inbox.matched} shown=${inbox.messages.length}${inbox.truncated ? '+truncated' : ''} ` +
      `nextCursor=${inbox.nextCursor}` + mineSkipped(inbox.skipped));
    for (const message of inbox.messages) {
      const where = message.kind === 'channel' ? `#${message.channel}` : message.kind;
      const from = message.fromAgent ? `agent:${message.fromAgent}` : `label ${message.from}`;
      const held = message.held === undefined ? '' :
        ` held=${message.held === null ? 'unknown' : message.held ? 'yes' : 'no'}${message.holder ? ` holder=${message.holder}` : ''}`;
      const job = message.job === undefined ? '' : ` ${busInboxJobMarker(message.job)}`;
      lines.push(`  [${message.priority} ${where} id=${message.id} from ${from}${held}${job}` +
        `${message.act === undefined ? '' : ` act=${message.act}`}] ${message.summary}`);
    }
  }

  const mailbox = result.mailbox;
  if (mailbox.status !== 'ok') {
    lines.push(`mailbox=unknown ${mailbox.status}`);
  } else {
    lines.push(`mailbox=${mailbox.matched} shown=${mailbox.messages.length}${mailbox.truncated ? '+truncated' : ''}`);
    for (const message of mailbox.messages) {
      lines.push(`  [${message.priority} legacy id=${message.id} from ${message.from} to ${message.to}] ` +
        `${message.summary} expires=${message.expiresAt}` +
        `${message.act === undefined ? '' : ` act=${message.act}`}`);
    }
  }

  const board = result.board;
  if (board.status !== 'ok') {
    lines.push(`board=unknown ${board.status}`);
  } else {
    const peers = board.peers.length === 0 ? '-' : board.peers.join(',');
    lines.push(`board peers=${peers} claims=${board.claims} threads=${board.threads.length} ` +
      `deliveries=${board.deliveries.matched} shown=${board.deliveries.items.length}` +
      `${board.deliveries.truncated ? '+truncated' : ''} tasks=${board.tasks.matched} ` +
      `shown=${board.tasks.items.length}${board.tasks.truncated ? '+truncated' : ''}`);
    for (const thread of board.threads) {
      const title = mineField(neutralisePageText(thread.content.text), 80);
      const counts = thread.tasks;
      lines.push(`  thread ${thread.id} members=${thread.members.join(',')} ` +
        `pending=${thread.pendingDeliveries} tasks=open:${counts.open},held:${counts.held},` +
        `ambiguous:${counts.ambiguous},unknown:${counts.unknown}` +
        `${title === '' ? '' : ` "${title}"`}`);
    }
    for (const delivery of board.deliveries.items) {
      lines.push(`  [delivery id=${delivery.id} thread=${delivery.threadId} from ${delivery.sender} ` +
        `to ${delivery.recipient}] ${delivery.summary}` +
        `${delivery.act === undefined ? '' : ` act=${delivery.act}`}`);
    }
    for (const task of board.tasks.items) {
      const owner = task.owner === null ? '' :
        ` owner=${task.owner.peerId} until=${new Date(task.owner.leaseUntil).toISOString()}`;
      lines.push(`  [task id=${task.id} thread=${task.threadId} item=${task.itemId} hold=${task.hold}` +
        `${task.claimed ? ' claimed' : ''}${owner}] ${task.title}` +
        `${task.act === undefined ? '' : ` act=${task.act}`}`);
    }
  }

  const workBoard = result.workBoard;
  if (workBoard.status !== 'ok') {
    lines.push(`work-board=unknown ${workBoard.status}`);
  } else {
    lines.push(`work-board=${workBoard.matched} shown=${workBoard.items.length}` +
      `${workBoard.truncated ? '+truncated' : ''}` +
      `${workBoard.claims === undefined ? '' : ` claims=${workBoard.claims}`}` +
      `${workBoard.coordination === undefined ? '' : ` coordination=${workBoard.coordination}`}` +
      mineSkipped(workBoard.skipped));
    for (const item of workBoard.items) {
      const owner = item.owner ?? 'unowned';
      const blocked = item.blockedOn === null ? '' : ` blocked-on=${mineField(item.blockedOn, 120)}`;
      const missing = item.missing.length === 0 ? '' : ` missing=${mineField(item.missing.join(','), 200)}`;
      lines.push(`  [${item.state} id=${item.id} ${item.roles.join('+')} owner=${owner} ` +
        `claim=${item.claimReceipt ?? 'none'} ${item.channel}${item.channelRef === null ? '' : ` ref=${item.channelRef}`}] ` +
        `received=${item.receivedAt}${blocked}${missing}`);
    }
  }

  const sessions = result.sessions;
  if (sessions.status !== 'ok') {
    lines.push(`sessions=unknown ${sessions.status}`);
  } else {
    lines.push(`sessions=${sessions.matched} shown=${sessions.sessions.length}` +
      `${sessions.truncated ? '+truncated' : ''} source=${sessions.source} unreadable=${sessions.unreadable}`);
    for (const session of sessions.sessions) {
      const needs = session.needs.length === 0 ? 'none' : mineField(session.needs.join(','), 200);
      lines.push(`  ${session.job} rev=${session.revision} attempt=${session.attempt} at=${session.at} ` +
        `lane=${session.lane} model=${session.model} tier=${session.minTier} repo=${session.repo} ` +
        `signal=${session.signal}${session.pressure ? ' pressure' : ''} needs=${needs} ` +
        `head=${session.head} resumeBy=${session.resumeBy}` +
        `${session.act === undefined ? '' : ` act=${session.act}`}`);
    }
  }

  const subagents = result.subagents;
  if (subagents.status !== 'ok') {
    lines.push(`subagents=unknown ${subagents.status}`);
  } else {
    lines.push(`subagents=${subagents.matched} shown=${subagents.subagents.length}` +
      `${subagents.truncated ? '+truncated' : ''} source=${subagents.source} unreadable=${subagents.unreadable}`);
    for (const sub of subagents.subagents) {
      const reasons = sub.reasonCodes.length === 0 ? '' : ` reasons=${mineField(sub.reasonCodes.join(','), 200)}`;
      const scope = sub.writeScope.length === 0 ? '' : ` scope=${mineField(sub.writeScope.join(' '), 200)}`;
      lines.push(`  ${sub.id} parent=${mineField(sub.parentId, 128)} depth=${sub.depth} tier=${sub.tier} ` +
        `state=${sub.state} lane=${sub.lane ?? 'unrouted'} model=${sub.model ?? 'unknown'} at=${sub.createdAt}` +
        `${reasons}${scope}`);
    }
  }

  const coordination = result.coordination;
  if (coordination.status !== 'ok') {
    lines.push(`coordination=unknown ${coordination.status}`);
  } else {
    lines.push(`coordination source=${coordination.source} ` +
      `messages=${coordination.messages.matched} shown=${coordination.messages.items.length}` +
      `${coordination.messages.truncated ? '+truncated' : ''} ` +
      `proposals=${coordination.proposals.matched} shown=${coordination.proposals.items.length}` +
      `${coordination.proposals.truncated ? '+truncated' : ''} ` +
      `returns=${coordination.returns.matched} shown=${coordination.returns.items.length}` +
      `${coordination.returns.truncated ? '+truncated' : ''}`);
    for (const message of coordination.messages.items) {
      lines.push(`  [message id=${message.id} from ${message.from} to ${message.to}] ` +
        `${message.body} at=${message.at} expires=${message.expiresAt}`);
    }
    for (const proposal of coordination.proposals.items) {
      lines.push(`  [proposal id=${proposal.id} to ${proposal.to}] ${proposal.repo} ${proposal.task} ` +
        `at=${proposal.at} expires=${proposal.expiresAt}`);
    }
    for (const ret of coordination.returns.items) {
      lines.push(`  [return claim=${ret.id} agent=${ret.agent} at=${ret.at}] ` +
        `receipt id=${ret.message.id} from ${ret.message.from} to ${ret.message.to} ` +
        `${ret.message.body} expires=${ret.message.expiresAt}`);
    }
  }

  const channels = result.channels;
  if (channels.status !== 'ok') {
    lines.push(`channels=unknown ${channels.status}`);
  } else {
    const names = channels.channels.map(channel => `${channel.name}(${channel.memberCount})`).join(',');
    lines.push(`channels=${channels.channels.length} source=${channels.source}${names === '' ? '' : ` ${names}`}`);
  }

  const sendGate = result.sendGate;
  lines.push(`sendGate=${sendGate.state} kill=${sendGate.kill.state}:${sendGate.kill.reason} ` +
    `pause=${sendGate.pause.state}` +
    `${sendGate.pause.reason === null ? '' : `:${sendGate.pause.reason}`}` +
    `${sendGate.pause.since === null ? '' : ` since=${sendGate.pause.since}`}`);

  const orgOutbox = result.orgOutbox;
  if (orgOutbox.status !== 'ok') {
    lines.push(`org-outbox=unknown ${orgOutbox.status}`);
  } else {
    lines.push(`org-outbox=${orgOutbox.matched} shown=${orgOutbox.events.length}` +
      `${orgOutbox.truncated ? '+truncated' : ''} source=${orgOutbox.source}`);
    for (const event of orgOutbox.events) {
      lines.push(`  [org-membership id=${event.id} rev=${event.revision} role=${event.roleId} ` +
        `${event.tier} ${event.status} actor=${event.actor}] at=${event.at}` +
        `${event.act === undefined ? '' : ` act=${event.act}`}`);
    }
  }

  const busMirror = result.busMirror;
  lines.push(`busMirror=${busMirror.state} pending=${busMirror.pending ?? 'unknown'} ` +
    `stale=${busMirror.stale ?? 'unknown'} cursor=${busMirror.cursor ?? 'unknown'}` +
    `${busMirror.pendingSince === null ? '' : ` since=${busMirror.pendingSince}`}` +
    `${busMirror.omitted === null ? '' : ` omitted=${busMirror.omitted}`}` +
    `${busMirror.windowed === null ? '' : ` windowed=${busMirror.windowed}`}`);

  const seats = result.seats;
  if (seats !== undefined) {
    if (seats.status !== 'ok') {
      lines.push(`seats=unknown ${seats.status}`);
    } else {
      lines.push(`seats=${seats.matched} shown=${seats.seats.length}${seats.truncated ? '+truncated' : ''}`);
      for (const seat of seats.seats) {
        const refs = seat.handoffs.map(h => `${h.work.kind}:${h.work.ref}`).join(' ');
        const act = seat.handoffs.length === 0 || seat.handoffs[0]!.act === undefined
          ? '' : ` act=${seat.handoffs[0]!.act}`;
        lines.push(`  seat=${seat.seatId} participant=${seat.participantId} state=${seat.state} ` +
          `handoffs=${seat.handoffs.length}${refs === '' ? '' : ` ${mineField(refs, 400)}`}${act}`);
      }
    }
    const notices = seats.notices;
    if (notices !== undefined) {
      if (notices.status !== 'ok') {
        lines.push(`seat-notices=unknown ${notices.status}`);
      } else {
        lines.push(`seat-notices=${notices.matched} shown=${notices.notices.length}` +
          `${notices.truncated ? '+truncated' : ''} source=${notices.source}` + mineSkipped(notices.skipped));
        for (const notice of notices.notices) {
          lines.push(`  [seat-notice id=${notice.handoffId} seat=${notice.seatId} ` +
            `participant=${notice.participantId ?? 'unknown'} state=${notice.state ?? 'unknown'} ` +
            `work=${notice.work.kind}:${mineField(notice.work.ref, 200)} owed=${notice.owed.join(',')} ` +
            `bus=${notice.bus ?? 'untried'} owner=${notice.owner ?? 'untried'} ` +
            `created=${notice.createdAt ?? 'unknown'}]` +
            `${notice.act === undefined ? '' : ` act=${notice.act}`}`);
        }
      }
    }
  }

  const forum = result.forum;
  if (forum !== undefined) {
    if (forum.status !== 'ok') {
      lines.push(`forum=unknown ${forum.status}`);
    } else {
      lines.push(`forum=${forum.matched} shown=${forum.items.length}${forum.truncated ? '+truncated' : ''}` +
        mineSkipped(forum.skipped));
      for (const item of forum.items) {
        const facts = item.kind === 'commitment'
          ? `owner=${item.owner ?? 'unknown'} status=${item.status ?? 'unknown'}` +
            `${item.deadline === undefined ? '' : ` due=${item.deadline}`}`
          : item.kind === 'proposal'
            ? `decision=${item.decision ?? 'unknown'}`
            : 'awaiting=reply';
        const jobs = item.jobIds.length === 0 ? '' : ` jobs=${mineField(item.jobIds.join(','), 200)}`;
        lines.push(`  [${item.kind} id=${item.postId} thread=${item.threadId} channel=${item.channelId}] ` +
          `"${item.text}" ${facts} author=${item.authorId}${jobs} created=${item.createdAt}` +
          `${item.act === undefined ? '' : ` act=${item.act}`}`);
      }
    }
  }

  const peers = result.peers;
  if (peers !== undefined) {
    if (peers.status !== 'ok') {
      lines.push(`peers=unknown ${peers.status}` +
        `${peers.status === 'unavailable' ? `:${peers.reason}` : ''}`);
    } else {
      lines.push(`peers=${peers.matched} shown=${peers.items.length}${peers.truncated ? '+truncated' : ''}` +
        mineSkipped(peers.skipped));
      for (const item of peers.items) {
        const jobs = item.jobIds.length === 0 ? '' : ` jobs=${mineField(item.jobIds.join(','), 200)}`;
        lines.push(`  [${item.priority} peer id=${item.id} from ${item.from} to ${item.to}] ` +
          `${item.summary} admitted=${item.admittedFor.join(',')} received=${item.receivedAt}` +
          `${item.expiresAt === null ? ' expires=unknown' : ` expires=${item.expiresAt}`}${jobs}`);
      }
    }
  }

  const peerDispatch = result.peerDispatch;
  if (peerDispatch !== undefined) {
    if (peerDispatch.status !== 'ok') {
      lines.push(`peer-dispatch=unknown ${peerDispatch.status}` +
        `${peerDispatch.status === 'unavailable' ? `:${peerDispatch.reason}` : ''}`);
    } else {
      lines.push(`peer-dispatch=${peerDispatch.matched} shown=${peerDispatch.items.length}` +
        `${peerDispatch.truncated ? '+truncated' : ''}`);
      for (const item of peerDispatch.items) {
        const sent = item.sent === undefined ? 'none' : item.sent;
        const reason = item.reason === undefined ? '' : ` reason=${item.reason}`;
        lines.push(`  [peer-dispatch receipt=${item.receiptId} peer=${item.peer} ` +
          `consumer=${item.consumer} job=${item.jobId} queue=${item.queueId}] ` +
          `outcome=${item.outcome} sent=${sent} at=${item.at}${reason}` +
          `${item.act === undefined ? '' : ` act=${item.act}`}`);
      }
    }
  }

  const trail = result.trail;
  if (trail !== undefined) {
    if (trail.status !== 'ok') {
      lines.push(`trail=unknown ${trail.status}` +
        `${trail.status === 'unavailable' ? `:${trail.reason}` : ''}`);
    } else {
      lines.push(`trail=${trail.matched} shown=${trail.items.length}` +
        `${trail.truncated ? '+truncated' : ''} source=${trail.source} unreadable=${trail.unreadable}`);
      for (const item of trail.items) {
        const job = item.jobId === undefined ? '' : ` job=${item.jobId}`;
        const facts = [
          item.mine ? 'mine' : 'pickup',
          `owner=${item.owner}`,
          `expired=${new Date(item.leaseUntil).toISOString()}`,
          `heartbeat=${plainAge(item.heartbeatAgeMs)} ago`,
        ];
        if (item.checkpoint === true) facts.push('checkpoint');
        if (item.worktree !== undefined) facts.push(`worktree=${mineField(item.worktree, 120)}`);
        if (item.note !== undefined) facts.push(`"${mineField(item.note, 120)}"`);
        lines.push(`  [trail ${item.claimKey}] ${facts.join(' ')}${job}` +
          `${item.act === undefined ? '' : ` act=${item.act}`}`);
      }
    }
  }

  const agentSessions = result.agentSessions;
  if (agentSessions !== undefined) {
    if (agentSessions.status !== 'ok') {
      lines.push(`agent-sessions=unknown ${agentSessions.status}` +
        `${agentSessions.status === 'unavailable' ? `:${agentSessions.reason}` : ''}`);
    } else {
      lines.push(`agent-sessions=${agentSessions.matched} shown=${agentSessions.sessions.length}` +
        `${agentSessions.truncated ? '+truncated' : ''} source=${agentSessions.source}` +
        ` degraded=${agentSessions.degraded}`);
      for (const session of agentSessions.sessions) {
        const job = session.jobId === null ? '' : ` job=${session.jobId}`;
        const queue = session.queueStatus === null ? '' : ` queue=${session.queueStatus}`;
        lines.push(`  ${session.id} agent=${session.agentId} v${session.agentVersion} ` +
          `env=${session.environmentId} turn=${session.turn}${job}${queue} at=${session.at}` +
          `${session.queueError ? ' queue-unreadable' : ''}` +
          `${session.act === undefined ? '' : ` act=${session.act}`}`);
      }
    }
  }
  return lines;
}
