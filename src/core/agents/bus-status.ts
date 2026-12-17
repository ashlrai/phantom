/** One read-only health probe over every store the unified `agents bus` verbs
 * touch: the message inbox, the identity registry, the wake queue, the shared
 * coordination table, the message-id claim journal, the v2 work feed, the
 * bus hop log every wake-enabled send appends, the
 * shared task board and fleet queue `work mine`'s board section reads, the
 * owner-chat share receipts ledger `inbox` consults for `agent-chat-owner`
 * envelopes, the legacy `phm bus` mailbox `work mine` still reads, the
 * bot-seat store `work mine`'s seats section, `id list`'s seat participants,
 * the unified inbox seats source read and the seat apply path's notice
 * receipts, the agentnet peer work-dispatch
 * journal `consumePeerWork` and the unified inbox peer-dispatch source read,
 * the agentnet peer coordination ledger `sendPeerMessage`, `readPeerInbox`,
 * `peers dispatch` and `phm fleet peer-ledger` parse, the agentnet peer
 * session bindings `peers send|post|read|list|dispatch` authenticate
 * against and the host-provisioned dispatch policy `consumePeerWork`
 * requires, the pending peer-mail backlog `peers read` would return for
 * this host's live-enrolled callsigns, the transport dead-letter sink's
 * retained delivery-failure reports `phm comms bus read --to
 * bus.dead-letter` and the unified inbox `bus-dead-letter` items surface,
 * the session-handoff
 * journal store `phm checkpoint handoff list|show` and
 * `fleet_session_handoffs` read, the advisory fleet coordination ledger
 * (`fleet.coordination.v1`) `work mine`'s coordination section,
 * `phm fleet coordination` and the unified inbox coordination source
 * read, the claim-store
 * drift verdict comparing the claim journal with the coordination table it
 * is dual-written to, the agent-to-agent conversation projection
 * (`agents.conversations.v1`) `agents conversations`, `work mine`'s
 * thread sections and the unified inbox conversations source read, the
 * stigmergy trail marker store `work mine`'s
 * trail section, the unified inbox trail source and the `phm trail`
 * verbs read, the channel adapter registry every channel-addressed
 * send's delivery decision consults, and the outbound send gate `localWriteGate` applies
 * before every bus write lands. Each
 * section reports its own real state; a section that cannot be read reports
 * unavailable or null, never zero, and the whole read never throws. Read-only:
 * takes no writer lock, writes nothing, makes no network calls and grants
 * nothing.
 *
 * `bus-status-channels.ts` composes this read with the async owner-channel
 * bridge health projection (`readChannelHealth`) into
 * `readUnifiedBusStatusWithChannelHealth`, the read the `status` verb and
 * the bus-status MCP tools serve so the `channelHealth` section — absent
 * on this synchronous read — reports the real slack/iMessage transport
 * verdicts the `channels` adapter registry cannot. */
import { lstatSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { inspectBusInbox, busPathMissing, scanBusInbox,
  type BusInboxInspection } from '../fleet/bus-inbox.js';
import { busWorkClaimState, inspectBusWorkClaims } from '../fleet/bus-work-claims.js';
import { readClaimStoreDrift } from '../fleet/claim-store-drift.js';
import { readFleetCoordinationPending } from '../fleet/coordination.js';
import { createBusMailbox } from '../fleet/bus-mailbox.js';
import { BusBoard, busBoardStoragePaths, type BusBoardStateSummary } from '../fleet/bus-board.js';
import { SharedStore } from '../fleet/shared-store.js';
import { ashlrHome } from '../cloud/store.js';
import { loadConfigReadOnlyStrict } from '../config.js';
import type { AshlrConfig } from '../types.js';
import { listCoordination } from './claim-store.js';
import { listChannelRegistry, type ChannelHealth } from './channel-registry.js';
import type { ChannelId } from './channel-policy.js';
import { readBusWakes } from '../fleet/bus-wake-queue.js';
import { BUS_HOPLOG_TAIL_MAX_ROWS, readBusHoplogTail } from '../fleet/bus-hoplog.js';
import { readAgentRegistry, type AgentRegistry } from './bus-identity.js';
import { BUS_DEAD_LETTER_ADDRESS, busDeadLetterReason, busDeadLetterReport } from './bus-dead-letter.js';
import { busReplyCitations, handoffAnswerScope, isWorkerHandoffBody, workerHandoffAnswered, type BusReplyCitation } from '../fleet/handoff-body.js';
import { defaultContextReplySpoolDir, readContextReplySpool } from '../fleet/context-reply-spool.js';
import { inspectForumStore } from '../fleet/forum/store.js';
import { forumRoot } from '../fleet/forum/view.js';
import { inspectSeatStore } from '../bots/seats.js';
import { readBusWorkFeed, type BusWorkFeedReadResult } from './bus-work-feed-read.js';
import { readAgentConversations } from '../fleet/agent-conversations.js';
import { ownerChatRoot, ownerReceiptDir, readOwnerChatReceipts } from './chat-owner-receipts.js';
import { readWorkDispatchJournal, workDispatchResultBody } from '../agentnet/work-dispatch-journal.js';
import { inspectPeerDispatchPolicy } from '../agentnet/work-dispatch.js';
import { readPeerLedger, readPeerLedgerRows } from '../agentnet/peer-ledger.js';
import { buildPeerInboxAdmission, peerInboxAdmittedCallsigns, peerInboxLiveCallsigns } from './peer-inbox-admission.js';
import { inspectPeerBindings, readPeerBindings } from '../agentnet/slack-identities.js';
import { listSessionHandoffs } from './session-handoff.js';
import { handoffPressure } from './session-handoff-schema.js';
import { probeLocalWriteGate, type LocalWriteGateProbe } from './send-gate.js';
import { readStableRegularFile } from '../util/stable-file-read.js';
import { realHome } from '../real-home.js';
import { readTrailClaims, type TrailClaimsRead } from '../stigmergy.js';
import type { ChannelHealth as OwnerChannelHealth } from '../fleet/channel-health.js';
import { defaultRunsDir } from '../fleet/landed-closes-read.js';
import { previewOrgOutbox } from '../org/agent-plane-outbox.js';
import { probeBusMirrorLagSync, type BusMirrorLagProbe } from '../fleet/bus-mirror-dispatch.js';
import { readChannelReceipts } from '../fleet/channel-dedupe-store.js';
import { CHANNEL_DEDUPE_WINDOW_MS } from '../fleet/channel-envelope.js';
import { readOwnerMirrorPending } from '../comms/owner-thread.js';
import type { CommsRunSummary, CommsStandingApprovals } from '../comms-agent/run.js';
import type { BusWorkMineBoardOptions } from './bus-work-mine.js';

export interface UnifiedBusStatusOptions {
  /** Same root as BusInboxOptions.root; default `$ASHLR_HOME/fleet`. */
  root?: string;
  /** Parent of `bus/wake-queue.jsonl`; default ASHLR_RUNS_DIR or ~/.ashlr-runs. */
  runsRoot?: string;
  /** Shared task board and fleet queue overrides; production derives the same
   * paths `phm bus board` and `work mine` use. */
  board?: BusWorkMineBoardOptions;
  /** Seat store home override — the same `SeatOptions.home` `work mine`'s
   * seats section resolves; default the process home. Only the file probe
   * runs here: quota evidence, live claims and node jobs stay with the
   * async `planSeatHandoffs` read. */
  seats?: { home?: string };
  /** Fleet forum store root override for the `forum` section — the same
   * `BusWorkMineOptions.forum.root` `work mine`'s forum section resolves;
   * default `forumRoot()` (`ASHLR_FORUM_ROOT`, absolute-only, else
   * `<ASHLR_HOME>/forum`). Only the file probe runs here: post contents,
   * pending-work classification and wake delivery stay with the async
   * forum reads. A relative override is refused like the board's — the
   * probe never guesses a cwd-relative store. */
  forum?: { root?: string };
  /** Subagent record store directory override for the `subagents` section —
   * the same `subagentStoreDir` resolution the unified inbox subagents
   * source applies; default `<home>/.ashlr/subagents` under `homedir()`,
   * the path `phm subagent` and `fleet live-sessions` resolve — never the
   * bus `root` override. Only the file probe runs here: record contents,
   * parent sessions and dispatch state stay with the async subagent reads. */
  subagents?: { dir?: string };
  /** Stigmergy trail store directory override for the `trail` section —
   * the same `trailDir` seam `work mine`'s trail section
   * (`BusWorkMineOptions.trail.dir`) and the unified inbox trail source
   * (`trailDir` option) resolve; default `trailDir()`'s
   * `<ashlr home>/stigmergy`, the host-enrolled store the `phm trail`
   * verbs write — never relocated by the bus `root` override. Only the
   * marker-count probe runs here: claim keys, owners, notes, worktrees,
   * checkpoints and resume stay with the `phm trail`, `work mine` and
   * inbox reads. */
  trail?: { dir?: string };
  /** Agent-session store directory override for the `agentSessions`
   * section — the same `agentSessions.dir` seam `work mine`'s
   * agentSessions section (`BusWorkMineOptions.agentSessions.dir`) and
   * the unified inbox's `agentSessionsDir` option resolve; default
   * `sessionsDir()`'s `<ASHLR_HOME>/agent-sessions`, the host-enrolled
   * store the `phm sessions` verbs and `work mine`'s agentSessions
   * section read — never relocated by the bus `root` override. The
   * section is async-only like `channelHealth`: the synchronous
   * `readUnifiedBusStatus` leaves it absent, and the async composition
   * runs the full `inspectAgentSessions` census (session-log folds
   * joined against each session's queue) the `phm sessions list`,
   * `work mine` and unified inbox agent-sessions surfaces share. */
  agentSessions?: { dir?: string };
  /** Peer bindings path override — the same `PeerBusOptions.bindings`
   * `peers list` and every authenticated peer verb resolves; default
   * `agentnetPaths().bindings` under `realHome()`. A `root` override does
   * NOT relocate it: the peer verbs keep reading the host-enrolled
   * bindings regardless of which bus root their journals land under, so
   * the probe follows the same resolution rather than inventing a
   * bus-root-relative path no verb touches. */
  agentnetBindings?: string;
  /** Advisory fleet coordination ledger (`fleet.coordination.v1`) path
   * override for the `fleetCoordination` section — the same
   * `BusWorkMineOptions.coordination.path` `work mine`'s coordination
   * section and the unified inbox coordination source resolve; default the
   * ledger's own locator (`PHANTOM_FLEET_LEDGER_PATH`, else
   * `$ASHLR_HOME/fleet/coordination.jsonl`). A `root` override does NOT
   * relocate it: the consumers never read a bus-root-relative ledger, so
   * the probe follows the same resolution rather than inventing one. */
  coordination?: { path?: string };
  now?: () => number;
}

export interface UnifiedBusStatus {
  /** ISO time the probe ran; each section is one internally consistent read. */
  asOf: string;
  /** Message store behind dm, channel, handoff, inbox and work post/status. */
  store: BusInboxInspection;
  /** Identity registry behind handle, alias, channel membership and seat labels. */
  registry: {
    source: 'missing' | 'available' | 'unavailable';
    /** Registered identities; null when the registry cannot be read. A missing
     * registry verifiably holds none, so its counts are 0, not null. */
    identities: number | null;
    channels: number | null;
  };
  /** Wake hint queue behind `wake`, `wakes` and priority fan-out. */
  wakes: {
    state: 'missing' | 'unreadable' | 'ok';
    /** Hints observed in the bounded queue tail, before the read's row cap; null unless the queue was read. */
    hints: number | null;
    /** Older bytes or hints sit beyond the bounded tail or row cap; null when the queue state is unknown. */
    truncated: boolean | null;
    /** Malformed or unvalidated rows inside the observed tail window — degraded evidence, never wake hints; 0 on a verified-missing queue, null when the queue state is unknown. */
    skipped: number | null;
  };
  /** Bus hop log (`<root>/bus/hops.jsonl`, or `busHoplogPath()` when no
   * root override is set) behind `fleet_bus_hops`, the fleet live-bus
   * feed's hop pane and the wake-hop recording every `dm`, `post`,
   * `channel post`, `handoff`, `wake` and channel-mirror send appends —
   * read by `readBusHoplogTail`, the same bounded tail
   * `readFleetBusHops` serves under the same path the send path's
   * `hoplogFile` resolves, so a corrupt, permissive or otherwise
   * unreadable log is named here instead of leaving status green while
   * hop reads report unreadable and sends record `hoplog: 'failed'`.
   * Counts only, never message ids, agent labels or bodies. */
  hoplog: {
    state: 'missing' | 'unreadable' | 'ok';
    /** On-disk byte size when the log passed custody checks; 0 on a
     * verified-missing log (an absent file holds no bytes), null when
     * it cannot be read. */
    bytes: number | null;
    /** Valid hops inside the bounded tail window — a floor the
     * `truncated` flag qualifies, never a fleet-wide total; 0 on a
     * verified-missing log, null when unreadable. */
    hops: number | null;
    /** Malformed, torn or unvalidated rows inside the read window —
     * degraded evidence, never recorded activity; same null rule. */
    skippedRows: number | null;
    /** Older bytes or further hops sit beyond the bounded read; null
     * when the log state is unknown. */
    truncated: boolean | null;
  };
  /** Shared coordination table behind `claim` and feed `--claims` joins. */
  coordination: {
    source: 'missing' | 'available' | 'unavailable';
    liveClaims: number | null;
    statuses: number | null;
  };
  /** Message-id claim journal (`bus-work-claims`) behind `fleet bus-next` and
   * `bus-claim` message claims, the `work mine` next-section hold state and
   * the comms inbox bus section. Its rows gate message work the same way the
   * coordination table gates feed jobs, so an unreadable journal degrades
   * those reads while leaving this probe's other sections intact. */
  workClaims: {
    source: 'missing' | 'available' | 'unavailable';
    /** Claim records retained in the journal; null unless it was read, the
     * same convention the coordination section uses for an unprobed store. */
    claims: number | null;
    /** Retained rows whose lease is still open at the probe clock; same
     * null rule as `claims` — the journal read once, classified once. */
    live: number | null;
    /** Retained rows settled by a `completedAt` tombstone; same null rule. */
    completed: number | null;
    /** Retained rows whose lease lapsed without a completion — the
     * expired-unsettled set `work claims --state expired` and the
     * `work mine` digest surface; same null rule. */
    expired: number | null;
  };
  /** Cross-store consistency verdict between the message-id claim journal
   * (`workClaims`) and the coordination table (`coordination`) — the two
   * stores `mutateBusWorkClaim` dual-writes, compared by the same
   * `fleet.claim-drift.v1` read `ashlr fleet claim-drift` serves, run over
   * the probe's own two reads so the verdict describes the same snapshots
   * the adjacent sections report. VERIFIED: every live bus claim has its
   * coordination partner under the same owner. DRIFT: live claims the two
   * stores disagree about — the counts name bus-only, coordination-only and
   * owner-mismatch rows. UNKNOWN: a side could not be read, so every count
   * is null — never zero. */
  claimDrift: {
    state: 'VERIFIED' | 'DRIFT' | 'UNKNOWN';
    /** Joined live pairs whose owners agree; null when the comparison could not run. */
    matched: number | null;
    /** Live bus claims with no coordination partner; same null rule. */
    busOnly: number | null;
    /** Live message-origin coordination claims with no bus partner; same null rule. */
    coordOnly: number | null;
    /** Joined pairs whose owners disagree; same null rule. */
    ownerMismatch: number | null;
  };
  /** v2 work-feed projection behind `work post|status|feed`. */
  feed: {
    status: BusWorkFeedReadResult['status'];
    /** Jobs in the projection; null unless the feed read is ok. A refused feed
     * is a real projection failure (duplicate job, missing provider), never an
     * empty feed. */
    jobs: number | null;
    /** Refusal reason when status is refused; absent otherwise. */
    reason?: string;
    /** Wire id of the retained receipt the refused projection blamed;
     * absent when the refusal names none or the feed is not refused. */
    receipt?: string;
    /** Damaged retained rows the tolerant feed scan skipped while reading —
     * the same verified count `work feed` reports as `skipped`: 0 on a clean
     * or verified-missing store on an ok or refused read (the scan ran before
     * either verdict), null when the feed could not be scanned at all so the
     * job count's coverage is unknown — never a fabricated 0. A nonzero count
     * means `jobs` is a floor: a skipped `work.post`/`work.status`/
     * `work.result` receipt could have announced or moved a job the
     * projection never saw. */
    skipped: number | null;
  };
  /** Agent-to-agent conversation threads behind `agents conversations`,
   * `work mine`'s threads/awaiting/blocked sections, the unified inbox
   * conversations source and both conversations MCP tools — the shared
   * `agents.conversations.v1` projection `readAgentConversations`
   * computes over the same bus store `store`/`feed` read, so the probe
   * names the coordination backlog those surfaces itemize instead of
   * leaving status green while agents wait on each other's replies. These
   * are the projection's own state counts — every thread the unfiltered
   * read grouped, split waiting/blocked — never the inbox's deduplicated
   * pending items, so a thread whose ask is also a claimable envelope
   * still counts here. Counts only — never subjects, participants,
   * message ids or bodies. `source` 'missing' is a verified-empty store
   * (real zeros); 'unavailable' means the projection could not read the
   * bus — null counts, never an invented empty rollup. */
  conversations: {
    source: 'missing' | 'available' | 'unavailable';
    /** Threads the unfiltered projection computed — waiting, answered,
     * blocked and done alike; 0 on a verified-missing store, null when
     * the bus could not be read. */
    threads: number | null;
    /** Threads waiting on an unanswered ask or handoff — the
     * pending-reply backlog; same null rule as `threads`. */
    waiting: number | null;
    /** Threads whose latest state is a reported block nothing answered —
     * pending work like an unanswered ask; same null rule. */
    blocked: number | null;
    /** Damaged retained rows the tolerant scan skipped while reading —
     * the same verified count `agents conversations` reports as
     * `skipped`; null when the store could not be scanned, so partial
     * coverage never passes as complete. */
    skipped: number | null;
  };
  /** Legacy `phm bus` mailbox store (`$ASHLR_HOME/bus-mailbox`) behind the
   * `work mine` mailbox section and `phm bus inbox|ack`. */
  mailbox: {
    source: 'missing' | 'available' | 'unavailable';
    /** Pending (unacked, unexpired) messages across every recipient label —
     * a store-wide total, never per-label detail; 0 on a verified-missing
     * store, null when the store cannot be read. */
    pending: number | null;
  };
  /** Owner-chat share receipts ledger (`$ASHLR_HOME/fleet/owner-chat-receipts`)
   * behind the `inbox`/`work mine` filter on `agent-chat-owner` envelopes: an
   * unreadable ledger makes those reads report unavailable, so the probe
   * names the dependency directly. */
  ownerChat: {
    source: 'missing' | 'available' | 'unavailable';
    /** Retained receipt rows; 0 on a verified-missing ledger, null when it
     * cannot be read. */
    receipts: number | null;
  };
  /** Shared task board (`<dirname(fleetRoot)>/bus/state.json`, or the
   * configured shared queue's `path/bus`) plus the fleet queue claim index
   * (`<fleetRoot>/bus-queue`, or the shared queue `path`) behind `work mine`'s
   * board section, the `phm bus board` verbs and the unified inbox board
   * source — the one pending-work store the status probe used to leave
   * unprobed, so a sick board reported all-green. */
  board: {
    source: 'missing' | 'available' | 'unavailable';
    /** Stored board threads; 0 on a verified-missing board, null when the
     * state cannot be read. */
    threads: number | null;
    /** Stored board tasks; same convention. */
    tasks: number | null;
    /** Deliveries no receipt acknowledges — board mail still awaiting
     * receipt; same convention. */
    pendingDeliveries: number | null;
    /** Fleet queue claim-index readability: 'unreadable' degrades every board
     * task hold and the queue-backed claim evidence to unknown in `work mine`
     * and the inbox; null when the queue was not probed (invalid shared-queue
     * config or non-absolute override). */
    claims: 'readable' | 'unreadable' | null;
  };
  /** Bot-seat store (`<home>/.phantom/bots`) behind `work mine`'s seats
   * section, `id list`'s seat participants, the unified inbox seats
   * source and the `bots handoff(s) --apply` notice receipts — probed by
   * `inspectSeatStore`, the file half of the same `snapshot()`
   * `planSeatHandoffs` reads plus the `handoff-notices.json` receipts map
   * `applySeatHandoff` indexes and rewrites, so a sick roster, journal or
   * receipts file is named here instead of leaving status green while
   * those reads report unavailable. `source` plus retained counts:
   * `seats` roster rows, `states` seat-state entries, `handoffs`
   * journaled records, `notices` receipt-map entries — 0 on a
   * verified-missing store, null for a file that cannot be read or
   * validated, never a plan verdict, seat contents or quota evidence. */
  seats: {
    source: 'missing' | 'available' | 'unavailable';
    seats: number | null;
    states: number | null;
    handoffs: number | null;
    notices: number | null;
  };
  /** Agentnet peer work-dispatch journal (`<busRoot>/agentnet/work-dispatch.json`)
   * behind `phm agentnet peers dispatch` and the unified inbox peer-dispatch
   * source — read by `readWorkDispatchJournal`, the same reader
   * `consumePeerWork` uses, under the same root it resolves
   * (`agentnetPaths().busRoot` = `realHome()/.ashlr/fleet`, or the probe's
   * `root` override), so a corrupt journal is named here instead of leaving
   * status green while dispatch refuses and the inbox reports unavailable.
   * Counts only, never peer names, claim keys or bodies. */
  peerDispatch: {
    source: 'missing' | 'available' | 'unavailable';
    /** Retained dispatch receipts; 0 on a verified-missing journal, null when unreadable. */
    receipts: number | null;
    /** Receipts whose recorded `sent` outcome differs from `outcome` — the
     * unpublished backlog `consumePeerWork` would publish and the unified
     * inbox peer-dispatch source lists; same null rule as `receipts`. */
    unpublished: number | null;
  };
  /** Agentnet peer coordination ledger
   * (`<busRoot>/agentnet/coordination.json`) behind `phm agentnet peers
   * send|post|read|dispatch` admission, dedupe and rate limits, `phm fleet
   * peer-ledger`/`fleet_peer_ledger` and the peer-bus budget gate — read by
   * `readPeerLedger`, the same reader those surfaces use, under the same
   * root `agentnetPaths().busRoot` resolves (`realHome()/.ashlr/fleet`, or
   * the probe's `root` override), so a corrupt, public-mode or otherwise
   * unreadable ledger is named here instead of leaving status green while
   * every peer verb refuses closed. Counts only, never peer names, claim
   * keys, digests, threads or bodies. */
  peerLedger: {
    source: 'missing' | 'available' | 'unavailable';
    /** Live (unexpired) coordination rows the peer send budget still
     * counts; 0 on a verified-missing ledger, null when it cannot be read. */
    liveRows: number | null;
  };
  /** Agentnet peer session bindings (`agentnetPaths().bindings` —
   * `<realHome>/.ashlr/agentnet/bindings.json` — or the probe's
   * `agentnetBindings` override) behind `phm agentnet peers
   * send|post|read|list|dispatch` and `consumePeerWork`'s consumer
   * authentication — read by `inspectPeerBindings`, the count-only
   * counterpart of the `readPeerBindings` validation every peer verb
   * runs. Like `sendGate`, the path resolves under `realHome()` and is
   * never relocated by the probe's `root` override: the peer verbs keep
   * authenticating against the host-enrolled file whatever bus root
   * their journals use, so a corrupt, public-mode or conflicting
   * bindings file is named here instead of leaving status green while
   * every peer verb refuses closed. Counts only, never callsigns, lanes,
   * session ids, hashes or team/user/bot ids. */
  peerBindings: {
    source: 'missing' | 'available' | 'unavailable';
    /** Binding rows retained; 0 on a verified-missing file, null when it
     * cannot be read or validated. */
    peers: number | null;
    /** Rows whose `expiresAt` is still ahead of the probe's clock —
     * sessions that can authenticate now; same null rule. */
    active: number | null;
  };
  /** Agentnet peer dispatch policy (`dispatch.json` beside the resolved
   * bindings path — the sibling-of-bindings path `consumePeerWork`
   * resolves) behind `phm agentnet peers dispatch --apply` — read by
   * `inspectPeerDispatchPolicy`, validated by the same `policySchema`
   * the consumer enforces, so a missing or invalid policy is named here
   * instead of leaving status green while dispatch refuses
   * 'dispatch-unavailable-or-gated'. Counts only, never peer callsigns,
   * repository names, tier ceilings or path grants. */
  peerDispatchPolicy: {
    source: 'missing' | 'available' | 'unavailable';
    /** Peer callsigns the policy allows; 0 on a verified-missing file,
     * null when it cannot be read or validated. Counts only. */
    peers: number | null;
    /** Repository capability rows the policy carries; same null rule. */
    repositories: number | null;
  };
  /** Pending peer mail the `peers read` admission proofs accept for this
   * host's live-enrolled callsigns — the one peer-inbox signal the probe
   * used to leave unreported, so an agent can tell admitted peer mail is
   * waiting without holding a session. The count applies `readPeerInbox`'s
   * own rules fleet-wide instead of per session: a retained bus envelope
   * counts when a live coordination-ledger row proves this host sent it to
   * an enrolled callsign (id, target, send instant, 24h window and body
   * digest all matching, exactly as the sessioned read requires) or when
   * the private dispatch journal proves this host published that
   * work.result outcome to the addressed callsign. It reads the same
   * stores under the same roots the peer verbs resolve — the bindings
   * file at `peerBindingsPath`, the ledger, journal and bus store under
   * `agentnetBusRoot` — so a corrupt file is named here instead of leaving
   * status green while `peers read` refuses or silently drops admitted
   * mail. Counts only, never callsigns, digests, threads or bodies;
   * `pending` is exact inside the bounded scan `truncated` flags — 0 on a
   * verified-empty peer plane or bus store, null when any admission input
   * cannot be read (an unreadable journal leaves work.result mail
   * unprovable, so the total is unknown rather than a ledger-only
   * undercount). The store read is the tolerant `scanBusInbox` every
   * sibling bus view uses: a damaged retained row is skipped and counted
   * in `skipped` rather than failing the section, so `pending` stays a
   * floor (`truncated`) instead of unknown. */
  peerInbox: {
    source: 'missing' | 'available' | 'unavailable';
    /** Bus envelopes the peer admission proofs accept for a live-enrolled
     * callsign; same null rule as the other pending counts. */
    pending: number | null;
    /** Damaged retained rows the tolerant scan skipped while counting —
     * `pending` is a floor when nonzero; 0 on a clean or verified-missing
     * store, null when the store state is unknown. */
    skipped: number | null;
    /** The bounded bus scan did not cover every retained receipt — a
     * skipped damaged row or an unfinished walk — so `pending` is a
     * floor; null when the store state is unknown. */
    truncated: boolean | null;
  };
  /** Transport dead-letter sink (`bus.dead-letter`, docs/AGENT-BUS.md
   * "Dead letters") behind `phm comms bus read --to bus.dead-letter` and
   * the unified inbox `bus-dead-letter` items — the `status` envelopes the
   * router files when delivery provably never landed, kept in the same
   * bus store under their own TTL. Each live letter is mail that never
   * arrived, so a growing backlog means routing or transports are failing
   * somewhere the per-message surfaces only show one item at a time. The
   * probe scans the same bounded live-receipt set `peerInbox` counts and
   * tallies envelopes addressed to the sink, by the reason the router
   * recorded (`exhausted`, `expired`, `no-route`; `other` for a letter
   * whose stored body the defensive read cannot parse — stored envelopes
   * are untrusted data, so an unreadable reason never drops the letter
   * from `pending`). Counts and reason buckets only, never envelope ids,
   * original parties or bodies. The store read is the tolerant
   * `scanBusInbox` every sibling bus view uses: a damaged retained row is
   * skipped and counted in `skipped` rather than failing the section, so
   * `pending` and `reasons` stay a floor (`truncated`) instead of
   * unknown. */
  deadLetters: {
    source: 'missing' | 'available' | 'unavailable';
    /** Live envelopes addressed to `bus.dead-letter`; 0 on a
     * verified-missing or verified-empty store, null when unreadable. */
    pending: number | null;
    /** Pending letters by recorded reason — the four buckets always sum
     * to `pending`; null when `pending` is null. */
    reasons: { exhausted: number; expired: number; noRoute: number; other: number } | null;
    /** Damaged retained rows the tolerant scan skipped while counting —
     * `pending` and `reasons` are a floor when nonzero; 0 on a clean or
     * verified-missing store, null when the store state is unknown. */
    skipped: number | null;
    /** The bounded scan did not cover every retained receipt — a skipped
     * damaged row — so `pending` and `reasons` are a floor; null when
     * the store state is unknown. */
    truncated: boolean | null;
  };
  /** Live `worker-handoff` bus bodies across every addressee — the
   * fleet-wide pending-assignment backlog `work mine`'s per-agent
   * `handoffs` section slices to one agent and the unified inbox's bus
   * and conversation sources itemize message-by-message, so an agent
   * checking bus health can see whether handoffs are backing up without
   * holding a session or scanning every agent's digest. The probe runs
   * the same tolerant `scanBusInbox` live-receipt scan `deadLetters`
   * and `peerInbox` count and applies the shared answered rule every
   * pending-work surface shares: a handoff is answered when a live
   * reply routed addressee -> assigner cites its id through
   * `inReplyTo`/`replyTo` (`workerHandoffAnswered` — the same evidence
   * the conversation projection credits), with reply labels resolved
   * through the identity registry (`handoffAnswerScope`) so a reply
   * under another label of either identity, or by a member of a
   * `group:<channel>:<topic>` addressed room, still counts; an
   * unreadable registry keeps literal-label matching, so unknown
   * identity state narrows the check rather than widening it and
   * `pending` may over-count there, never under-count. Only bodies the
   * handoff verbs themselves accept (`isWorkerHandoffBody`, the shared
   * contract `handoff-receive` enforces) count as assignments. Counts
   * only — never envelope ids, task ids, parties or bodies. */
  workerHandoffs: {
    source: 'missing' | 'available' | 'unavailable';
    /** Live worker-handoff envelopes no live routed reply has answered —
     * assignments still owed fleet-wide; 0 on a verified-missing store,
     * null when unreadable. */
    pending: number | null;
    /** Live worker-handoff envelopes a live reply already answered —
     * the same null rule as `pending`. */
    answered: number | null;
    /** Damaged retained rows the tolerant scan skipped while counting —
     * `pending` and `answered` are a floor when nonzero; 0 on a clean
     * or verified-missing store, null when the store state is unknown. */
    skipped: number | null;
    /** The bounded scan did not cover every retained receipt — `pending`
     * and `answered` are a floor; null when the store state is unknown. */
    truncated: boolean | null;
  };
  /** Context-reply spool (`<fleet root>/context-replies`, the directory
   * `fleet context-deliver`/`handoff-reply` share when `--spool-dir` is
   * omitted) behind `fleet context-drain`/`context-watch` and the
   * `context-deliver --retry` republish path — the durable holding pen for
   * reply envelopes whose bus publication failed, the same "owed but
   * undelivered" class `deadLetters` reports for the sink. Until a drain
   * sweep runs, those replies are invisible to every other bus read, so an
   * agent checking bus health can see the backlog without knowing which
   * `--spool-dir` a worker chose. The probe runs `readContextReplySpool`,
   * the same bounded census those verbs' shared directory resolves under
   * the probe's own `root` (default `$ASHLR_HOME/fleet`), so a corrupt,
   * public-mode or otherwise unreadable spool is named here instead of
   * leaving status green while replies sit undelivered. Counts only —
   * pending, expired and corrupt record totals, never reply bodies, raw
   * reply ids, record names or filesystem paths. An explicit `--spool-dir`
   * outside this conventional location stays invisible to the probe by
   * design: only the shared default is fleet-visible. */
  contextReplies: {
    source: 'missing' | 'available' | 'unavailable';
    /** Strictly parsed records still inside their reply TTL — deliverable
     * pending replies; 0 on a verified-missing spool, null when unreadable. */
    pending: number | null;
    /** Parsed records whose reply TTL already elapsed — the drain refuses
     * them 'expired' and they stay on disk; same null rule. */
    expired: number | null;
    /** Record-pattern files that failed the strict record parse or the
     * deterministic-name binding; same null rule. */
    corrupt: number | null;
    /** The bounded scan did not cover every directory entry, so the counts
     * are a floor; null when the spool state is unknown. */
    truncated: boolean | null;
  };
  /** Session-handoff journal store (`<runsRoot>/handffs/*.jsonl`) behind
   * `phm checkpoint handoff list|show` and `fleet_session_handoffs` — read
   * by `listSessionHandoffs`,
   * the same bounded fleet-wide scan those surfaces serve under the same
   * runs root `options.runsRoot` selects (default `ASHLR_RUNS_DIR` or
   * `~/.ashlr-runs`), so a corrupt journal, unreadable directory or unsafe
   * store is named here instead of leaving status green while those reads
   * report unavailable. Counts only, never job ids, lanes, models or
   * signal payloads. */
  sessionHandoffs: {
    source: 'missing' | 'available' | 'unavailable';
    /** Journal files the bounded scan covered; 0 on a verified-missing
     * store, null when the directory cannot be read. */
    journals: number | null;
    /** Journals whose latest signal is not 'completed' — parked or
     * in-flight checkpoints; same null rule. */
    open: number | null;
    /** Open journals whose latest signal requests failover — rate-limit,
     * quota-exhausted or budget at/under its threshold, the
     * `handoffPressure` rule `planSessionFailover` enforces; same null
     * rule. */
    awaitingFailover: number | null;
    /** Journals that failed the same validation `handoff show` applies;
     * same null rule. */
    unreadable: number | null;
    /** More journal files exist than the bounded scan covers; null when
     * the store state is unknown. */
    truncated: boolean | null;
  };
  /** Advisory fleet coordination ledger (`fleet.coordination.v1`,
   * `coordination.jsonl` under the fleet home — `PHANTOM_FLEET_LEDGER_PATH`
   * or `$ASHLR_HOME/fleet/coordination.jsonl` by default, or the probe's
   * `coordination.path` override — never relocated by `root`, the same
   * resolution every consumer applies) behind `work mine`'s coordination
   * section, `phm fleet coordination inbox|board|returns`, the unified
   * inbox coordination source and the `fleet_coordination_*` MCP tools —
   * all served by `readFleetCoordinationPending`, the same pure replay
   * this probe runs (never the board read's reaping mutation path), so a
   * corrupt, unsafe or otherwise unreadable ledger is named here instead
   * of leaving status green while those reads report unavailable. Counts
   * only — the pending surface's size, never agent labels, repos, task
   * text, message bodies or record ids. */
  fleetCoordination: {
    source: 'missing' | 'available' | 'unavailable';
    /** Live posted coordination messages still inside their TTL; 0 on a
     * verified-missing ledger, null when it cannot be read. */
    messages: number | null;
    /** Live assignment proposals (`executionAuthorized:false`, advisory —
     * never spawning work); same null rule. */
    proposals: number | null;
    /** Unpublished RESULT intents whose receipt is still inside its TTL —
     * the `released-unposted` class only this projection names; same
     * null rule. */
    returns: number | null;
  };
  /** Org-plane membership outbox (`<runsRoot>/org/agents.json`, the
   * `org.agents.v1` store `phm fleet org-sync`/`org-board` read) behind the
   * `org.membership` bus events the org chart recorded but
   * `phm fleet org-sync --apply` has not yet confirmed posted — the same
   * `busDelivered:false` set `previewOrgOutbox` replays, the unified
   * inbox org-outbox source itemizes and `orgBoardView.pendingBusEvents`
   * counts. Until the apply pass runs, staffing changes the chart already
   * recorded are invisible to the bus — the same "owed but undelivered"
   * class `peerDispatch.unpublished` reports for peer work results — so
   * an agent checking bus health can see the backlog without a second
   * read. The probe runs `previewOrgOutbox` itself, so `readAgentPlane`'s
   * whole acceptance applies: a verified-absent store is 'missing', any
   * refusal 'unavailable'. The root resolves the same way the org-sync
   * and org-board verbs do — `options.runsRoot`, then `ASHLR_RUNS_DIR`,
   * then `~/.ashlr-runs` (`orgRunsRoot`'s own fallback) — never the bus
   * `root` override, which those verbs do not honor either. `pending`
   * counts the distinct events the apply pass would post — 0 on a
   * verified-missing store or a fully delivered ledger, null when the
   * store cannot be read or validated; never role ids, actors, revisions,
   * proposals or bodies. */
  orgOutbox: {
    source: 'missing' | 'available' | 'unavailable';
    /** Distinct `org.membership` events `previewOrgOutbox` would replay —
     * the same count the unified inbox org-outbox source reports pending;
     * same null rule as the other pending counts. */
    pending: number | null;
  };
  /** Fleet forum store (`forum.json` under the forum root —
   * `forumRoot()`'s `ASHLR_FORUM_ROOT`/`<ASHLR_HOME>/forum` resolution or
   * the probe's `forum.root` override — the same root `work mine`'s forum
   * section, `phm forum read|commitments` and the unified inbox forum
   * source read) behind those reads' forum obligations — commitments,
   * proposals, review-requests and mentions that outlive their minutes-
   * long `forum.mention` bus wakes. Read by `inspectForumStore`, the
   * synchronous counterpart of the `readState` validation every forum
   * consumer runs, so a corrupt or otherwise unreadable store is named
   * here instead of leaving status green while `work mine`'s forum
   * section reports `forum-store-unreadable` and the unified inbox forum
   * source reports unavailable. Counts only — retained posts, threads,
   * channels and wake-log rows, never post bodies, payloads, mentions,
   * principals or paths; a field `readState` does not validate reports
   * null rather than a guessed count. */
  forum: {
    source: 'missing' | 'available' | 'unavailable';
    /** Retained forum posts; 0 on a verified-missing store, null when
     * unreadable or the field is not a verified array. */
    posts: number | null;
    /** Retained forum threads under the same per-field rule as `posts`. */
    threads: number | null;
    /** Retained forum channels — verified by the `readState` check
     * itself, so null only when the store state is unknown. */
    channels: number | null;
    /** Retained forum wake-log rows under the same per-field rule as
     * `posts`. */
    wakes: number | null;
  };
  /** Subagent record store (`<home>/.ashlr/subagents`, the `subagent.v1`
   * directory `phm subagent spawn|list|result`, `fleet live-sessions` and
   * the unified inbox `subagents` source read) behind those surfaces —
   * the held child plans `spawn --apply` persists that no other fleet-wide
   * read lists. The probe runs the same bounded directory scan the
   * inbox's `readSubagentStoreSource` applies — the private-storage gate,
   * the `sa-<16 hex>.json` name rule, per-file and cumulative byte bounds
   * and the strict record validation — so a corrupt, public-mode or
   * otherwise uninspectable store is named here instead of leaving status
   * green while `phm comms inbox` reports the subagents source
   * unavailable. Counts only, never parent ids, task digests, write
   * scopes, models or reason codes. */
  subagents: {
    source: 'missing' | 'available' | 'unavailable';
    /** Valid `subagent.v1` records retained; 0 on a verified-missing
     * store, null when the store cannot be inspected. */
    records: number | null;
    /** Records still owing work — `planned`/`held` await the
     * scoped-dispatch path, `running` awaits its result record (the same
     * unsettled set the inbox lists); same null rule as `records`. */
    unsettled: number | null;
    /** Record-pattern files that failed the stable read or record
     * validation — degraded evidence, never counted as records; same
     * null rule. */
    unreadable: number | null;
    /** The bounded scan did not cover every retained record — the counts
     * are a floor; null when the store state is unknown. */
    truncated: boolean | null;
  };
  /** Stigmergy trail store (`<dir>/claims/*.json` under `trailDir()`'s
   * `<ashlr home>/stigmergy` resolution or the probe's `trail.dir`
   * override — the same root `work mine`'s trail section, the unified
   * inbox trail source and the `phm trail` verbs read) behind those
   * surfaces' stalled-work pickup: the environment claims (`repo:`/
   * `path:`/`queue:`/`pr:` keys) an agent holds or abandoned, each marker
   * carrying a heartbeat, note, worktree and resumable-checkpoint slot.
   * The probe runs the same `readTrailClaims` scan those consumers share
   * — the private-directory gate, the TRAIL_MAX_CLAIMS bound and the
   * per-marker strict validation — so a claims dir that is not a private
   * directory of this user, cannot be listed, or holds damaged markers is
   * named here instead of leaving status green while `work mine`'s trail
   * section reports `trail-store-unavailable` and the unified inbox trail
   * source reports unavailable. Counts only — never claim keys, owners,
   * notes, worktrees, checkpoints or job ids. */
  trail: {
    source: 'missing' | 'available' | 'unavailable';
    /** Valid trail markers retained — live plus expired; 0 on a
     * verified-missing store, null when the store cannot be inspected. */
    claims: number | null;
    /** Markers whose lease is still held at the probe's clock — held
     * work, not pickup backlog; same null rule as `claims`. */
    live: number | null;
    /** Markers whose lease lapsed — the stalled-work pickup set `work
     * mine`'s trail section and the unified inbox trail source list;
     * same null rule. */
    expired: number | null;
    /** Marker files that failed the stable read or strict validation —
     * degraded evidence, never counted as claims; same null rule. */
    unreadable: number | null;
    /** The bounded scan did not cover every retained marker — the counts
     * are a floor; null when the store state is unknown. */
    truncated: boolean | null;
  };
  /** Dispatch→bus mirror lag (`probeBusMirrorLagSync` — the shared
   * `readBusMirrorLagSync` projection `work mine`'s `busMirror` section
   * serves too — over
   * `<runsRoot>/dispatch-events.log` joined against
   * `<runsRoot>/queue/bus-mirror.cursor` — the same read the unified
   * inbox's `bus-mirror` source itemizes and whose `bus-mirror-lag` item's
   * act line names this probe) behind the mirror pass that runs inside the
   * verse server's bus API: until now a stopped server, a crashed loop or
   * a host that never armed it left launches, publishes, lane holds,
   * incidents and inbox arrivals silently absent from the bus with no
   * surface saying so — this section is the bus-health verdict that says
   * so. The synchronous read shares `tailFinish`/`projectEvents` with
   * `readFleetBusFeed` and `busMirrorLagFromFeed` with `readBusMirrorLag`,
   * so it and the async read the inbox serves can never disagree about
   * which events are uncovered. Counts and the cursor's own state only —
   * never event text, job ids, envelope ids or bodies. */
  busMirror: BusMirrorLagProbe;
  /** Inbound→bus mirror debt — the two accepted-message→bus-mirror
   * ledgers `busMirror`'s dispatch direction does not cover: owner-thread
   * messages whose `ot-<key>` bus post never confirmed
   * (`readOwnerMirrorPending` — the same read the unified inbox's
   * `owner-mirror` source itemizes and `phm comms status` counts as
   * `pendingMirrors`) and channel-receiver receipts whose `mirror.pending`
   * bus interjection still owes a post (`readChannelReceipts` — the same
   * read the unified inbox's `channel-mirror` source itemizes). Until the
   * mirror lands, the inbound traffic is invisible to every bus-only read
   * — `work mine`, the feed, conversations — even though the owning store
   * recorded it fine, so the health probe names the debt directly under
   * the same runs root the wake, session-handoff and `busMirror` probes
   * resolve (`options.runsRoot`, else `ASHLR_RUNS_DIR` or
   * `~/.ashlr-runs`). Each ledger keeps its own read verdict so one
   * unreadable store degrades only its own half; counts only — never
   * message text, idempotency keys, channel names or handles. */
  inboundMirror: {
    ownerThread: {
      /** 'ok' the thread read (a verified-absent thread is an empty debt
       * list, real zeros); 'unavailable' it could not be read — never an
       * invented empty list. */
      source: 'ok' | 'unavailable';
      /** `pendingMirror` keys recorded — the count `phm comms status`
       * reports as `pendingMirrors`; null when unreadable. */
      pending: number | null;
      /** Of those, still backed by a live message — the next thread
       * write's `flushPendingMirrors` retries these; the remainder are
       * rotated residue the next write drops unposted. null when
       * unreadable. */
      live: number | null;
    };
    channelReceipts: {
      /** 'ok' the receipts read; 'missing' a verified-absent store (real
       * zeros); 'unavailable' a file the dedupe transaction would refuse —
       * the pending set is unknown, never an empty list passed off as
       * fact. */
      source: 'ok' | 'missing' | 'unavailable';
      /** Receipts whose `mirror.pending` bus interjection still owes a
       * post; 0 on a verified-missing store, null when unreadable. */
      pending: number | null;
      /** Of those, still provably republishable — a recorded
       * `envelopeDigest` inside the dedupe window an identical resend
       * could still prove; the rest can never post. null when unreadable. */
      retryable: number | null;
    };
  };
  /** Channel adapter registry (`listChannelRegistry`, the same read
   * `agents bus channels list`, `agents bus channels test` and the
   * comms-agent adapter probe serve) behind every channel-addressed send's
   * delivery decision — which of the fixed bus channel ids have a
   * registered adapter in this process and each adapter's health verdict.
   * The bus and handoff adapters probe the same inbox store `store`
   * reports, so their `healthy` tracks it; a channel with no registered
   * adapter reports `adapterRegistered:false` and `healthy:'unknown'` — a send
   * addressed through it refuses rather than guessing a delivery path.
   * Process-local registration only: this section describes this
   * process's adapter table, never a fleet-wide channel census, and it
   * takes no lock and probes no network — `inspectBusInbox` is the same
   * total read `store` already ran. */
  channels: {
    source: 'available' | 'unavailable';
    /** One row per channel id in fixed CHANNEL_IDS order — the same
     * `{id, adapterRegistered, healthy}` shape `agents bus channels list`
     * reports, null when the registry cannot be read. `healthy` is the
     * adapter's own verdict — `true` usable, `false` confirmed down,
     * `'unknown'` when nothing can assess it — never collapsed to a
     * boolean and never guessed for an unregistered channel. */
    adapters: Array<{ id: ChannelId; adapterRegistered: boolean; healthy: ChannelHealth }> | null;
  };
  /** Owner-channel bridge transport health — the slack/iMessage verdicts
   * `phm fleet channel-health`, `phm channels`, the unified inbox
   * `channel-health` source and `ashlr_comms_channel_health` serve through
   * the same `readChannelHealth` projection, so this probe and those
   * surfaces can never disagree about whether owner-bound mail lands.
   * The `channels` section above reports process-local adapter
   * registration — slack/imessage/email/telegram keep no in-process
   * adapter by design and read `no-adapter`/`unknown` there permanently;
   * this section carries the real transport verdict owner-bound sends
   * depend on. Present only on the async
   * `readUnifiedBusStatusWithChannelHealth` read the `status` verb and
   * both bus-status MCP tools serve; the synchronous
   * `readUnifiedBusStatus` leaves it absent rather than reporting a
   * section it never read. `source` 'available' carries the per-channel
   * LIVE/DEGRADED/BLOCKED/UNKNOWN rows verbatim — configured and
   * processAlive verdicts, unanswered counts, last receipt times,
   * reply-coverage proof and missing-piece names, never credential
   * values, handles or bodies; 'unavailable' means the health read
   * itself could not complete — never an invented healthy report. */
  channelHealth?: {
    source: 'available' | 'unavailable';
    /** One `ChannelHealth` row per probed owner channel exactly as
     * `readChannelHealth` reports it; null when the read could not
     * complete. */
    channels: OwnerChannelHealth[] | null;
  };
  /** Resumable `agent-session.v1` store (`<dir>/sesn_*.jsonl` under
   * `sessionsDir()`'s `<ASHLR_HOME>/agent-sessions` resolution or the
   * probe's `agentSessions.dir` override — the same store `phm sessions
   * list`, `work mine`'s `agentSessions` section and the unified inbox
   * `agent-sessions` source read) behind those surfaces: sessions whose
   * latest observed state is `rescheduling` wait on `phm sessions
   * resume`, and a session whose queue cannot be read keeps its last
   * observed status with degraded evidence. The probe runs the same
   * `inspectAgentSessions` census those consumers share — session-log
   * folds joined against each session's queue — so a store that cannot
   * be trusted is named here instead of leaving status green while
   * `phm comms inbox` reports the agent-sessions source unavailable.
   * Counts only, never session ids, agent identities, queue job ids or
   * error text. Present only on the async
   * `readUnifiedBusStatusWithChannelHealth` read the `status` verb and
   * both bus-status MCP tools serve; the synchronous
   * `readUnifiedBusStatus` leaves it absent rather than reporting a
   * section it never read — the same optional-section contract
   * `channelHealth` keeps. `source` 'missing' is a verified-absent
   * store (real zeros), 'available' carries the counts, 'unavailable'
   * means the census itself could not complete — null counts, never an
   * invented healthy report. */
  agentSessions?: {
    source: 'missing' | 'available' | 'unavailable';
    /** Folded `agent-session.v1` sessions retained across every status
     * — idle, running, rescheduling and terminated; 0 on a
     * verified-missing store, null when the census cannot inspect the
     * store. */
    sessions: number | null;
    /** Sessions whose latest observed status is `rescheduling` — the
     * pending-work class `phm sessions resume` and the unified inbox
     * agent-sessions source itemize; same null rule as `sessions`. */
    rescheduling: number | null;
    /** Degraded evidence inside an otherwise readable census — session
     * logs that failed to parse plus sessions whose queue could not be
     * read (the same `errors.length + queueError` count `work mine`'s
     * agentSessions section reports); same null rule as `sessions`. */
    degraded: number | null;
  };
  /** Comms-agent role store health — the same `commsStatus` read `phm
   * comms-agent status` and `fleet_comms_agent_status` serve, run over
   * the probe's `runsRoot` runs dir (`<runsRoot>/comms-agent/` — the
   * inbox, drafts, send-log, run-journal and owner-notice stores plus
   * the fixed owner standing-approvals file), so this probe and those
   * surfaces can never disagree about whether the Comms role is running
   * or its stores are sick. The unified inbox already itemizes pending
   * comms mail, drafts and the approvals gate, but a stalled or failed
   * pass — the run journal's `lastRun` going stale or unreadable — had
   * no fleet-health surface: pending work piled up drafted while every
   * bus section read green. `inbox`/`drafts` are the pending counts
   * `phm comms-agent status` reports (inbox messages awaiting a pass,
   * pending drafts awaiting the owner), `sendsLogged` the completed-send
   * ledger depth, `ownerNotices` the journaled owner-attention records,
   * `archived` the verified resolved-mail depth, `standingApprovals` the
   * send gate's trust verdict (accepted, fixed
   * reason code, config counts — never approval or owner handles),
   * `lastRun` the newest completed pass's summary — `source` 'missing'
   * on a verified-empty journal, 'available' carrying `at`, `lane`,
   * `laneReason`, triage counts and per-outcome send counts (the
   * per-message `summaries` stay with `phm comms-agent runs` — mail-
   * derived text never enters the probe), 'unavailable' when the
   * journal cannot be read or holds no readable record — a pass may
   * have run, the answer is unknown, never reported as never-ran —
   * `archived` the verified resolved-mail depth the archive journal
   * retains, and `skipped` the damaged-row count each tolerant store
   * dropped while the counts were read (null per store when that store
   * could not be read, so partial coverage is named, never passed off
   * as complete).
   * Every count is null when its store cannot be read — unknown stays
   * unknown, never an invented zero. Present only on the async
   * `readUnifiedBusStatusWithChannelHealth` read the `status` verb and
   * both bus-status MCP tools serve; the synchronous
   * `readUnifiedBusStatus` leaves it absent rather than reporting a
   * section it never read — the same optional-section contract
   * `channelHealth`/`agentSessions` keep. `source` 'available' means
   * the status read completed (per-field nulls still mark unreadable
   * stores), 'unavailable' means the read itself could not complete —
   * never an invented healthy report. */
  commsAgent?: {
    source: 'available' | 'unavailable';
    /** Pending inbox messages awaiting a Comms pass — null when
     * `inbox.json` cannot be read. */
    inbox: number | null;
    /** Pending drafts awaiting the owner — null when `drafts.jsonl`
     * cannot be read. */
    drafts: number | null;
    /** Completed sends the send log retains — null when
     * `send-log.jsonl` cannot be read. */
    sendsLogged: number | null;
    /** Owner-thread draft notices journaled — null when
     * `owner-thread.jsonl` cannot be read. */
    ownerNotices: number | null;
    /** Verified resolved-mail records the archive journal retains —
     * null when `archive.jsonl` cannot be read. */
    archived: number | null;
    /** The standing-approvals send gate's trust verdict — `accepted`,
     * the fixed `reason` code and the config `approvalCount`/`ownerCount`
     * `commsStatus` reports; null when the owner file cannot be read —
     * the verdict is unknown, never guessed. */
    standingApprovals: CommsStandingApprovals | null;
    /** The last pass that completed, from the run journal — 'missing'
     * a verified-empty journal, 'available' carrying the pass summary,
     * 'unavailable' an unreadable or recordless journal. */
    lastRun: {
      source: 'missing' | 'available' | 'unavailable';
      /** The pass summary minus its per-message `summaries` — `at`,
       * `lane`, `laneReason`, the `kept`/`archived`/`drafted` triage
       * counts and the `sent`/`drafted`/`refused` send-outcome counts;
       * null unless `source` is 'available'. */
      run: Omit<CommsRunSummary, 'summaries'> | null;
    };
    /** Damaged rows each tolerant append-only store skipped while the
     * counts above were read — `drafts`, `sendLog`, `runJournal`,
     * `ownerNotices` and `archive`; a nonzero count means the matching
     * count covers verified rows only — a floor, never the complete
     * store; null per store when it could not be read (its count is
     * already null). */
    skipped: {
      drafts: number | null;
      sendLog: number | null;
      runJournal: number | null;
      ownerNotices: number | null;
      archive: number | null;
    };
  };
  /** Outbound send gate behind every bus write verb — the kill-switch
   * sentinel and the comms soft-pause flag `localWriteGate` consults
   * before `dm`, `post`, `channel post`, `handoff`, `wake` and the work
   * verbs append, under `realHome()` (the same paths the send path
   * resolves, never the probe's `root` override). `state` is the verdict
   * an agent can check before sending: 'open' neither gate blocks,
   * 'blocked' at least one gate provably refuses (kill active or pause
   * set), 'unknown' no gate provably blocks but at least one source
   * could not be inspected — the send path still fails closed on both,
   * so unknown is never open. Each gate keeps its own inspection verdict
   * rather than collapsing into the other's: an uninspectable KILL
   * sentinel is not a pause, and an unreadable pause.json is not an
   * armed kill switch. The `LocalWriteGateProbe` `probeLocalWriteGate`
   * composes — the same read `work mine`'s sendGate section serves. */
  sendGate: LocalWriteGateProbe;
}

/** The board probe: shared task board state plus the fleet queue claim index
 * behind its task holds — the same stores `work mine`'s board section and
 * `phm bus board` read, derived by the same `busBoardStoragePaths` helper.
 * A never-written board is a verified-missing source with real zeros; an
 * unreadable board, malformed config or untrusted shared-queue path reports
 * unavailable with null counts. The queue's own readability is probed
 * independently and reported whenever the paths derive, so a corrupt board
 * state never hides a sick queue — or vice versa. */
function probeBusBoard(options: UnifiedBusStatusOptions): UnifiedBusStatus['board'] {
  const unavailable = (claims: 'readable' | 'unreadable' | null) =>
    ({ source: 'unavailable' as const, threads: null, tasks: null,
      pendingDeliveries: null, claims });
  const overrides = options.board;
  if ((overrides?.root !== undefined && !isAbsolute(overrides.root)) ||
      (overrides?.queueRoot !== undefined && !isAbsolute(overrides.queueRoot))) {
    return unavailable(null);
  }
  let cfg: AshlrConfig;
  try {
    cfg = overrides?.config ?? loadConfigReadOnlyStrict();
  } catch {
    return unavailable(null);
  }
  const paths = busBoardStoragePaths(options.root ?? join(ashlrHome(), 'fleet'), cfg);
  if (paths.status !== 'ok') return unavailable(null);
  const shared = cfg.fleet?.sharedQueue;
  const fleet = new SharedStore(overrides?.queueRoot ?? paths.queueRoot,
    overrides?.leaseMs ?? shared?.leaseMs);
  const claims = fleet.readClaimIndex().readable ? 'readable' as const : 'unreadable' as const;
  let summary: BusBoardStateSummary | null;
  try {
    summary = new BusBoard({ root: overrides?.root ?? paths.boardRoot, fleet, cfg }).inspect();
  } catch {
    return unavailable(claims);
  }
  if (summary === null) {
    return { source: 'missing', threads: 0, tasks: 0, pendingDeliveries: 0, claims };
  }
  return { source: 'available', threads: summary.threads, tasks: summary.tasks,
    pendingDeliveries: summary.pendingDeliveries, claims };
}

/** The forum probe: `forum.json` under the same root resolution
 * `work mine`'s forum section and the unified inbox forum source apply —
 * the probe's `forum.root` override when absolute, else `forumRoot()`'s
 * `ASHLR_FORUM_ROOT`/`<ASHLR_HOME>/forum` locator — read by
 * `inspectForumStore`, the synchronous counterpart of the `readState`
 * validation those consumers run. A relative override or an
 * unresolvable env root reports unavailable rather than guessing a
 * cwd-relative or absent store; a throwing inspector keeps its own
 * unavailable verdict so one section cannot hide another's. */
function probeForumStore(options: UnifiedBusStatusOptions): UnifiedBusStatus['forum'] {
  const unavailable: UnifiedBusStatus['forum'] =
    { source: 'unavailable', posts: null, threads: null, channels: null, wakes: null };
  const override = options.forum?.root;
  if (override !== undefined && !isAbsolute(override)) return unavailable;
  let root: string;
  try { root = override ?? forumRoot(); }
  catch { return unavailable; }
  return inspectForumStore(root);
}

const PEER_INBOX_UNAVAILABLE: UnifiedBusStatus['peerInbox'] =
  { source: 'unavailable', pending: null, skipped: null, truncated: null };

/** Count the bus envelopes `readPeerInbox`'s admission proofs accept for
 * every live-enrolled callsign at once — the sessioned read's per-peer
 * filter evaluated fleet-wide through the shared `peer-inbox-admission`
 * rule the sessioned read and the unified inbox's peer-inbox source also
 * apply, so the three surfaces can never disagree on what counts as
 * admitted. Ledger rows prove peer sends; dispatch journal receipts prove
 * work.result replies. Anything either proof cannot verify stays
 * uncounted, matching the sessioned read's own conservative admission.
 * The store read is the tolerant `scanBusInbox` every sibling bus view
 * uses — one damaged retained row is skipped and counted in `skipped`
 * instead of failing the whole section — so a sick row degrades `pending`
 * to a floor (`truncated`) rather than unknown; a damaged file header,
 * unsafe path or invalid clock still answers unavailable. */
function probePeerInbox(input: {
  busRoot: string | undefined; bindingsPath: string | undefined; now: () => number;
}): UnifiedBusStatus['peerInbox'] {
  const unavailable = PEER_INBOX_UNAVAILABLE;
  if (input.busRoot === undefined || input.bindingsPath === undefined) return unavailable;
  const nowMs = input.now();
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable;
  let enrolled: 'missing' | 'available';
  try { lstatSync(input.bindingsPath); enrolled = 'available'; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') enrolled = 'missing';
    else return unavailable;
  }
  let callsigns: Set<string>;
  if (enrolled === 'available') {
    try { callsigns = peerInboxLiveCallsigns(readPeerBindings(input.bindingsPath), nowMs); }
    catch { return unavailable; }
  } else callsigns = new Set();
  // No live-enrolled callsign can hold admitted mail: 0 is proven without
  // touching the bus store, ledger or journal.
  if (callsigns.size === 0) {
    return { source: enrolled === 'missing' ? 'missing' : 'available',
      pending: 0, skipped: 0, truncated: false };
  }
  const scan = scanBusInbox({ root: input.busRoot, now: input.now });
  if (scan.source === 'missing') return { source: 'missing', pending: 0, skipped: 0, truncated: false };
  if (scan.source !== 'available') return unavailable;
  const ledger = readPeerLedgerRows({ busRoot: input.busRoot });
  if (ledger.status === 'unavailable') return unavailable;
  const journal = readWorkDispatchJournal(input.busRoot);
  // work.result replies admit only on journal proof; an unreadable journal
  // leaves that half of the count unprovable, so the total is unknown.
  if (journal.status === 'unavailable') return unavailable;
  const admission = buildPeerInboxAdmission({
    callsigns, ledgerRows: ledger.rows,
    dispatched: new Map(journal.receipts.map(receipt => [receipt.receiptId, receipt])),
    nowMs,
  });
  let pending = 0;
  for (const row of scan.rows) {
    if (peerInboxAdmittedCallsigns(row.envelope, row.receivedAt, admission,
      receipt => JSON.stringify(workDispatchResultBody(receipt))).length > 0) pending++;
  }
  return { source: 'available', pending, skipped: scan.skipped, truncated: scan.skipped > 0 };
}

// The dead-letter sink address and the delivery-failure report/reason
// classification come from the shared bus-dead-letter module — the same
// read `agents bus dead-letters` and the improve backlog apply — so this
// tally can never disagree with them about one letter.

/** Count the live envelopes addressed to the dead-letter sink — the same
 * tolerant `scanBusInbox` live-receipt read `probePeerInbox` and every
 * sibling bus view run over the same store, so a corrupt snapshot or
 * unsafe path degrades only this section while one damaged retained row
 * is skipped and counted in `skipped` instead of failing the tally. The
 * scan already drops expired receipts, so every counted letter is one
 * the unified inbox would still list as pending attention. */
function probeDeadLetters(input: { root: string | undefined; now: () => number }): UnifiedBusStatus['deadLetters'] {
  const unavailable: UnifiedBusStatus['deadLetters'] =
    { source: 'unavailable', pending: null, reasons: null, skipped: null, truncated: null };
  const scan = scanBusInbox({ root: input.root, now: input.now });
  if (scan.source === 'missing') {
    return { source: 'missing', pending: 0,
      reasons: { exhausted: 0, expired: 0, noRoute: 0, other: 0 }, skipped: 0, truncated: false };
  }
  if (scan.source !== 'available') return unavailable;
  const reasons = { exhausted: 0, expired: 0, noRoute: 0, other: 0 };
  let pending = 0;
  for (const row of scan.rows) {
    if (row.envelope.to !== BUS_DEAD_LETTER_ADDRESS) continue;
    pending++;
    const reason = busDeadLetterReason(busDeadLetterReport(row.envelope.body));
    reasons[reason === 'no-route' ? 'noRoute' : reason]++;
  }
  return { source: 'available', pending, reasons, skipped: scan.skipped, truncated: scan.skipped > 0 };
}

/** The fleet-wide worker-handoff backlog: the same tolerant `scanBusInbox`
 * live-receipt scan `probeDeadLetters` runs, tallying live envelopes whose
 * body is the receivable `worker-handoff` shape and splitting them by the
 * shared `workerHandoffAnswered` rule — a live reply routed addressee ->
 * assigner citing the handoff id through `inReplyTo`/`replyTo`. Reply
 * labels resolve through `handoffAnswerScope` over the same registry read
 * the `registry` section reports; an unreadable registry keeps
 * literal-label matching so unknown identity state never widens which
 * replies count as the assignee's answer — `pending` may over-count
 * there, never under-count. Citations are collected across every live
 * envelope before the answered split, matching the work-mine handoffs
 * walk's own scan window. Counts only, never envelope ids, task ids,
 * parties or bodies. */
function probeWorkerHandoffs(input: { root: string | undefined; now: () => number }): UnifiedBusStatus['workerHandoffs'] {
  const unavailable: UnifiedBusStatus['workerHandoffs'] =
    { source: 'unavailable', pending: null, answered: null, skipped: null, truncated: null };
  const scan = scanBusInbox({ root: input.root, now: input.now });
  if (scan.source === 'missing') {
    return { source: 'missing', pending: 0, answered: 0, skipped: 0, truncated: false };
  }
  if (scan.source !== 'available') return unavailable;
  // The registry read degrades to literal-label matching on any failure —
  // the same `registry === undefined` scope `work mine` binds when its own
  // registry read cannot produce one — so a sick registry narrows the
  // answered check rather than failing the section.
  let registry: AgentRegistry | undefined;
  try {
    const registryRead = readAgentRegistry({ root: input.root, now: input.now });
    registry = registryRead.status === 'ok' ? registryRead.registry : undefined;
  } catch {
    registry = undefined;
  }
  const answerScope = handoffAnswerScope(registry);
  const replyCites: BusReplyCitation[] = [];
  const assignments: { id: string; from: string; to: string }[] = [];
  for (const row of scan.rows) {
    replyCites.push(...busReplyCitations(row.envelope));
    // Only bodies the handoff verbs themselves accept count as pending
    // assignments — the shared contract, never a looser local shape.
    if (isWorkerHandoffBody(row.envelope.body)) {
      assignments.push({ id: row.envelope.id, from: row.envelope.from, to: row.envelope.to });
    }
  }
  let pending = 0;
  let answered = 0;
  for (const assignment of assignments) {
    if (workerHandoffAnswered(assignment, replyCites, answerScope)) answered += 1;
    else pending += 1;
  }
  return { source: 'available', pending, answered, skipped: scan.skipped, truncated: scan.skipped > 0 };
}

/** The subagent record file-name rule the inbox's `readSubagentStoreSource`
 * and the canonical `readSubagentRecord` share: only `sa-<16 hex>.json`
 * names are records — any other name is definitionally not one. */
const SUBAGENT_STATUS_FILE = /^sa-[a-f0-9]{16}\.json$/;
/** The same per-file, file-count and cumulative-byte bounds the inbox's
 * bounded scan applies, so the probe's coverage claim can never exceed
 * what the itemized read saw. */
const SUBAGENT_STATUS_MAX_FILES = 500;
const SUBAGENT_STATUS_MAX_FILE_BYTES = 1024 * 1024;
const SUBAGENT_STATUS_MAX_BYTES = 8 * 1024 * 1024;
/** Record states that still owe the factory work — the same unsettled
 * set the inbox's subagent source lists as `subagent-plan` items. */
const SUBAGENT_STATUS_UNSETTLED: ReadonlySet<string> = new Set(['planned', 'held', 'running']);

/**
 * The `subagent.v1` record schema, restated locally: the canonical module
 * (`src/core/subagent/spawn.ts`) sits outside the Tier-1 authority import
 * closure and this file cannot import it without growing that closure —
 * the same reason the unified inbox mirrors it — so the record shape is
 * mirrored field for field. A schema or validation change on the subagent
 * side must move both mirrors; until then all three reads agree on what
 * the store says.
 */
const subagentStatusRecordSchema = z.object({
  schema: z.literal('subagent.v1'),
  id: z.string().regex(/^sa-[a-f0-9]{16}$/),
  parent_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  depth: z.number().int().positive(),
  tier: z.enum(['frontier', 'work', 'mid', 'fast']),
  lane: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).nullable(),
  model: z.string().nullable(),
  tools_allowed: z.array(z.enum(['read', 'search', 'edit', 'test', 'shell', 'web'])),
  write_scope: z.array(z.string()),
  max_tokens: z.number().int().positive(),
  max_cost_class: z.enum(['local', 'included', 'metered']),
  state: z.enum(['planned', 'held', 'refused', 'running', 'completed', 'failed']),
  result_ref: z.string().nullable(),
  created_at: z.string().datetime(),
  reason_codes: z.array(z.string()),
  task_digest: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/**
 * The synchronous, never-throwing probe of the subagent record store
 * `phm subagent list|result`, `fleet live-sessions` and the unified inbox
 * `subagents` source read — the file half of the same bounded scan
 * `readSubagentStoreSource` runs, so a corrupt, public-mode or otherwise
 * uninspectable store is named in the health probe instead of leaving
 * status green while the inbox reports the source unavailable. An absent
 * directory is a verified-empty store reporting real zeros; a symlinked,
 * non-directory, other-writable or foreign-owned one, an unlistable
 * directory or a record-pattern file that fails the stable read or the
 * strict record validation degrades the section the same way —
 * `unreadable` counts those files as degraded evidence, never records.
 * Counts only — never parent ids, task digests, write scopes, models or
 * reason codes.
 */
function inspectSubagentStore(dir: string | undefined): UnifiedBusStatus['subagents'] {
  const unavailable: UnifiedBusStatus['subagents'] =
    { source: 'unavailable', records: null, unsettled: null, unreadable: null, truncated: null };
  const resolved = dir ?? join(homedir(), '.ashlr', 'subagents');
  let stat;
  try { stat = lstatSync(resolved); }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { source: 'missing', records: 0, unsettled: 0, unreadable: 0, truncated: false }
      : unavailable;
  }
  // The private-storage gate `readStableRegularFile` applies to the anchor:
  // a symlinked, non-directory, other-writable or foreign-owned store fails
  // it, so its records are untrusted — 'unavailable', never a partial count.
  if (stat.isSymbolicLink() || !stat.isDirectory() ||
      (process.platform !== 'win32' && (stat.mode & 0o022) !== 0) ||
      (process.getuid !== undefined && stat.uid !== process.getuid())) {
    return unavailable;
  }
  let names: string[];
  try { names = readdirSync(resolved); }
  catch { return unavailable; }
  let records = 0;
  let unsettled = 0;
  let unreadable = 0;
  let truncated = false;
  let bytes = 0;
  for (const name of names.filter(n => SUBAGENT_STATUS_FILE.test(n)).sort()) {
    if (records + unreadable >= SUBAGENT_STATUS_MAX_FILES ||
        bytes + SUBAGENT_STATUS_MAX_FILE_BYTES > SUBAGENT_STATUS_MAX_BYTES) {
      truncated = true;
      break;
    }
    const read = readStableRegularFile(join(resolved, name), {
      anchorPath: resolved, maxFileBytes: SUBAGENT_STATUS_MAX_FILE_BYTES,
      remainingBytes: SUBAGENT_STATUS_MAX_BYTES - bytes,
    });
    if (!read.ok) {
      // 'byte-limit' means the cumulative budget ran out mid-store — more
      // records may exist beyond it, so the scan is a floor, not a gap.
      if (read.reason === 'byte-limit') { truncated = true; break; }
      unreadable += 1;
      continue;
    }
    bytes += read.bytesRead;
    try {
      const parsed = subagentStatusRecordSchema.parse(JSON.parse(read.text));
      // The canonical reader binds the record id to its filename; a record
      // filed under another id's name is not that record.
      if (parsed.id !== name.slice(0, -'.json'.length)) { unreadable += 1; continue; }
      records += 1;
      if (SUBAGENT_STATUS_UNSETTLED.has(parsed.state)) unsettled += 1;
    } catch { unreadable += 1; }
  }
  return { source: 'available', records, unsettled, unreadable, truncated };
}

/** The trail probe: `readTrailClaims` under the same dir resolution the
 * `phm trail` verbs, `work mine`'s trail section and the unified inbox
 * trail source apply — the probe's `trail.dir` override when set, else
 * `trailDir()`'s `<ashlr home>/stigmergy`, a host-enrolled store a bus
 * `root` override never relocates. The read already classifies the store
 * tri-state, applies the private-directory gate, bounds the scan at
 * TRAIL_MAX_CLAIMS and counts damaged markers in `unreadable`, so a sick
 * claims dir is named here instead of leaving status green while `work
 * mine` reports `trail-store-unavailable` and the inbox trail source
 * reports unavailable. An unclassifiable clock reports unavailable like
 * the peer-inbox probe — live/expired classification cannot be proven
 * against a clock that is not a valid instant. Counts only — never claim
 * keys, owners, notes, worktrees, checkpoints or job ids. */
function probeTrailStore(dir: string | undefined, nowMs: number): UnifiedBusStatus['trail'] {
  const unavailable: UnifiedBusStatus['trail'] =
    { source: 'unavailable', claims: null, live: null, expired: null, unreadable: null, truncated: null };
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) return unavailable;
  let result: TrailClaimsRead;
  try { result = readTrailClaims({ dir, now: nowMs }); }
  catch { return unavailable; }
  if (result.state === 'unavailable') return unavailable;
  if (result.state === 'missing') {
    return { source: 'missing', claims: 0, live: 0, expired: 0, unreadable: 0, truncated: false };
  }
  let live = 0;
  let expired = 0;
  for (const claim of result.claims) {
    if (claim.status === 'live') live += 1; else expired += 1;
  }
  return { source: 'available', claims: result.claims.length, live, expired,
    unreadable: result.unreadable, truncated: result.truncated };
}

/** Compose the dependency reads. Each probe is isolated: one failing
 * store degrades only its own section. */
export function readUnifiedBusStatus(options: UnifiedBusStatusOptions = {}): UnifiedBusStatus {
  const now = options.now ?? Date.now;
  const asOf = new Date(now()).toISOString();

  // The tolerant inspection every sibling store probe already runs: one
  // damaged retained row is skipped and counted in `skipped` instead of
  // blanking the whole section `unavailable` while `deadLetters`,
  // `peerInbox`, `feed` and the work-mine sections report `ok` with their
  // own skipped counts over the same store. `retainedCount` still names
  // every retained row entry and `liveCount + expiredCount + skipped`
  // accounts for all of them; a damaged file header or unsafe path still
  // reads `unavailable` with null counts. Writers and the channel-health
  // probe keep the strict read — appends genuinely fail closed on damage.
  const store = inspectBusInbox({ root: options.root, now, tolerant: true });

  let registry: UnifiedBusStatus['registry'];
  try {
    const read = readAgentRegistry({ root: options.root, now });
    registry = read.status === 'ok'
      ? { source: read.source, identities: read.registry.identities.length, channels: read.registry.channels.length }
      : { source: 'unavailable', identities: null, channels: null };
  } catch {
    registry = { source: 'unavailable', identities: null, channels: null };
  }

  let wakes: UnifiedBusStatus['wakes'];
  try {
    const read = readBusWakes({ root: options.runsRoot });
    wakes = { state: read.state, hints: read.matched, truncated: read.truncated, skipped: read.skipped };
  } catch {
    wakes = { state: 'unreadable', hints: null, truncated: null, skipped: null };
  }

  // The hop log is the send path's own observability tail: every wake a
  // bus send requests appends one validated row under
  // `<root>/bus/hops.jsonl` — the same path `hoplogFile()` resolves for
  // writes (or `busHoplogPath()` with no root, probed with its full
  // ancestor custody chain). `readBusHoplogTail` is the same bounded
  // read `readFleetBusHops` serves, so a sick log is named here instead
  // of leaving status green while `fleet_bus_hops` reports unreadable
  // and sends keep recording `hoplog: 'failed'`. Counts only, never
  // ids, labels or bodies; a verified-missing log reports real zeros,
  // the same convention the wake queue applies.
  let hoplog: UnifiedBusStatus['hoplog'];
  try {
    const tail = readBusHoplogTail(BUS_HOPLOG_TAIL_MAX_ROWS,
      options.root === undefined ? undefined : join(options.root, 'bus', 'hops.jsonl'));
    hoplog = tail.state === 'ok'
      ? { state: 'ok', bytes: tail.logBytes, hops: tail.hops?.length ?? null,
          skippedRows: tail.skippedRows, truncated: tail.truncated }
      : tail.state === 'missing'
        ? { state: 'missing', bytes: 0, hops: 0, skippedRows: 0, truncated: false }
        : { state: 'unreadable', bytes: null, hops: null, skippedRows: null, truncated: null };
  } catch {
    hoplog = { state: 'unreadable', bytes: null, hops: null, skippedRows: null, truncated: null };
  }

  let coordinationRead: ReturnType<typeof listCoordination> | undefined;
  let coordination: UnifiedBusStatus['coordination'];
  try {
    coordinationRead = listCoordination(options.root, now());
    coordination = coordinationRead.source === 'available'
      ? { source: 'available',
          liveClaims: coordinationRead.claims.filter(row => row.live).length,
          statuses: coordinationRead.statuses.length }
      : { source: coordinationRead.source, liveClaims: null, statuses: null };
  } catch {
    coordination = { source: 'unavailable', liveClaims: null, statuses: null };
  }

  let busClaimsRead: ReturnType<typeof inspectBusWorkClaims> | undefined;
  let workClaims: UnifiedBusStatus['workClaims'];
  try {
    busClaimsRead = inspectBusWorkClaims(options.root);
    if (busClaimsRead.source === 'available') {
      // One read, one clock: the lifecycle split classifies every retained
      // row against the probe's own `now`, the same instant the drift
      // verdict below joins on — never a second journal read.
      const claimsNow = now();
      let live = 0, completed = 0, expired = 0;
      for (const claim of busClaimsRead.claims) {
        const state = busWorkClaimState(claim, claimsNow);
        if (state === 'live') live += 1;
        else if (state === 'completed') completed += 1;
        else expired += 1;
      }
      workClaims = { source: 'available', claims: busClaimsRead.claims.length,
        live, completed, expired };
    } else {
      workClaims = { source: busClaimsRead.source, claims: null, live: null, completed: null, expired: null };
    }
  } catch {
    workClaims = { source: 'unavailable', claims: null, live: null, completed: null, expired: null };
  }

  // The drift verdict joins the same two snapshots the sections above
  // report: injected readers keep it on the probe's reads instead of
  // re-reading either store. UNKNOWN nulls every count — the comparison
  // could not run, so reporting zero drift rows would be a lie.
  let claimDrift: UnifiedBusStatus['claimDrift'];
  try {
    const drift = readClaimStoreDrift({ root: options.root, now: now(),
      inspectBus: () => busClaimsRead ?? { source: 'unavailable', claims: [] },
      listCoord: () => coordinationRead ?? { source: 'unavailable', claims: [], statuses: [] } });
    const known = drift.state !== 'UNKNOWN';
    claimDrift = { state: drift.state,
      matched: known ? drift.matched : null,
      busOnly: known ? drift.busOnly.length : null,
      coordOnly: known ? drift.coordOnly.length : null,
      ownerMismatch: known ? drift.ownerMismatch.length : null };
  } catch {
    claimDrift = { state: 'UNKNOWN', matched: null, busOnly: null, coordOnly: null, ownerMismatch: null };
  }

  let feed: UnifiedBusStatus['feed'];
  try {
    const read = readBusWorkFeed({ root: options.root, now });
    // The tolerant scan's damaged-row count rides every read that completed
    // one — ok and refused both ran the scan before their verdict — so the
    // job count says how complete its coverage was; a feed that could not be
    // scanned reports null, never a fabricated 0.
    feed = read.status === 'ok'
      ? { status: 'ok', jobs: read.jobs.length, skipped: read.skipped }
      : read.status === 'refused'
        ? { status: 'refused', jobs: null, reason: read.reason, skipped: read.skipped,
            ...(read.receipt === undefined ? {} : { receipt: read.receipt.id }) }
        : { status: read.status, jobs: null, skipped: null };
  } catch {
    feed = { status: 'unavailable', jobs: null, skipped: null };
  }

  // The shared agent-to-agent conversation projection behind `agents
  // conversations`, `work mine`'s thread sections and the unified inbox
  // conversations source — the coordination backlog the per-store counts
  // above cannot show: threads waiting on an unanswered ask or handoff
  // and threads whose latest state is an unanswered block report. The
  // unfiltered read groups every agent-to-agent thread the tolerant bus
  // scan retains; its own `skipped` damaged-row count rides through so a
  // partial rollup never passes as complete. Counts only — never
  // subjects, participants or message ids.
  let conversations: UnifiedBusStatus['conversations'];
  try {
    const read = readAgentConversations({}, { root: options.root, now });
    if (read.source === 'unavailable' || read.conversations === null) {
      conversations = { source: 'unavailable', threads: null, waiting: null, blocked: null, skipped: null };
    } else if (read.source === 'missing') {
      conversations = { source: 'missing', threads: 0, waiting: 0, blocked: 0, skipped: read.skipped };
    } else {
      let waiting = 0;
      let blocked = 0;
      for (const thread of read.conversations) {
        if (thread.state === 'waiting') waiting += 1;
        else if (thread.state === 'blocked') blocked += 1;
      }
      conversations = { source: 'available',
        threads: read.matched ?? read.conversations.length, waiting, blocked, skipped: read.skipped };
    }
  } catch {
    conversations = { source: 'unavailable', threads: null, waiting: null, blocked: null, skipped: null };
  }

  // The mailbox home is the fleet root's parent — the same derivation
  // `work mine` applies — so a custom root probes the matching scratch store.
  let mailbox: UnifiedBusStatus['mailbox'];
  try {
    mailbox = createBusMailbox(options.root === undefined ? undefined : dirname(options.root), now).inspect();
  } catch {
    mailbox = { source: 'unavailable', pending: null };
  }

  // Same root derivation `readAgentInbox` applies to the share receipts
  // ledger. readOwnerChatReceipts verifies either path absent as an empty
  // ledger, so existence is probed first: a never-written store reports
  // missing rather than available-with-zero.
  let ownerChat: UnifiedBusStatus['ownerChat'];
  try {
    const chatRoot = ownerChatRoot(options.root);
    const dir = ownerReceiptDir(chatRoot);
    ownerChat = busPathMissing(dir) || busPathMissing(join(dir, 'receipts.json'))
      ? { source: 'missing', receipts: 0 }
      : { source: 'available', receipts: readOwnerChatReceipts(chatRoot).length };
  } catch {
    ownerChat = { source: 'unavailable', receipts: null };
  }

  let board: UnifiedBusStatus['board'];
  try {
    board = probeBusBoard(options);
  } catch {
    board = { source: 'unavailable', threads: null, tasks: null, pendingDeliveries: null, claims: null };
  }

  let seats: UnifiedBusStatus['seats'];
  try {
    seats = inspectSeatStore(options.seats?.home);
  } catch {
    seats = { source: 'unavailable', seats: null, states: null, handoffs: null, notices: null };
  }

  // `consumePeerWork` writes the journal and `sendPeerMessage`/`readPeerInbox`
  // keep the coordination ledger under `agentnetPaths().busRoot` —
  // `realHome()/.ashlr/fleet`, deliberately not `ashlrHome()` — unless a
  // `busRoot` override selects another root; the probe resolves the same way
  // and reports unavailable rather than guessing when no real home exists.
  // `realHome()` is total (every resolver path catches), so this stays
  // outside the per-section try blocks without risking the never-throw
  // contract.
  const agentnetHome = realHome();
  const agentnetBusRoot = options.root ?? (agentnetHome === null ? undefined : join(agentnetHome, '.ashlr', 'fleet'));

  let peerDispatch: UnifiedBusStatus['peerDispatch'];
  try {
    const journal = agentnetBusRoot === undefined ? undefined : readWorkDispatchJournal(agentnetBusRoot);
    peerDispatch = journal === undefined || journal.status === 'unavailable'
      ? { source: 'unavailable', receipts: null, unpublished: null }
      : { source: journal.status, receipts: journal.receipts.length,
          unpublished: journal.receipts.filter(receipt => receipt.sent !== receipt.outcome).length };
  } catch {
    peerDispatch = { source: 'unavailable', receipts: null, unpublished: null };
  }

  // The ledger reader folds a missing file and an all-expired ledger into the
  // same 'empty' report, so existence is probed first — the same convention
  // `ownerChat` applies — and a never-written store reports missing rather
  // than available-with-zero.
  let peerLedger: UnifiedBusStatus['peerLedger'];
  try {
    if (agentnetBusRoot === undefined) {
      peerLedger = { source: 'unavailable', liveRows: null };
    } else {
      const report = readPeerLedger({ busRoot: agentnetBusRoot, now });
      peerLedger = report.status === 'unavailable'
        ? { source: 'unavailable', liveRows: null }
        : busPathMissing(join(agentnetBusRoot, 'agentnet', 'coordination.json'))
          ? { source: 'missing', liveRows: 0 }
          : { source: 'available', liveRows: report.liveRows };
    }
  } catch {
    peerLedger = { source: 'unavailable', liveRows: null };
  }

  // The peer plane's auth root and dispatch policy resolve exactly as the
  // peer verbs resolve them: `bindings` is an independent
  // `PeerBusOptions` field — `agentnetPaths().bindings` under realHome(),
  // or the probe's `agentnetBindings` override — that a `busRoot`/`root`
  // override never relocates, and `dispatch.json` is its sibling, the
  // path `consumePeerWork` derives. A sick file here refuses every peer
  // call while the journal and ledger sections stay green. Counts only,
  // never callsigns, session hashes, repo names, tiers or path grants;
  // each inspector is total by contract but keeps its own try so one
  // cannot hide the other's verdict.
  // `agentnetPaths()` itself throws without a real home before any
  // `PeerBusOptions` override applies, so the verbs refuse there too —
  // the override only redirects an otherwise resolvable store.
  const peerBindingsPath = agentnetHome === null ? undefined :
    options.agentnetBindings ?? join(agentnetHome, '.ashlr', 'agentnet', 'bindings.json');
  let peerBindings: UnifiedBusStatus['peerBindings'];
  let peerDispatchPolicy: UnifiedBusStatus['peerDispatchPolicy'];
  if (peerBindingsPath === undefined) {
    peerBindings = { source: 'unavailable', peers: null, active: null };
    peerDispatchPolicy = { source: 'unavailable', peers: null, repositories: null };
  } else {
    try {
      peerBindings = inspectPeerBindings(peerBindingsPath, now());
    } catch {
      peerBindings = { source: 'unavailable', peers: null, active: null };
    }
    try {
      peerDispatchPolicy = inspectPeerDispatchPolicy(peerBindingsPath);
    } catch {
      peerDispatchPolicy = { source: 'unavailable', peers: null, repositories: null };
    }
  }

  let peerInbox: UnifiedBusStatus['peerInbox'];
  try {
    peerInbox = probePeerInbox({ busRoot: agentnetBusRoot, bindingsPath: peerBindingsPath, now });
  } catch {
    peerInbox = { source: 'unavailable', pending: null, skipped: null, truncated: null };
  }

  // Dead letters share the bus store `store` already inspected, so the
  // probe reuses that same root — `options.root`, never the agentnet
  // override the peer sections resolve — and each keeps its own try so a
  // throwing scan cannot hide the peer verdict or vice versa.
  let deadLetters: UnifiedBusStatus['deadLetters'];
  try {
    deadLetters = probeDeadLetters({ root: options.root, now });
  } catch {
    deadLetters = { source: 'unavailable', pending: null, reasons: null, skipped: null, truncated: null };
  }

  // The fleet-wide worker-handoff backlog shares the bus store `store`
  // already inspected, so the probe reuses that same root — `options.root`,
  // never the agentnet override the peer sections resolve — and keeps its
  // own try so a throwing scan cannot hide the dead-letter verdict or
  // vice versa.
  let workerHandoffs: UnifiedBusStatus['workerHandoffs'];
  try {
    workerHandoffs = probeWorkerHandoffs({ root: options.root, now });
  } catch {
    workerHandoffs = { source: 'unavailable', pending: null, answered: null, skipped: null, truncated: null };
  }

  // The context-reply spool shares the fleet root `options.root` resolves —
  // `defaultContextReplySpoolDir` is the same derivation the verbs apply when
  // `--spool-dir` is omitted, so the probe reads exactly the directory a
  // default-configured worker spools into. `readContextReplySpool` keeps its
  // own private-storage and bounded-scan gates; a verified-absent directory
  // reports real zeros while an unsafe or unreadable one reports unavailable
  // with null counts — never an invented empty backlog. Counts only, never
  // bodies, reply ids, record names or paths.
  let contextReplies: UnifiedBusStatus['contextReplies'];
  try {
    const spool = readContextReplySpool(defaultContextReplySpoolDir(options.root), { now });
    contextReplies = spool.status === 'ok'
      ? { source: 'available', pending: spool.pending, expired: spool.expired,
          corrupt: spool.corrupt, truncated: spool.truncated }
      : spool.status === 'missing'
        ? { source: 'missing', pending: 0, expired: 0, corrupt: 0, truncated: false }
        : { source: 'unavailable', pending: null, expired: null, corrupt: null, truncated: null };
  } catch {
    contextReplies = { source: 'unavailable', pending: null, expired: null, corrupt: null, truncated: null };
  }

  // `phm checkpoint handoff list|show` and `fleet_session_handoffs` both
  // serve `listSessionHandoffs` over `<runsRoot>/handffs` — the same
  // bounded scan under the same runs root the wake probe resolves
  // (`ASHLR_RUNS_DIR` or `~/.ashlr-runs` by default) — so a corrupt
  // journal, unreadable directory or unsafe store is named here instead of
  // leaving status green while those reads report unavailable. Counts
  // only, never job ids, lanes, models or signal payloads; a store the
  // reader cannot inspect reports every count null, matching the
  // unavailable convention the peer-ledger section applies.
  let sessionHandoffs: UnifiedBusStatus['sessionHandoffs'];
  try {
    const list = listSessionHandoffs(options.runsRoot ??
      process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs'));
    if (list.status === 'unavailable' || list.handoffs === null) {
      sessionHandoffs = { source: 'unavailable', journals: null, open: null,
        awaitingFailover: null, unreadable: null, truncated: null };
    } else {
      const open = list.handoffs.filter(entry => entry.state === 'open');
      sessionHandoffs = { source: list.status === 'ok' ? 'available' : 'missing',
        journals: list.handoffs.length + (list.unreadable?.length ?? 0),
        open: open.length,
        awaitingFailover: open.filter(entry => handoffPressure(entry.signal)).length,
        unreadable: list.unreadable?.length ?? 0,
        truncated: list.status === 'ok' ? list.truncated : false };
    }
  } catch {
    sessionHandoffs = { source: 'unavailable', journals: null, open: null,
      awaitingFailover: null, unreadable: null, truncated: null };
  }

  // The advisory fleet coordination ledger behind `work mine`'s
  // coordination section, `phm fleet coordination inbox|board|returns`,
  // the unified inbox coordination source and the `fleet_coordination_*`
  // MCP tools. `readFleetCoordinationPending` is the same pure replay
  // those surfaces serve — never the board read's reaping mutation path —
  // under the same locator `fleetCoordinationPath` resolves or the
  // probe's `coordination.path` override; a `root` override does not
  // relocate it because the consumers never read a bus-root-relative
  // ledger either. Its tri-state maps onto the probe's own: 'missing' is
  // a verified-absent ledger (real zeros), 'known' a parsed one, 'unknown'
  // or a throwing read reports unavailable with null counts — never an
  // invented empty backlog. Counts only, never labels, repos, tasks,
  // bodies or record ids.
  let fleetCoordination: UnifiedBusStatus['fleetCoordination'];
  try {
    const pending = readFleetCoordinationPending({
      ...(options.coordination?.path === undefined ? {} : { path: options.coordination.path }),
      now: now(),
    });
    fleetCoordination = pending.state === 'missing'
      ? { source: 'missing', messages: 0, proposals: 0, returns: 0 }
      : pending.state === 'known'
        ? { source: 'available', messages: pending.messages.length,
            proposals: pending.proposals.length, returns: pending.returns.length }
        : { source: 'unavailable', messages: null, proposals: null, returns: null };
  } catch {
    fleetCoordination = { source: 'unavailable', messages: null, proposals: null, returns: null };
  }

  // The org plane's membership outbox is bus input the probe used to leave
  // unreported: `org.membership` envelopes are how chart staffing changes
  // reach the bus, and until `phm fleet org-sync --apply` replays them the
  // bus cannot see them — the same "owed but undelivered" class
  // `peerDispatch.unpublished` counts for peer work results. The read is
  // `previewOrgOutbox`, the same replay `org-sync` previews and the unified
  // inbox org-outbox source itemizes, under the same runs root
  // `options.runsRoot` selects — `ASHLR_RUNS_DIR` or `~/.ashlr-runs` by
  // default through `orgRunsRoot`, the resolution the org-sync/org-board
  // verbs share and a bus `root` override never relocates. Existence is
  // probed first, the same convention `peerLedger`/`ownerChat` apply, so a
  // never-written store reports missing rather than unavailable; any
  // refusal `readAgentPlane`/`envelopes` raises — unsafe, oversized,
  // malformed, chart-invalid or an undeliverable edit — reports
  // unavailable with a null count, never a guessed backlog. Counts only —
  // the distinct event ids the apply pass would post, never role ids,
  // actors, revisions or proposals.
  let orgOutbox: UnifiedBusStatus['orgOutbox'];
  try {
    const orgRoot = options.runsRoot ?? defaultRunsDir();
    const orgFile = join(resolve(orgRoot), 'org', 'agents.json');
    let present = true;
    try { lstatSync(orgFile); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') present = false;
      else throw error;
    }
    orgOutbox = present
      ? { source: 'available',
          pending: new Set(previewOrgOutbox(orgRoot).map(event => event.id)).size }
      : { source: 'missing', pending: 0 };
  } catch {
    orgOutbox = { source: 'unavailable', pending: null };
  }

  // The fleet forum store behind `work mine`'s forum section, `phm forum
  // read|commitments` and the unified inbox forum source — the one
  // pending-work store the probe used to leave unreported, so a sick
  // forum.json left status green while those reads reported unavailable.
  // `inspectForumStore` applies the same `readState` validation those
  // consumers run; its own try keeps a throwing probe from hiding the
  // channel verdict or vice versa.
  let forum: UnifiedBusStatus['forum'];
  try {
    forum = probeForumStore(options);
  } catch {
    forum = { source: 'unavailable', posts: null, threads: null, channels: null, wakes: null };
  }

  // The subagent record store behind `phm subagent list|result`,
  // `fleet live-sessions` and the unified inbox subagents source — the
  // held child plans `spawn --apply` persists that no other fleet-wide
  // read lists, so a corrupt or otherwise uninspectable store is named
  // here instead of leaving status green while the inbox reports the
  // source unavailable. `inspectSubagentStore` applies the same
  // private-storage gate, name rule, byte bounds and record validation
  // the inbox's bounded scan runs; its own try keeps a throwing probe
  // from hiding the channel verdict or vice versa.
  let subagents: UnifiedBusStatus['subagents'];
  try {
    subagents = inspectSubagentStore(options.subagents?.dir);
  } catch {
    subagents = { source: 'unavailable', records: null, unsettled: null, unreadable: null, truncated: null };
  }

  // The stigmergy trail store behind `work mine`'s trail section, the
  // unified inbox trail source and the `phm trail` verbs — the
  // environment-claim markers (`repo:`/`path:`/`queue:`/`pr:` keys) an
  // agent holds or abandoned, the stalled-work pickup surface no other
  // fleet-wide probe named, so a sick claims dir left status green while
  // those reads reported unavailable. `readTrailClaims` is the same
  // bounded scan those consumers share under the same `trailDir`
  // resolution; the probe's own try keeps a throwing read from hiding the
  // channel verdict or vice versa.
  let trail: UnifiedBusStatus['trail'];
  try {
    trail = probeTrailStore(options.trail?.dir, now());
  } catch {
    trail = { source: 'unavailable', claims: null, live: null, expired: null, unreadable: null, truncated: null };
  }

  // The dispatch→bus mirror lag the unified inbox's `bus-mirror` source
  // itemizes and `work mine`'s `busMirror` section reports — the shared
  // `probeBusMirrorLagSync` projection of `readBusMirrorLagSync`, joined
  // against the persisted cursor under the same runs root the wake and
  // session-handoff probes resolve (`options.runsRoot`, else
  // `ASHLR_RUNS_DIR` or `~/.ashlr-runs`), through the synchronous events
  // read and shared verdict the async `readBusMirrorLag` the inbox serves
  // also runs, so every surface can never disagree about which events
  // are uncovered. Its own try inside the probe keeps a throwing read
  // from hiding the channel verdict or vice versa; counts and cursor
  // state only — never event text, job ids, envelope ids or bodies.
  const busMirror = probeBusMirrorLagSync({ runsDir: options.runsRoot, now });

  // Inbound→bus mirror debt — the accepted-message→bus-mirror ledgers
  // `busMirror`'s dispatch direction does not cover, read through the same
  // projections the unified inbox's `owner-mirror`/`channel-mirror`
  // sources itemize so this probe and those surfaces can never disagree
  // about which inbound traffic the bus never saw. Both resolve the same
  // runs root the wake, session-handoff and `busMirror` probes use
  // (`options.runsRoot`, else `ASHLR_RUNS_DIR` or `~/.ashlr-runs`); each
  // keeps its own try so one unreadable store degrades only its own half,
  // and counts only — never message text, idempotency keys, channel names
  // or handles.
  const inboundRunsDir = options.runsRoot ?? process.env['ASHLR_RUNS_DIR'] ?? join(homedir(), '.ashlr-runs');
  let ownerThreadMirror: UnifiedBusStatus['inboundMirror']['ownerThread'];
  try {
    const read = readOwnerMirrorPending({ runsDir: inboundRunsDir });
    ownerThreadMirror = read.status === 'ok'
      ? { source: 'ok', pending: read.entries.length,
          live: read.entries.filter(entry => entry.message !== null).length }
      : { source: 'unavailable', pending: null, live: null };
  } catch {
    ownerThreadMirror = { source: 'unavailable', pending: null, live: null };
  }
  let channelMirror: UnifiedBusStatus['inboundMirror']['channelReceipts'];
  try {
    const read = readChannelReceipts(inboundRunsDir);
    if (read.status === 'ok') {
      const nowMs = now();
      const pending = read.receipts.filter(entry => entry.receipt.mirror?.pending === true);
      channelMirror = { source: 'ok', pending: pending.length,
        retryable: pending.filter(entry => entry.receipt.mirror?.envelopeDigest !== undefined &&
          nowMs - entry.receipt.at < CHANNEL_DEDUPE_WINDOW_MS).length };
    } else {
      channelMirror = { source: read.status, pending: read.status === 'missing' ? 0 : null,
        retryable: read.status === 'missing' ? 0 : null };
    }
  } catch {
    channelMirror = { source: 'unavailable', pending: null, retryable: null };
  }
  const inboundMirror: UnifiedBusStatus['inboundMirror'] =
    { ownerThread: ownerThreadMirror, channelReceipts: channelMirror };

  // The channel adapter registry behind every channel-addressed send's
  // delivery decision — `agents bus channels list`/`test` answer it on a
  // separate dispatch path, so the health probe names it here too: which
  // of the fixed channel ids have a registered adapter in this process
  // and each adapter's own health verdict. `listChannelRegistry` is a
  // total read over the process-local table plus the same
  // `inspectBusInbox` the `store` section already ran, under the probe's
  // own root and clock; its try stays so a throwing adapter factory or
  // registry read cannot hide the send-gate verdict. Channel ids and
  // verdicts only — never adapter internals or message data.
  let channels: UnifiedBusStatus['channels'];
  try {
    const adapters = listChannelRegistry({ root: options.root, now });
    channels = { source: 'available', adapters: adapters.map(row =>
      ({ id: row.id, adapterRegistered: row.adapterRegistered, healthy: row.healthy })) };
  } catch {
    channels = { source: 'unavailable', adapters: null };
  }

  // The send gate every bus write passes through — the shared
  // `probeLocalWriteGate` read `work mine`'s sendGate section serves too,
  // so the two surfaces can never disagree on the verdict. It is total by
  // contract (each gate read keeps its own try inside), matching the
  // fail-closed rule the send path itself applies.
  const sendGate = probeLocalWriteGate();

  return { asOf, store, registry, wakes, hoplog, coordination, workClaims, claimDrift, feed, conversations, mailbox, ownerChat, board, seats, peerDispatch, peerLedger, peerBindings, peerDispatchPolicy, peerInbox, deadLetters, workerHandoffs, contextReplies, sessionHandoffs, fleetCoordination, orgOutbox, forum, subagents, trail, busMirror, inboundMirror, channels, sendGate };
}

/**
 * The shared human rendering of the unified bus health probe — one
 * `section state key=value` line per dependency `readUnifiedBusStatus`
 * (and the async `readUnifiedBusStatusWithChannelHealth` composition)
 * reports, with `unknown` standing in for every count a section could
 * not prove. `phm agents bus status`, `phm fleet bus-status` and the
 * bus-status MCP adapters print exactly these lines, so the surfaces
 * can never disagree about what the probe saw; `--frame <cli>` wraps
 * them through `frameBusStatus` at the CLI edge.
 */
export function formatUnifiedBusStatus(result: UnifiedBusStatus): string[] {
  const unknown = 'unknown';
  return [
    `store ${result.store.source} retained=${result.store.retainedCount ?? unknown}/${result.store.maxMessages} ` +
      `bytes=${result.store.retainedBytes ?? unknown}/${result.store.maxBytes} ` +
      `live=${result.store.liveCount ?? unknown} expired=${result.store.expiredCount ?? unknown} ` +
      `skipped=${result.store.skipped ?? unknown}`,
    `registry ${result.registry.source} identities=${result.registry.identities ?? unknown} channels=${result.registry.channels ?? unknown}`,
    `wakes ${result.wakes.state} hints=${result.wakes.hints ?? unknown} skipped=${result.wakes.skipped ?? unknown} truncated=${result.wakes.truncated ?? unknown}`,
    `hoplog ${result.hoplog.state} bytes=${result.hoplog.bytes ?? unknown} ` +
      `hops=${result.hoplog.hops ?? unknown} skipped=${result.hoplog.skippedRows ?? unknown} ` +
      `truncated=${result.hoplog.truncated ?? unknown}`,
    `coordination ${result.coordination.source} liveClaims=${result.coordination.liveClaims ?? unknown} statuses=${result.coordination.statuses ?? unknown}`,
    `workClaims ${result.workClaims.source} claims=${result.workClaims.claims ?? unknown} ` +
      `live=${result.workClaims.live ?? unknown} completed=${result.workClaims.completed ?? unknown} ` +
      `expired=${result.workClaims.expired ?? unknown}`,
    `claimDrift ${result.claimDrift.state} matched=${result.claimDrift.matched ?? unknown} ` +
      `busOnly=${result.claimDrift.busOnly ?? unknown} coordOnly=${result.claimDrift.coordOnly ?? unknown} ` +
      `ownerMismatch=${result.claimDrift.ownerMismatch ?? unknown}`,
    `feed ${result.feed.status}${result.feed.reason === undefined ? '' : `:${result.feed.reason}`} ` +
      `jobs=${result.feed.jobs ?? unknown} skipped=${result.feed.skipped ?? unknown}` +
      `${result.feed.receipt === undefined ? '' : ` receipt=${result.feed.receipt}`}`,
    `conversations ${result.conversations.source} threads=${result.conversations.threads ?? unknown} ` +
      `waiting=${result.conversations.waiting ?? unknown} blocked=${result.conversations.blocked ?? unknown} ` +
      `skipped=${result.conversations.skipped ?? unknown}`,
    `mailbox ${result.mailbox.source} pending=${result.mailbox.pending ?? unknown}`,
    `ownerChat ${result.ownerChat.source} receipts=${result.ownerChat.receipts ?? unknown}`,
    `board ${result.board.source} threads=${result.board.threads ?? unknown} ` +
      `tasks=${result.board.tasks ?? unknown} pending=${result.board.pendingDeliveries ?? unknown} ` +
      `claims=${result.board.claims ?? unknown}`,
    `seats ${result.seats.source} seats=${result.seats.seats ?? unknown} ` +
      `states=${result.seats.states ?? unknown} handoffs=${result.seats.handoffs ?? unknown} ` +
      `notices=${result.seats.notices ?? unknown}`,
    `peerDispatch ${result.peerDispatch.source} receipts=${result.peerDispatch.receipts ?? unknown} ` +
      `unpublished=${result.peerDispatch.unpublished ?? unknown}`,
    `peerLedger ${result.peerLedger.source} liveRows=${result.peerLedger.liveRows ?? unknown}`,
    `peerBindings ${result.peerBindings.source} peers=${result.peerBindings.peers ?? unknown} ` +
      `active=${result.peerBindings.active ?? unknown}`,
    `peerDispatchPolicy ${result.peerDispatchPolicy.source} peers=${result.peerDispatchPolicy.peers ?? unknown} ` +
      `repositories=${result.peerDispatchPolicy.repositories ?? unknown}`,
    `peerInbox ${result.peerInbox.source} pending=${result.peerInbox.pending ?? unknown} ` +
      `skipped=${result.peerInbox.skipped ?? unknown} ` +
      `truncated=${result.peerInbox.truncated ?? unknown}`,
    `deadLetters ${result.deadLetters.source} pending=${result.deadLetters.pending ?? unknown} ` +
      `exhausted=${result.deadLetters.reasons?.exhausted ?? unknown} ` +
      `expired=${result.deadLetters.reasons?.expired ?? unknown} ` +
      `noRoute=${result.deadLetters.reasons?.noRoute ?? unknown} ` +
      `other=${result.deadLetters.reasons?.other ?? unknown} ` +
      `skipped=${result.deadLetters.skipped ?? unknown} ` +
      `truncated=${result.deadLetters.truncated ?? unknown}`,
    `workerHandoffs ${result.workerHandoffs.source} pending=${result.workerHandoffs.pending ?? unknown} ` +
      `answered=${result.workerHandoffs.answered ?? unknown} ` +
      `skipped=${result.workerHandoffs.skipped ?? unknown} ` +
      `truncated=${result.workerHandoffs.truncated ?? unknown}`,
    `contextReplies ${result.contextReplies.source} pending=${result.contextReplies.pending ?? unknown} ` +
      `expired=${result.contextReplies.expired ?? unknown} ` +
      `corrupt=${result.contextReplies.corrupt ?? unknown} ` +
      `truncated=${result.contextReplies.truncated ?? unknown}`,
    `sessionHandoffs ${result.sessionHandoffs.source} journals=${result.sessionHandoffs.journals ?? unknown} ` +
      `open=${result.sessionHandoffs.open ?? unknown} ` +
      `awaitingFailover=${result.sessionHandoffs.awaitingFailover ?? unknown} ` +
      `unreadable=${result.sessionHandoffs.unreadable ?? unknown} ` +
      `truncated=${result.sessionHandoffs.truncated ?? unknown}`,
    `fleetCoordination ${result.fleetCoordination.source} messages=${result.fleetCoordination.messages ?? unknown} ` +
      `proposals=${result.fleetCoordination.proposals ?? unknown} returns=${result.fleetCoordination.returns ?? unknown}`,
    `orgOutbox ${result.orgOutbox.source} pending=${result.orgOutbox.pending ?? unknown}`,
    `forum ${result.forum.source} posts=${result.forum.posts ?? unknown} ` +
      `threads=${result.forum.threads ?? unknown} channels=${result.forum.channels ?? unknown} ` +
      `wakes=${result.forum.wakes ?? unknown}`,
    `subagents ${result.subagents.source} records=${result.subagents.records ?? unknown} ` +
      `unsettled=${result.subagents.unsettled ?? unknown} ` +
      `unreadable=${result.subagents.unreadable ?? unknown} ` +
      `truncated=${result.subagents.truncated ?? unknown}`,
    `trail ${result.trail.source} claims=${result.trail.claims ?? unknown} ` +
      `live=${result.trail.live ?? unknown} expired=${result.trail.expired ?? unknown} ` +
      `unreadable=${result.trail.unreadable ?? unknown} ` +
      `truncated=${result.trail.truncated ?? unknown}`,
    `busMirror ${result.busMirror.state} pending=${result.busMirror.pending ?? unknown} ` +
      `stale=${result.busMirror.stale ?? unknown} ` +
      `cursor=${result.busMirror.cursor ?? unknown}` +
      `${result.busMirror.pendingSince === null ? '' : ` since=${result.busMirror.pendingSince}`}` +
      `${result.busMirror.omitted === null ? '' : ` omitted=${result.busMirror.omitted}`}` +
      `${result.busMirror.windowed === null ? '' : ` windowed=${result.busMirror.windowed}`}`,
    `inboundMirror ownerThread=${result.inboundMirror.ownerThread.source} ` +
      `pending=${result.inboundMirror.ownerThread.pending ?? unknown} ` +
      `live=${result.inboundMirror.ownerThread.live ?? unknown} ` +
      `channelReceipts=${result.inboundMirror.channelReceipts.source} ` +
      `pending=${result.inboundMirror.channelReceipts.pending ?? unknown} ` +
      `retryable=${result.inboundMirror.channelReceipts.retryable ?? unknown}`,
    `channels ${result.channels.adapters === null ? 'unavailable' : result.channels.adapters.map(a =>
      `${a.id}=${a.adapterRegistered ? (a.healthy === 'unknown' ? 'unknown' : a.healthy ? 'ok' : 'down') : 'no-adapter'}`).join(' ')}`,
    // The async read always sets channelHealth and agentSessions;
    // the guards keep a hand-built probe result from printing an
    // invented verdict.
    ...(result.channelHealth === undefined ? [] : [
      `channelHealth ${result.channelHealth.channels === null ? 'unavailable' :
        result.channelHealth.channels.map(c => `${c.channel}=${c.state}`).join(' ')}`,
    ]),
    ...(result.agentSessions === undefined ? [] : [
      `agentSessions ${result.agentSessions.source === 'unavailable' ? 'unavailable' :
        `${result.agentSessions.source} sessions=${result.agentSessions.sessions ?? unknown} ` +
        `rescheduling=${result.agentSessions.rescheduling ?? unknown} ` +
        `degraded=${result.agentSessions.degraded ?? unknown}`}`,
    ]),
    // The async read always sets commsAgent; the guard keeps a
    // hand-built probe result from printing an invented verdict.
    ...(result.commsAgent === undefined ? [] : [
      `commsAgent ${result.commsAgent.source === 'unavailable' ? 'unavailable' :
        `${result.commsAgent.source} inbox=${result.commsAgent.inbox ?? unknown} ` +
        `drafts=${result.commsAgent.drafts ?? unknown} ` +
        `sends=${result.commsAgent.sendsLogged ?? unknown} ` +
        `notices=${result.commsAgent.ownerNotices ?? unknown} ` +
        `archived=${result.commsAgent.archived ?? unknown} ` +
        `lastRun=${result.commsAgent.lastRun.source}` +
        `${result.commsAgent.lastRun.run === null ? '' : ` at=${result.commsAgent.lastRun.run.at}`}` +
        ` approvals=${result.commsAgent.standingApprovals === null ? unknown :
          `${result.commsAgent.standingApprovals.accepted ? 'accepted' : 'refused'}:` +
          `${result.commsAgent.standingApprovals.reason}`}` +
        ` skippedDrafts=${result.commsAgent.skipped.drafts ?? unknown} ` +
        `skippedSends=${result.commsAgent.skipped.sendLog ?? unknown} ` +
        `skippedRuns=${result.commsAgent.skipped.runJournal ?? unknown} ` +
        `skippedNotices=${result.commsAgent.skipped.ownerNotices ?? unknown} ` +
        `skippedArchive=${result.commsAgent.skipped.archive ?? unknown}`}`,
    ]),
    `sendGate ${result.sendGate.state} kill=${result.sendGate.kill.state}:${result.sendGate.kill.reason} ` +
      `pause=${result.sendGate.pause.state}` +
      `${result.sendGate.pause.reason === null ? '' : `:${result.sendGate.pause.reason}`}` +
      `${result.sendGate.pause.since === null ? '' : ` since=${result.sendGate.pause.since}`}`,
    `as-of=${result.asOf}`,
  ];
}
