/**
 * Unified comms inbox (`phm comms inbox [--json]`): aggregates unresolved
 * needs-you lines, unanswered teammate texts, owner-thread messages awaiting
 * a recorded reply, pending drafts and unclaimed bus work into one prioritized
 * list with deep links. Hermetic: every store lives under a temp dir; no
 * network, no model calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendBoardNotifyAttempts, boardNotifyDir, type BoardNotifyAttemptRow, type BoardNotifyAttemptsRead } from '../src/core/fleet/work-board-notify.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDraft } from '../src/core/cos/drafts.js';
import { appendDraft as appendCommsDraft, writeInbox as writeCommsInbox, type CommsDraft } from '../src/core/comms-agent/store.js';
import { acquireCoordination, COORDINATION_MAX_ROWS, COORDINATION_STATUS_MAX_ROWS, setWorkStatus, type CoordinationView, type WorkStatusView } from '../src/core/agents/claim-store.js';
import { emptyOwnerSettings, type OwnerThreadSettings } from '../src/core/comms/owner-channel.js';
import { acceptOwnerInbound, postOwnerNotice, sendOwnerReply, type OwnerThreadOptions } from '../src/core/comms/owner-thread.js';
import { readUnifiedInbox, UNIFIED_INBOX_KINDS, UNIFIED_INBOX_MAX_ITEMS, UNIFIED_INBOX_SOURCES, type AppsRecoverySourceRead, type DispatchStuckSourceRead, type FleetHeldSourceRead, type FleetLiveSourceRead, type JobControlSourceRead, type JobsStuckSourceRead, type MainHealthSourceRead, type NodePoolJobRow, type NodePoolSourceRead, type OrchestrationJournalRead, type OrchestrationSourceRead, type QueueDefectsRead, type QueueParkedRead, type RouterQueueStuckRead, type StrandedBranchesSourceRead, type StuckFixesSourceRead, type StrandedWorkSourceRead, type SubagentStoreRead, type UnifiedInbox, type UnifiedInboxOptions, type CosDeliveryPending, type CosDeliveryPendingRead, type CosIntakePendingRead, type AutofixIncidentPending, type AutofixIncidentsSourceRead, type TeammateTaskLedgerRead} from '../src/core/comms/unified-inbox.js';
import '../src/core/comms/unified-inbox-apps-recovery.js';
import { readUnifiedInboxView } from '../src/web-ui/routes/verse/fleet-inbox/unified-inbox-model.js';
import type { NeedsYouItem } from '../src/core/verse/workbench-types.js';
import { writeSubagentRecord } from '../src/core/subagent/spawn.js';
import type { ParkedGroup, ParkedMetDep, ParkedUnmetDep } from '../src/core/fleet/runs-parked-queue.js';
import type { ReadyQueueDefect } from '../src/core/fleet/ready-defects.js';
import type { StuckFixRow } from '../src/core/fleet/stuck-fixes.js';
import type { StrandedItem } from '../src/core/fleet/stranded-work.js';
import type { StrandedBranch } from '../src/core/fleet/stranded-branches.js';
import type { StuckJob as RunningStuckJob } from '../src/core/fleet/running-stuck.js';
import type { StuckJob as DispatchStuckJob } from '../src/core/fleet/stuck-jobs.js';
import type { NotRunningRow } from '../src/core/fleet/fleet-held.js';
import type { FleetMainHealthRepo } from '../src/core/fleet/main-health.js';
import type { JobControlLedgerRow } from '../src/core/fleet/job-control-types.js';
import type { OrderTraceJob, OrderTraceV1 } from '../src/core/fleet/order-trace.js';
import type { HoldItem, ProposalApprovalItem, Section, StagedPinItem, TeamApprovalItem } from '../src/core/approvals/surface.js';
import { SEAT_FILE_MAX_BYTES, type SeatHandoff, type SeatHandoffNoticeOwed, type SeatHandoffNoticesRead, type SeatHandoffPlanEntry, type SeatHandoffsPlan, type SeatStoreFileSize, type SeatStoreSizes } from '../src/core/bots/seats.js';
import type { CommsRequest, CommsRequestsRead } from '../src/core/comms/requests.js';
import { DEFAULT_TEAM } from '../src/core/teams/tools.js';
import { markTeammateTextsAnswered, recordTeammateText } from '../src/core/comms/imessage-teammate-inbox.js';
import { TEAMMATE_JOB_QUEUED_TTL_MS, TEAMMATE_RESPONDER_MAX_JOBS, TEAMMATE_RESPONDER_MAX_REPLIES, type TeammateReplyReceipt, type TeammateReplyState, type TeammateResponderRead, type TeammateWorkReceipt, type TeammateWorkState } from '../src/core/comms/imessage-teammate-receipts.js';
import { TEAMMATE_TASK_LEDGER_MAX_TASKS } from '../src/core/comms/imessage-teammate-tasks.js';
import { teammateReplyGapFromInbox, type TeammateReplyGap } from '../src/core/comms/teammate-reply-gap.js';
import { PATCH_RECEIPT_SCAN_MAX, type PatchReceipt } from '../src/core/comms/imessage-patch-transfer.js';
import { readFindingsBridgePending, type FindingsBridgePendingRead } from '../src/core/comms/imessage-findings-bridge.js';
import { writeEmailDropConfig, type EmailDropConfig } from '../src/core/comms/email-drop-config.js';
import { EMAIL_OUTBOX_MAX_BYTES } from '../src/core/comms/email-outbox.js';
import { appendBusInbox, BUS_INBOX_ORDINARY_CAPACITY, listBusInboxAfter, type BusInboxReceipt, type BusInboxScan } from '../src/core/fleet/bus-inbox.js';
import { BUS_HOPLOG_MAX_BYTES, type BusHoplogTail } from '../src/core/fleet/bus-hoplog.js';
import { createChannelReceiver } from '../src/core/fleet/channel-envelope.js';
import { CHANNEL_RECEIPT_LIMIT, type ChannelReceipt, type ChannelReceiptsRead } from '../src/core/fleet/channel-dedupe-store.js';
import { savePendingContextReply } from '../src/core/fleet/context-reply-spool.js';
import { SPOOL_MAX_RECORDS, type ContextReplySpoolListing } from '../src/core/fleet/context-reply-spool-read.js';
import type { PeerLedgerReport } from '../src/core/agentnet/peer-ledger.js';
import { AGENT_REGISTRY_MAX_BYTES, AGENT_REGISTRY_MAX_CHANNELS, AGENT_REGISTRY_MAX_IDENTITIES, AGENT_REGISTRY_VERSION, createAgentChannel, registerAgentIdentity, type AgentChannel, type AgentIdentity, type RegistryRead } from '../src/core/agents/bus-identity.js';
import { createBusMailbox, type BusMailboxPendingMessage } from '../src/core/fleet/bus-mailbox.js';
import { BusBoard, BUS_BOARD_MAX_BYTES, BUS_BOARD_MAX_RECORDS, type BusBoardCapacityRead, type BusBoardPendingPeers, type BusBoardPendingTask, type BusBoardTaskHold } from '../src/core/fleet/bus-board.js';
import type { BusBoardDelivery } from '../src/core/fleet/bus-delivery.js';
import { SharedStore } from '../src/core/fleet/shared-store.js';
import type { AshlrConfig } from '../src/core/types.js';
import type { AgentConversations } from '../src/core/fleet/agent-conversations.js';
import type { SlackJournalRead, SlackObservation } from '../src/core/agents/slack-journal.js';
import type { SlackSendReceiptRead } from '../src/core/agents/slack-send-receipts.js';
import type { SentReceipt } from '../src/core/agents/slack-reply-binding.js';
import type { DevinTaskInventory } from '../src/core/devin/store.js';
import type { DevinTaskV1 } from '../src/core/devin/types.js';
import type { SlackRequestTraceRead, SlackTraceRow } from '../src/core/agents/slack-request-trace.js';
import type { SlackOutboundRead, SlackOutboundRow } from '../src/core/agents/slack-outbound.js';
import type { LeaderThreadUndeliveredItem, LeaderThreadUndeliveredRead } from '../src/core/vision/leader-thread.js';
import type { LeaderNetworkDigestFact, LeaderNetworkRequestFact, LeaderNetworkStateRead } from '../src/core/agents/leader-network-read.js';
import type { LeaderReplyPending, LeaderRepliesLedgerRead } from '../src/core/comms/leader-replies-ledger.js';
import { OWNER_REPLY_LEDGER_MAX_KEYS, type OwnerReplyLedgerRead } from '../src/core/comms/owner-reply-ledger.js';
import { planReplyId, replyTextHash } from '../src/core/fleet/mason-outbox.js';
import type { FleetAssignment, FleetCoordinationPending, FleetMessage, FleetPendingReturn } from '../src/core/fleet/coordination.js';
import type { ClaimDriftRow, ClaimStoreDrift } from '../src/core/fleet/claim-store-drift.js';
import { CLAIM_NOTICE_VIEW_ROWS, type ClaimNoticeView } from '../src/core/fleet/claim-notice-view.js';
import type { OwnerChatReceipt } from '../src/core/agents/chat-owner-receipts.js';
import type { SessionHandoffList, SessionHandoffListEntry } from '../src/core/agents/session-handoff.js';
import { createAgentSession, type AgentSession, type SessionInspection } from '../src/core/agents/session.js';
import { QueueStore } from '../src/core/queue/store.js';
import type { LeaderAssignment } from '../src/core/agents/leader-office.js';
import type { WorkBoardItem, WorkBoardResult } from '../src/core/comms/work-board.js';
import type { InboxAcksRead, InboxAckReportRow } from '../src/core/fleet/inbox-acks-read.js';
import type { WorkItemState } from '../src/core/comms/work-item-state.js';
import type { ChannelHealth, ChannelHealthReport } from '../src/core/fleet/channel-health.js';
import { emptyState, writeState, type ForumStoreInspection } from '../src/core/fleet/forum/store.js';
import { claimTrail, type TrailClaimView, type TrailClaimsRead } from '../src/core/stigmergy.js';
import type { ForumMentionAwaiting } from '../src/core/fleet/forum/pending.js';
import { FORUM_POST_MAX, FORUM_THREAD_MAX, type ForumPayload, type ForumPost } from '../src/core/fleet/forum/types.js';
import type { BusEnvelope, BusJsonValue } from '../src/core/fleet/bus-envelope.js';
import type { AgentWakeRow, AllWakesPage } from '../src/core/agents/bus-unified.js';
import { CLAIM_MAX_ROWS, inspectBusWorkClaims, mutateBusWorkClaim, type BusWorkClaimView} from '../src/core/fleet/bus-work-claims.js';
import type { BusMirrorLagRead } from '../src/core/fleet/bus-mirror-dispatch.js';
import { listNeedsMason } from '../src/core/fleet/needs-mason-resolve.js';
import { writeDelivery } from '../src/core/fleet/needs-mason-reply-delivery.js';
import { resolveNeedsMasonWithInbox } from '../src/core/fleet/needs-mason-relay.js';
import { createCommsInboxCommand } from '../src/cli/comms-inbox.js';
import type { IncidentStatus, IncidentStatusLine } from '../src/core/autofix/types.js';

let root: string, runsDir: string, busRoot: string, now: number;
const roots: string[] = [];
// Mirrors the opaque id scheme in unified-inbox.ts (sha256 of the artifact name, 16 hex).
const outboxId = (name: string): string => `email-outbox:${createHash('sha256').update(name).digest('hex').slice(0, 16)}`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'unified-inbox-')); roots.push(root);
  runsDir = join(root, 'runs'); mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  busRoot = join(root, 'bus'); mkdirSync(busRoot, { recursive: true, mode: 0o700 });
  now = Date.parse('2026-11-07T12:00:00Z');
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(r => rmSync(r, { recursive: true, force: true })); });

const seatSizesAbsent: SeatStoreSizes = { source: 'missing',
  seats: { source: 'missing' }, states: { source: 'missing' },
  handoffs: { source: 'missing' }, notices: { source: 'missing' } };

// A well-formed empty claim-notice view; overrides deep-merge the sections
// the source reads. `now` resolves inside each call so generatedAt tracks
// the suite clock.
const claimNoticesView = (over: Partial<ClaimNoticeView> = {}): ClaimNoticeView => ({
  v: 1, generatedAt: new Date(now).toISOString(), source: 'ok',
  bindings: 0, sent: { total: 0, recent: [] },
  delivery: { sendStore: 'missing', slackSent: 0, noReceipt: 0, unknown: 0 },
  pending: [], pendingObservation: { state: 'known' },
  unbound: { state: 'known', total: 0, rows: [] },
  slackConfigured: false,
  ...over,
});

// The requests store lives at ~/.ashlr/comms, outside this file's temp dirs;
// pin it to a verified-empty read so the suite stays hermetic. The requests
// source has its own describe block below with an injected reader.
const read = (extra: Partial<UnifiedInboxOptions> = {}): Promise<UnifiedInbox> => readUnifiedInbox({
  runsDir, busRoot, now: () => now,
  readRequests: () => ({ status: 'missing', requests: [] }),
  // The owner-pair state file lives under the real owner config dir; pin a
  // verified-absent read so the suite stays hermetic. The source has its own
  // describe block below with an injected reader.
  readOwnerPair: () => ({ status: 'missing' }),
  // The owner-chat receipts ledger lives under the bus root's private fleet
  // dir; pin a verified-absent read so the suite stays hermetic. The source
  // has its own describe block below with an injected reader.
  readOwnerChat: () => ({ status: 'missing' }),
  // The leader-office store lives under the real home dir; pin a
  // verified-absent read so the suite stays hermetic. The source has its own
  // describe block below with an injected reader.
  readLeaderOffice: () => ({ status: 'missing' }),
  // The work board classifies every durable bus envelope as a request, so the
  // fixtures this suite posts would all list as RECEIVED; pin a verified-empty
  // board so only the dedicated describe block exercises the real projection.
  readWorkBoard: () => ({ items: [], inbox: 'ok', truncated: false, claims: 'available', coordination: 'available' }),
  // The forum store resolves under the worker-shared ASHLR_HOME, outside this
  // file's temp dirs; pin a verified-absent read so the suite stays hermetic.
  // The source has its own describe block below — injected readers plus one
  // real-store read through ASHLR_FORUM_ROOT.
  readForumPending: async () => ({ state: 'missing' as const, posts: [], reviewRequests: [], mentions: [], skipped: 0 }),
  // The trail store resolves under the worker-shared ASHLR_HOME, outside
  // this file's temp dirs; pin a verified-absent read so the suite stays
  // hermetic. The source has its own describe block below — injected
  // readers plus one real-store read through the trailDir seam.
  readTrail: () => ({ state: 'missing' as const, claims: [], unreadable: 0, truncated: false }),
  // The claim-notice store resolves under the worker-shared runs root and
  // its board leg under ASHLR_HOME — both outside this file's temp dirs;
  // pin a verified-absent view so the suite stays hermetic. The source has
  // its own describe block below with injected views.
  readClaimNotices: async () => claimNoticesView({ source: 'missing' }),
  // The fleet-held fold resolves launch records and lane/metrics state
  // under this file's temp runsDir — present but empty, which the fold
  // honestly reports degraded. Pin a verified-absent read so generic
  // tests see a stable source line; the fleet-held describe block below
  // exercises injected reads plus the real runs-dir state.
  readFleetHeld: async () => ({ state: 'missing' as const, rows: [] }),
  // The main-health read resolves the guardian status table, the off
  // switch and the jobs-ledger fold under this file's temp runsDir —
  // absent files would report unavailable. Pin a verified-clean read so
  // generic tests see a stable source line; the main-health describe
  // block below exercises injected reads plus the real status file.
  readMainHealth: async () => ({ v: 1 as const, generatedAt: new Date(now).toISOString(),
    source: 'ok' as const, statusAt: new Date(now).toISOString(), stale: false,
    guardianOff: false, red: 0, repos: [] }),
  // The standing-approvals file resolves under the worker-shared process
  // home, outside this file's temp dirs; pin a verified-absent verdict so
  // the suite stays hermetic. The comms-agent source has its own tests
  // below with injected readers.
  readCommsApprovals: async () => ({ approvals: [], owners: [], accepted: true, reason: 'missing' as const }),
  // The drive.nodes registry resolves under the worker-shared ASHLR_HOME,
  // outside this file's temp dirs; pin a verified-absent read so the suite
  // stays hermetic. The source has its own describe block below — injected
  // reads plus real registry files written under ASHLR_HOME.
  readNodePool: () => ({ state: 'missing' as const, rows: [] }),
  // The orchestration journal's default candidate resolves under the
  // worker-shared home (~/.ashlr-runs/queue/specialists), outside this
  // file's temp dirs; pin a verified-absent read so the suite stays
  // hermetic. The source has its own describe block below — injected
  // reads plus real journal files written under the temp runsDir.
  readOrchestration: async () => ({ journals: [{ label: 'default', dir: join(root, 'no-orchestration'), state: 'missing' as const, receipts: [] }] }),
  // The Devin consumption-connection marker resolves under the
  // worker-shared ASHLR_HOME (`<ashlrHome>/devin/`), outside this file's
  // temp dirs; pin a verified-settled read so the suite stays hermetic.
  // The source has its own describe block below with injected verdicts.
  readDevinConsumptionUnconfirmed: () => false,
  // The channels overview reads home config, chat.db and relay stores; pin a
  // verified-all-connected read so the suite stays hermetic. The source has
  // its own describe block below with injected overviews.
  readChannelsOverview: async () => ({
    schema: 'phantom.channels.v1' as const, version: 1 as const,
    at: new Date(now).toISOString(),
    counts: { connected: 8, 'not-set-up': 0, failing: 0, unknown: 0 },
    channels: [],
  }),
  // The Devin task store resolves under the same worker-shared
  // `<ashlrHome>/devin/tasks/`; pin a verified-absent inventory so the
  // suite stays hermetic. The devin-tasks describe block below exercises
  // the source through injected inventories.
  readDevinTasks: () => ({ tasks: [], sourceState: 'missing' as const }),
  // The peer admission ledger resolves under the real-home fleet root and
  // the forum store probe under ASHLR_HOME — both outside this file's temp
  // dirs; pin verified-absent reads so the suite stays hermetic. The
  // store-capacity source has its own describe block below — injected
  // reads plus real bus-plane fixture files under the temp busRoot.
  readPeerLedger: () => ({ v: 1 as const, authority: 'none' as const, status: 'empty' as const,
    asOf: new Date(now).toISOString(), liveRows: 0, capacity: 1024,
    windowMs: 86_400_000, pairLimit: 8, maxHops: 8, pairs: [], origins: [],
    truncated: { pairs: false, origins: false } }),
  readForumStore: () => ({ source: 'missing' as const, posts: 0, threads: 0, channels: 0, wakes: 0 }),
  // The bus hoplog resolves under the bus root's `bus/hops.jsonl` — absent in
  // every fixture unless a test writes it; pin a verified-absent tail so the
  // suite stays hermetic. The store-capacity describe block exercises the
  // leg through injected tails.
  readBusHops: (): BusHoplogTail => ({ state: 'missing', logBytes: null, hops: null, skippedRows: null, truncated: null }),
  // The shared task board resolves under the bus root's `state.json` —
  // absent in every fixture unless a test writes it; pin a verified-absent
  // capacity read so the suite stays hermetic. The store-capacity describe
  // block exercises the leg through injected reads.
  readBusBoardCapacity: (): BusBoardCapacityRead => ({ source: 'missing' }),
  // The teammate reply-gap rollup reads the same teammates.jsonl store the
  // imessage source's own tests seed; pin a verified-clear read so generic
  // tests stay hermetic. The reply-gap tests below exercise the real
  // projection plus injected verdicts.
  readReplyGap: () => [],
  // The findings-bridge watermark joins the same teammates.jsonl store the
  // imessage source's tests seed — recorded texts would list as owed
  // findings and move every total. Pin a verified-empty read so generic
  // tests stay stable; the teammate-findings describe block exercises the
  // real projection plus injected reads.
  readFindingsBridge: (): FindingsBridgePendingRead => ({
    state: 'ok', lastRowid: 0, watermarkAt: null,
    owed: [], owedPatches: [], inboxState: 'missing', receiptsState: 'missing',
    receiptsFull: false, windowed: false, coverageGap: false,
  }),
  // The bot-seat store resolves under the real home (`~/.phantom/bots`),
  // outside this file's temp dirs; pin a verified-absent size read so the
  // suite stays hermetic. The store-capacity describe block exercises the
  // leg through injected reads.
  readSeatStoreSizes: () => seatSizesAbsent,
  ...extra,
});

function postWork(id: string, extra: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; kind?: string; at?: number } = {}) {
  const receipt = appendBusInbox({
    id, from: 'leader', to: 'worker', priority: extra.priority ?? 'P2',
    ttl: extra.ttl ?? 48 * 3_600_000, body: extra.kind === 'note' ? { kind: 'note', text: 'fake note' } : { kind: 'work', text: `fake work ${id}` },
  }, { root: busRoot, now: () => extra.at ?? now });
  expect(receipt.status).toBe('posted');
  return receipt;
}
/** Write a valid v2 inbox snapshot directly: each append rewrites the whole store, so bulk setup would take tens of seconds. */
function postWorkSnapshot(ids: string[]) {
  mkdirSync(join(busRoot, 'bus-inbox'), { recursive: true, mode: 0o700 });
  const rows = ids.map((id, i) => ({
    cursor: i + 1, receivedAt: now - i * 1000,
    envelope: { id, from: 'leader', to: 'worker', priority: 'P2', ttl: 48 * 3_600_000, body: { kind: 'work', text: `fake work ${id}` } },
  }));
  writeFileSync(join(busRoot, 'bus-inbox', 'messages.json'), JSON.stringify({ version: 2, highWater: ids.length, rows }), { mode: 0o600 });
}
function claim(id: string, leaseMs = 600_000, owner = 'worker') {
  const result = mutateBusWorkClaim({ action: 'acquire', id, owner, leaseMs, root: busRoot });
  expect(result.status).toBe('acquired');
  return result;
}

let v2seq = 0;
function postV2Body(body: BusJsonValue, extra: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; at?: number; from?: string; to?: string } = {}) {
  v2seq += 1;
  const id = `v2-${v2seq}`;
  const receipt = appendBusInbox({
    id, from: extra.from ?? 'agent:peer', to: extra.to ?? 'leaders',
    priority: extra.priority ?? 'P2', ttl: extra.ttl ?? 7 * 24 * 3_600_000, body,
  }, { root: busRoot, now: () => extra.at ?? now });
  expect(receipt.status).toBe('posted');
  return id;
}
function postJob(jobId: string, over: { title?: string; claimKeys?: string[]; provider?: string; priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; at?: number; from?: string; to?: string } = {}) {
  return postV2Body({ kind: 'work.post', jobId, title: over.title ?? `fake job ${jobId}`,
    provider: over.provider ?? 'codex-cmp', repo: 'ashlrai/phantom',
    claimKeys: over.claimKeys ?? [`queue:${jobId}`] }, over);
}
function postStatus(jobId: string, status: string, from = 'agent:peer') {
  postV2Body({ kind: 'work.status', jobId, status }, { from });
}
function holdKey(key: string, owner = 'worker') {
  const result = acquireCoordination({ root: busRoot, origin: 'resource', key, owner,
    leaseMs: 600_000, leaseUntil: now + 600_000, sourceId: `test:${key}`, now });
  expect(result.status).toBe('acquired');
}

describe('readUnifiedInbox iMessage ack sends', () => {
  const journal = () => join(runsDir, 'imessage', 'ack-sends.jsonl');
  const receipt = (seed: string) => createHash('sha256').update(seed).digest('hex');
  const row = (send: 'sent' | 'failed', atMs: number, seed: string) => JSON.stringify({
    at: new Date(atMs).toISOString(), rowid: 41, receipt: receipt(seed), send,
  });
  function writeJournal(...lines: string[]): void {
    mkdirSync(join(runsDir, 'imessage'), { recursive: true, mode: 0o700 });
    writeFileSync(journal(), `${lines.join('\n')}\n`, { mode: 0o600 });
  }
  const ackItems = (inbox: UnifiedInbox) => inbox.items.filter(item => item.source === 'imessage-ack-sends');

  it('lists failed attempts as non-blocking warnings with opaque IDs and diagnostic commands', async () => {
    const older = now - 2 * 3_600_000;
    const latest = now - 30 * 60_000;
    writeJournal(row('sent', older, 'sent-one'), row('failed', older, 'failed-one'),
      row('sent', latest, 'sent-two'), row('failed', latest, 'failed-two'));
    const inbox = await read();
    const items = ackItems(inbox);
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'healthy', pending: 2 });
    expect(items).toHaveLength(2);
    const item = items.find(entry => entry.since === new Date(latest).toISOString())!;
    expect(item).toMatchObject({
      kind: 'imessage-ack-send-failed',
      severity: 'warn',
      blocking: false,
      title: 'iMessage owner ack send failed',
      expiresAt: new Date(latest + 7 * 24 * 3_600_000).toISOString(),
      act: ['phm imessage doctor --json', 'phm fleet imessage-acks --json', 'phm comms status'],
    });
    expect(item.id).toMatch(/^imessage-ack-sends:[a-f0-9]{24}$/);
    expect(item.detail).toContain("Transport reported 'sent' for 2 attempts");
    expect(item).not.toHaveProperty('rowid');
    expect(item).not.toHaveProperty('jobIds');
    expect(JSON.stringify(item)).not.toContain(receipt('failed-two'));
    expect(ackItems(await read()).map(entry => entry.id)).toEqual(items.map(entry => entry.id));
  });

  it('keeps only failures in the seven-day window and allows one minute of clock skew', async () => {
    const start = now - 7 * 24 * 3_600_000;
    writeJournal(row('failed', start - 1, 'old'), row('failed', start, 'start'),
      row('failed', now + 60_000, 'skew'), row('failed', now + 60_001, 'future'));
    const inbox = await read();
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'healthy', pending: 2 });
    expect(ackItems(inbox).map(item => item.since).sort()).toEqual(
      [new Date(start).toISOString(), new Date(now + 60_000).toISOString()],
    );
  });

  it('reports a missing journal as verified empty', async () => {
    const inbox = await read();
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'missing', pending: 0 });
    expect(ackItems(inbox)).toHaveLength(0);
  });

  it('reports a failed read or non-file journal as unavailable with an unknown count', async () => {
    const thrown = await read({ readImessageAckSendTail: () => { throw new Error('boom'); } });
    expect(thrown.sources['imessage-ack-sends']).toEqual({ state: 'unavailable', pending: null });
    expect(ackItems(thrown)).toHaveLength(0);
    mkdirSync(journal(), { recursive: true });
    const inbox = await read();
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'unavailable', pending: null });
    expect(ackItems(inbox)).toHaveLength(0);
  });

  it('reports degraded coverage and keeps valid rows when other rows are malformed', async () => {
    writeJournal(row('failed', now, 'valid'), '{not json',
      row('failed', now, 'bad-date').replace(new Date(now).toISOString(), 'not-a-date'),
      row('failed', now, 'bad-receipt').replace(receipt('bad-receipt'), 'not-hex'));
    const inbox = await read();
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'degraded', pending: 1 });
    expect(ackItems(inbox)).toHaveLength(1);
  });

  it('reports degraded coverage when a truncated tail cuts through an older row', async () => {
    writeJournal(row('failed', now, 'outside-tail'), 'x'.repeat(2 * 1024 * 1024), row('failed', now, 'retained'));
    const inbox = await read();
    expect(inbox.sources['imessage-ack-sends']).toEqual({ state: 'degraded', pending: 1 });
    expect(ackItems(inbox)).toHaveLength(1);
  });

  it('filters by source and kind', async () => {
    writeJournal(row('failed', now, 'failed'));
    const bySource = await read({ filter: { source: 'imessage-ack-sends' } });
    const byKind = await read({ filter: { kind: 'imessage-ack-send-failed' } });
    expect(bySource.items).toHaveLength(1);
    expect(byKind.items).toEqual(bySource.items);
    expect(ackItems(await read({ filter: { kind: 'patch-transfer-failed' } }))).toHaveLength(0);
  });
});

describe('readUnifiedInbox sources', () => {
  it('reports empty stores with per-source state', async () => {
    const inbox = await read();
    expect(inbox).toMatchObject({
      v: 1, total: 0, omitted: 0, items: [],
      sources: {
        'needs-you': { state: 'missing', pending: 0 },
        'owner-pair': { state: 'missing', pending: 0 },
        'owner-chat': { state: 'missing', pending: 0 },
        'channel-mirror': { state: 'missing', pending: 0 },
        'owner-mirror': { state: 'healthy', pending: 0 },
        'inbox-acks': { state: 'missing', pending: 0 },
        imessage: { state: 'missing', pending: 0 },
        'teammate-tasks': { state: 'missing', pending: 0 },
        'imessage-patches': { state: 'missing', pending: 0 },
        'teammate-findings': { state: 'missing', pending: 0 },
        drafts: { state: 'healthy', pending: 0 },
        'comms-mail': { state: 'healthy', pending: 0 },
        bus: { state: 'missing', pending: 0 },
        mailbox: { state: 'missing', pending: 0 },
        board: { state: 'missing', pending: 0 },
        conversations: { state: 'missing', pending: 0 },
        wakes: { state: 'healthy', pending: 0 },
        seats: { state: 'missing', pending: 0 },
        'peer-dispatch': { state: 'missing', pending: 0 },
        'peer-inbox': { state: 'missing', pending: 0 },
        'session-handoff': { state: 'missing', pending: 0 },
        'org-outbox': { state: 'missing', pending: 0 },
        'email-inbox': { state: 'missing', pending: 0 },
        'email-outbox': { state: 'missing', pending: 0 },
        'team-approvals': { state: 'healthy', pending: 0 },
        proposals: { state: 'healthy', pending: 0 },
        forum: { state: 'missing', pending: 0 },
        'fleet-live': { state: 'healthy', pending: 0 },
        'main-health': { state: 'healthy', pending: 0 },
        'node-pool': { state: 'missing', pending: 0 },
        'leader-office': { state: 'missing', pending: 0 },
        'store-capacity': { state: 'missing', pending: 0 },
      },
    });
  });

  it('lists unresolved needs-you lines with the needs-you class verdict', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- restart the worker pool on mac-2\n- Rotate the deploy secret for the example app\n');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'needs-you');
    expect(items).toHaveLength(2);
    const restart = items.find(i => i.title === 'restart the worker pool on mac-2')!;
    // An auto line is ordinary work the fleet resolves: warn, non-blocking,
    // `resolve --auto` first, and the class named in the detail.
    expect(restart).toMatchObject({
      kind: 'needs-you', severity: 'warn', blocking: false, priority: 'today',
      detail: 'auto — ordinary engineering work; the fleet goes ahead',
      act: ['phm needs-you resolve --auto', expect.stringMatching(/^phm fleet needs-resolve nm-[0-9a-f]{12} --reply "<reply>"$/)],
    });
    expect(restart.id).toBe(`needs-you:${listNeedsMason({ runsDir }).find(i => i.text === restart.title)!.id}`);
    const secret = items.find(i => i.title === 'Rotate the deploy secret for the example app')!;
    // A hard-limit line still waits on Mason: blocking, with the limit named.
    expect(secret).toMatchObject({
      kind: 'needs-you', severity: 'warn', blocking: true, priority: 'now',
      detail: 'hard limit — secrets or keys',
      act: [expect.stringMatching(/^phm fleet needs-resolve nm-[0-9a-f]{12} --reply "<reply>"$/)],
    });
    expect(inbox.sources['needs-you']).toEqual({ state: 'healthy', pending: 2 });
    // --blocking keeps only the hard-limit item; the auto line stays listed unfiltered.
    const blocking = await read({ filter: { blocking: true } });
    expect(blocking.items.filter(i => i.source === 'needs-you').map(i => i.id)).toEqual([secret.id]);
    expect(blocking.sources['needs-you']).toEqual({ state: 'healthy', pending: 2 });
    // --id keeps only the item whose stable <source>:<ref> id strictly equals
    // it — the exact-id match --contains (title/detail only) and --job (the
    // citation set) cannot make; every other source's items drop out.
    const byId = await read({ filter: { id: secret.id } });
    expect(byId.items.map(i => i.id)).toEqual([secret.id]);
    expect(byId.total).toBe(1);
    expect(byId.filter).toEqual({ id: secret.id });
    // An id no item carries matches nothing — unknown stays an empty match,
    // never a padded or invented row.
    const noMatch = await read({ filter: { id: 'needs-you:nm-000000000000' } });
    expect(noMatch.items).toEqual([]);
    expect(noMatch.total).toBe(0);
  });

  it('lists unanswered teammate texts, ranking decision requests above chatter', async () => {
    expect(recordTeammateText({ rowid: 41, handle: '+1555fake', text: 'thanks got it' }, runsDir, new Date(now - 5 * 60_000))).toBe(true);
    expect(recordTeammateText({ rowid: 42, handle: '+1555fake', text: 'Please approve the deploy?' }, runsDir, new Date(now - 60_000))).toBe(true);
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'imessage');
    expect(items).toHaveLength(2);
    const decision = items.find(i => i.id === 'imessage:teammate-42')!;
    expect(decision).toMatchObject({
      kind: 'teammate-text', severity: 'warn', blocking: false, title: 'Please approve the deploy?',
      act: ['phm fleet teammate-texts --answered 42', expect.stringContaining('bus-claim acquire --id imessage-teammate-42')],
    });
    expect(items.find(i => i.id === 'imessage:teammate-41')).toMatchObject({ severity: 'info', priority: 'this-week' });
    expect(inbox.items.indexOf(decision)).toBeLessThan(inbox.items.indexOf(items.find(i => i.id === 'imessage:teammate-41')!));
    markTeammateTextsAnswered([41, 42], runsDir, new Date(now));
    expect((await read()).items.filter(i => i.source === 'imessage')).toHaveLength(0);
  });

  it('degrades the imessage source when the teammate-texts read was windowed', async () => {
    // The bounded tail left older unanswered texts unobserved: the items it
    // did find still list, but pending is a proven floor — degraded, never
    // a complete count passed off as fact. `sourceState` itself stays
    // healthy for the worker/overdue circuit breakers.
    const inbox = await read({
      readTexts: () => ({ sourceState: 'healthy', windowed: true as const, texts: [
        { at: new Date(now - 60_000).toISOString(), rowid: 50, senderId: 'imessage:fake0000', text: 'still waiting?', ageMinutes: 1 },
      ] }),
    });
    expect(inbox.sources['imessage']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'imessage').map(i => i.id)).toEqual(['imessage:teammate-50']);
    // A clean read carries no coverage flags and stays healthy.
    const clean = await read({ readTexts: () => ({ sourceState: 'healthy', texts: [] }) });
    expect(clean.sources['imessage']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('lists a warn teammate-reply-late rollup for a teammate whose oldest unanswered text is late', async () => {
    // The real reply-gap projection over the real store: two unanswered texts,
    // the oldest ten minutes old — past the shared five-minute late threshold.
    recordTeammateText({ rowid: 61, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 10 * 60_000));
    recordTeammateText({ rowid: 62, handle: '+1555fake', text: 'any update?' }, runsDir, new Date(now - 60_000));
    const inbox = await read({ readReplyGap: teammateReplyGapFromInbox });
    const gap = inbox.items.find(i => i.kind === 'teammate-reply-late');
    expect(gap).toMatchObject({
      id: 'imessage:reply-gap-teammate', source: 'imessage', kind: 'teammate-reply-late',
      severity: 'warn', blocking: false,
      act: ['phm fleet teammate-latency', 'phm fleet teammate-texts'],
    });
    expect(gap!.title).toContain('Teammate');
    expect(gap!.title).toContain('2 unanswered');
    expect(gap!.title).toContain('10m');
    // `since` is the oldest unanswered inbound — when the reply debt began.
    expect(gap!.since).toBe(new Date(now - 10 * 60_000).toISOString());
    // The two texts still list as their own items beside the rollup.
    expect(inbox.items.filter(i => i.kind === 'teammate-text')).toHaveLength(2);
    expect(inbox.sources['imessage']!.pending).toBe(3);
  });

  it('never lists a reply-gap rollup for ok or unproven verdicts', async () => {
    const gap = (over: Partial<TeammateReplyGap>): TeammateReplyGap => ({
      teammate: 'Teammate', lastInboundAt: now - 60_000, lastOutboundAt: null,
      unansweredCount: 1, oldestUnansweredMs: 60_000, state: 'ok', ...over,
    });
    const inbox = await read({
      readTexts: () => ({ sourceState: 'healthy', texts: [] }),
      readReplyGap: () => [
        gap({ state: 'ok' }),
        gap({ teammate: 'Teammates', unansweredCount: 0, oldestUnansweredMs: 0, state: 'unknown' }),
        gap({ state: 'late', unansweredCount: 0, oldestUnansweredMs: 0 }),
      ],
    });
    expect(inbox.items.filter(i => i.kind === 'teammate-reply-late')).toEqual([]);
  });

  it('lists only the proven-late rows an injected reply-gap read returns, slugging the teammate label', async () => {
    const gap = (over: Partial<TeammateReplyGap>): TeammateReplyGap => ({
      teammate: 'Teammate', lastInboundAt: now - 600_000, lastOutboundAt: null,
      unansweredCount: 2, oldestUnansweredMs: 600_000, state: 'late', ...over,
    });
    const inbox = await read({
      readTexts: () => ({ sourceState: 'healthy', texts: [] }),
      readReplyGap: () => [
        gap({ teammate: 'Dot A.' }),
        gap({ teammate: 'Teammate', state: 'ok' }),
        gap({ teammate: 'Ashlr', state: 'unknown', unansweredCount: 0, oldestUnansweredMs: 0 }),
      ],
    });
    const items = inbox.items.filter(i => i.kind === 'teammate-reply-late');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'imessage:reply-gap-dot-a', severity: 'warn' });
    expect(items[0]!.title).toContain('Dot A.');
  });

  it('keeps the text items when the reply-gap read throws — the rollup is additive, never fatal', async () => {
    recordTeammateText({ rowid: 63, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 60_000));
    const inbox = await read({ readReplyGap: () => { throw new Error('fake gap failure'); } });
    expect(inbox.items.filter(i => i.kind === 'teammate-text').map(i => i.id)).toEqual(['imessage:teammate-63']);
    expect(inbox.items.filter(i => i.kind === 'teammate-reply-late')).toEqual([]);
    expect(inbox.sources['imessage']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists pending drafts only, with show/approve/reject links and no body', async () => {
    const pending = await createDraft({ to: 'ops@example.com', subject: 'fake subject', body: 'fake body must not appear', source: 'outbox/fake.eml' }, runsDir);
    const decided = await createDraft({ to: 'other@example.com', subject: 'fake other', body: 'fake body', source: 'outbox/other.eml' }, runsDir);
    const { approveDraft } = await import('../src/core/cos/drafts.js');
    await approveDraft(decided.id, { runsDir });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'drafts');
    expect(items.map(i => i.id)).toEqual([`drafts:${pending.id}`]);
    expect(items[0]).toMatchObject({
      kind: 'draft-approval', severity: 'info', blocking: true, priority: 'now',
      title: 'Approve outbound email to ops@example.com',
      detail: 'fake subject · digest ' + pending.digest.slice(0, 12),
      act: [`phm drafts show ${pending.id}`, `phm drafts approve ${pending.id}`, `phm drafts reject ${pending.id}`],
    });
    expect(JSON.stringify(items)).not.toContain('must not appear');
  });

  it('lists pending comms-agent reply drafts once, deduped against cos mirrors and sent records', async () => {
    const commsDraft = (id: string, over: Partial<CommsDraft> = {}): CommsDraft => ({
      id, status: 'pending', transport: 'imessage', recipient: '+1555fake',
      subject: 'imessage reply', body: 'fake reply body', messageId: 'msg-1',
      createdAt: new Date(now - 60_000).toISOString(), ...over,
    });
    await appendCommsDraft(runsDir, commsDraft('c-aaa'));
    await appendCommsDraft(runsDir, commsDraft('c-bbb', { transport: 'email', recipient: 'ops@example.com', subject: 'email reply' }));
    await appendCommsDraft(runsDir, commsDraft('c-ccc', { status: 'sent', resolvedAt: new Date(now).toISOString() }));
    // The cos mirror of c-bbb — even once decided — still suppresses the
    // comms-agent record so one pending reply is one item.
    const mirror = await createDraft({ to: 'ops@example.com', subject: 'email reply', body: 'fake reply body', source: 'comms-agent:c-bbb' }, runsDir);
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'drafts');
    expect(items.map(i => i.id).sort()).toEqual([`drafts:${mirror.id}`, 'drafts:c-aaa'].sort());
    const comms = items.find(i => i.id === 'drafts:c-aaa')!;
    expect(comms).toMatchObject({
      kind: 'draft-approval', severity: 'info', blocking: true, priority: 'now',
      title: 'Comms reply draft via imessage',
      detail: 'imessage reply',
      act: ['phm comms-agent drafts'],
    });
    // The recipient can be a handle: it never reaches the item.
    expect(JSON.stringify(items)).not.toContain('+1555fake');
    expect(inbox.sources.drafts).toEqual({ state: 'healthy', pending: 2 });
  });

  it('reports the drafts source degraded when the comms-agent draft store cannot be read', async () => {
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      listCommsDrafts: async () => { throw new Error('unreadable'); },
    });
    expect(inbox.sources.drafts.state).toBe('degraded');
  });

  it('lists comms-agent inbox mail no reply draft covers, deduped against draft records', async () => {
    await writeCommsInbox(runsDir, [
      { id: 'm-1', transport: 'email', from: 'person@example.com', subject: 'fake hello', body: 'fake body one' },
      { id: 'm-2', transport: 'imessage', from: '+1555handle', subject: 'fake unclassed', body: 'fake body two' },
      { id: 'm-3', transport: 'linkedin', from: 'pw@example.com', subject: 'fake answered', body: 'fake body three' },
    ]);
    // m-1's pending draft already lists under `drafts`; m-3's sent draft means
    // the reply was delivered — both suppress their inbox row here.
    await appendCommsDraft(runsDir, { id: 'c-1', status: 'pending', transport: 'email', recipient: 'person@example.com', subject: 'Re: fake hello', body: 'fake reply', messageId: 'm-1', createdAt: new Date(now - 60_000).toISOString() });
    await appendCommsDraft(runsDir, { id: 'c-2', status: 'sent', transport: 'linkedin', recipient: 'pw@example.com', subject: 'Re: fake answered', body: 'fake reply', messageId: 'm-3', createdAt: new Date(now - 120_000).toISOString(), resolvedAt: new Date(now - 30_000).toISOString() });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'comms-mail');
    expect(items.map(i => i.id)).toEqual(['comms-mail:m-2']);
    expect(items[0]).toMatchObject({
      kind: 'comms-mail', severity: 'info', blocking: false,
      title: 'Comms mail via imessage', detail: 'fake unclassed',
      since: null, expiresAt: null,
      act: ['phm comms-agent run', 'phm comms-agent drafts'],
    });
    // The sender is a handle and the body stays private: neither reaches the item.
    expect(JSON.stringify(items)).not.toContain('+1555handle');
    expect(JSON.stringify(items)).not.toContain('fake body');
    expect(inbox.sources['comms-mail']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('surfaces the comms-mail feeder receivedAt stamp as since and windows on it', async () => {
    await writeCommsInbox(runsDir, [
      { id: 'm-old', transport: 'email', from: 'a@example.com', subject: 'fake old', body: 'fake body', receivedAt: '2026-11-01T00:00:00.000Z' },
      { id: 'm-new', transport: 'imessage', from: '+1555handle', subject: 'fake new', body: 'fake body', receivedAt: '2026-11-07T06:00:00.000Z' },
      { id: 'm-none', transport: 'email', from: 'b@example.com', subject: 'fake unstamped', body: 'fake body' },
      { id: 'm-bad', transport: 'email', from: 'c@example.com', subject: 'fake bad stamp', body: 'fake body', receivedAt: 'keep-me' },
    ]);
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'comms-mail');
    const byId = new Map(items.map(item => [item.id, item]));
    // since is the feeder's stamp verbatim when it parses as a date — the
    // same value comms-agent inbox --since/--before windows on — and null
    // when the message carries none or one that cannot be read as a time.
    expect(byId.get('comms-mail:m-old')!.since).toBe('2026-11-01T00:00:00.000Z');
    expect(byId.get('comms-mail:m-new')!.since).toBe('2026-11-07T06:00:00.000Z');
    expect(byId.get('comms-mail:m-none')!.since).toBeNull();
    expect(byId.get('comms-mail:m-bad')!.since).toBeNull();
    // The shared [since, before) window reaches comms-mail like every other
    // source: unstamped and unparseable mail proves no membership and stays
    // out under either bound rather than being counted as recent or old.
    const recent = await read({ filter: { source: 'comms-mail', since: Date.parse('2026-11-05T00:00:00.000Z') } });
    expect(recent.items.filter(i => i.source === 'comms-mail').map(i => i.id)).toEqual(['comms-mail:m-new']);
    const old = await read({ filter: { source: 'comms-mail', before: Date.parse('2026-11-05T00:00:00.000Z') } });
    expect(old.items.filter(i => i.source === 'comms-mail').map(i => i.id)).toEqual(['comms-mail:m-old']);
    const windowed = await read({ filter: { source: 'comms-mail', since: Date.parse('2026-11-01T00:00:00.000Z'), before: Date.parse('2026-11-05T00:00:00.000Z') } });
    expect(windowed.items.filter(i => i.source === 'comms-mail').map(i => i.id)).toEqual(['comms-mail:m-old']);
  });

  it('reports the comms-mail source unavailable on a malformed inbox and degraded when draft coverage cannot be read', async () => {
    mkdirSync(join(runsDir, 'comms-agent'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'comms-agent', 'inbox.json'), 'not json', { mode: 0o600 });
    const bad = await read();
    expect(bad.sources['comms-mail']).toEqual({ state: 'unavailable', pending: null });
    expect(bad.items.filter(i => i.source === 'comms-mail')).toHaveLength(0);

    // A drafts-store failure leaves coverage unproven: the message lists
    // even though a draft record names it — degraded, never suppressed on a guess.
    await writeCommsInbox(runsDir, [
      { id: 'm-9', transport: 'email', from: 'a@example.com', subject: 'fake pending', body: 'fake body' },
    ]);
    await appendCommsDraft(runsDir, { id: 'c-9', status: 'pending', transport: 'email', recipient: 'a@example.com', subject: 'Re: fake pending', body: 'fake reply', messageId: 'm-9', createdAt: new Date(now).toISOString() });
    const degraded = await read({ listCommsDrafts: async () => { throw new Error('unreadable'); } });
    expect(degraded.sources['comms-mail']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'comms-mail').map(i => i.id)).toEqual(['comms-mail:m-9']);
  });

  it('degrades the drafts and comms-mail sources when the comms-agent draft store skipped damaged rows', async () => {
    await writeCommsInbox(runsDir, [
      { id: 'm-1', transport: 'email', from: 'person@example.com', subject: 'fake hello', body: 'fake body one' },
      { id: 'm-2', transport: 'imessage', from: '+1555handle', subject: 'fake unclassed', body: 'fake body two' },
    ]);
    // One verified pending draft covering m-1 beside a torn row: both reads
    // cover verified records only, so the skipped row degrades them rather
    // than letting partial coverage pass as the complete store.
    writeFileSync(join(runsDir, 'comms-agent', 'drafts.jsonl'), `${JSON.stringify({
      id: 'c-1', status: 'pending', transport: 'email', recipient: 'person@example.com',
      subject: 'Re: fake hello', body: 'fake reply', messageId: 'm-1',
      createdAt: new Date(now - 60_000).toISOString(),
    })}\n{ torn\n`, { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources.drafts).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.sources['comms-mail']).toEqual({ state: 'degraded', pending: 1 });
    // The verified rows still list: the pending draft under drafts and the
    // uncovered mail under comms-mail.
    expect(inbox.items.filter(i => i.source === 'drafts').map(i => i.id)).toEqual(['drafts:c-1']);
    expect(inbox.items.filter(i => i.source === 'comms-mail').map(i => i.id)).toEqual(['comms-mail:m-2']);
  });
  it('lists the comms-agent standing-approvals refusal and degrades when the file cannot be read', async () => {
    // A refused gate is proven pending attention even with an empty inbox:
    // every comms-agent send refuses until the owner file is repaired, and
    // pending replies pile up drafted while passes still complete.
    const refused = await read({ readCommsApprovals: async () => ({ approvals: [], owners: [], accepted: false, reason: 'malformed' as const }) });
    const items = refused.items.filter(i => i.source === 'comms-agent');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'comms-agent:standing-approvals', kind: 'comms-approvals',
      severity: 'warn', blocking: false,
      title: 'Comms sends refused — standing-approvals file malformed',
      since: null, expiresAt: null,
      act: ['phm comms-agent status', 'phm comms-agent drafts'],
    });
    // The reason is a fixed code — file contents, approval and owner
    // handles never reach the item.
    expect(items[0]!.detail).toContain('malformed');
    expect(refused.sources['comms-agent']).toEqual({ state: 'healthy', pending: 1 });

    // An uninspectable file cannot prove the gate either way: degraded,
    // and the same kind lists one band down — sends fail closed on it
    // exactly as on a refused one.
    const unknown = await read({ readCommsApprovals: async () => { throw new Error('EACCES'); } });
    expect(unknown.sources['comms-agent']).toEqual({ state: 'degraded', pending: 1 });
    const unknownItems = unknown.items.filter(i => i.source === 'comms-agent');
    expect(unknownItems).toHaveLength(1);
    expect(unknownItems[0]).toMatchObject({ kind: 'comms-approvals', severity: 'warn' });
    expect(unknownItems[0]!.title).toContain('unreadable');
  });

  it('reports the comms-agent source healthy with no item when the standing-approvals file is trusted or absent', async () => {
    // 'missing' grants nothing by design — replies draft for the owner
    // rather than send — the configured default, not a fault.
    for (const verdict of [
      { approvals: [], owners: [], accepted: true, reason: 'ok' as const },
      { approvals: [], owners: [], accepted: true, reason: 'missing' as const },
    ]) {
      const inbox = await read({ readCommsApprovals: async () => verdict });
      expect(inbox.sources['comms-agent']).toEqual({ state: 'healthy', pending: 0 });
      expect(inbox.items.filter(i => i.source === 'comms-agent')).toHaveLength(0);
    }
  });


  it('lists live unclaimed work envelopes and hides claimed, completed, expired and non-work records', async () => {
    postWork('unclaimed', { priority: 'P1' });
    postWork('claimed'); claim('claimed');
    postWork('completed'); const done = claim('completed');
    expect(mutateBusWorkClaim({ action: 'complete', id: 'completed', token: done.token!, root: busRoot }).status).toBe('completed');
    postWork('expired', { ttl: 1, at: now - 10_000 });
    postWork('note', { kind: 'note' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus:unclaimed']);
    expect(items[0]).toMatchObject({
      kind: 'bus-work', severity: 'warn', priority: 'today',
      title: 'fake work unclaimed',
      act: ['phm fleet bus-claim acquire --id unclaimed --owner <label> --lease-ms 600000'],
    });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
    // The inspection view never leaks fencing tokens or lease internals.
    const table = inspectBusWorkClaims(busRoot);
    expect(table.source).toBe('available');
    expect(table.claims).toHaveLength(2);
    expect(table.claims.every(c => !('token' in c) && !('leaseMs' in c) && !('ttl' in c))).toBe(true);
  });

  it('lists exactly the bodies the claim contract accepts: protocol tasks in, disguised work out', async () => {
    // A protocol-v1 transport task is claimable by `bus next` but carries no
    // top-level kind, so the inbox must read the same isClaimableWork contract.
    postV2Body({ protocol: { version: 1, kind: 'task' }, correlation_id: 'corr-1', payload: { note: 'fake task payload' } });
    postV2Body({ protocol: { version: 1, kind: 'task', topic: 'fleet.deploy', payload_ref: 'deploy-ref-1' },
      correlation_id: 'corr-2', payload: {} }, { to: 'fleet.deploy', priority: 'P1' });
    // A kind:'work' body whose protocol is not a task is not claimable: the
    // protocol branch of isClaimableWork decides, so it stays off the list.
    postV2Body({ kind: 'work', text: 'fake disguised work', protocol: { version: 1, kind: 'status' } });
    // A kind:'work' body with a task protocol is claimable and titles from text.
    postV2Body({ kind: 'work', text: 'fake work with task protocol', protocol: { version: 1, kind: 'task' } });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus:v2-2', 'bus:v2-1', 'bus:v2-4']);
    expect(items[0]).toMatchObject({
      kind: 'bus-work', severity: 'warn',
      title: 'protocol task fleet.deploy: deploy-ref-1',
      detail: 'from agent:peer to fleet.deploy · P1 · cursor 2',
      act: [`phm fleet bus-claim acquire --id v2-2 --owner <label> --lease-ms 600000`],
    });
    expect(items[1]).toMatchObject({ title: 'protocol task' });
    expect(items[2]).toMatchObject({ title: 'fake work with task protocol' });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 3 });
  });

  it('re-lists work whose claim lease has lapsed', async () => {
    postWork('stale'); claim('stale', 1_000);
    expect((await read()).items.filter(i => i.source === 'bus')).toHaveLength(0);
    now += 2_000;
    expect((await read()).items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:stale']);
  });

  it('hides work held by a live coordination claim on its queue key', async () => {
    postWork('coord-held'); postWork('coord-free');
    holdKey('queue:coord-held');
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:coord-free']);
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('re-lists work whose coordination lease has lapsed', async () => {
    postWork('coord-stale');
    const held = acquireCoordination({ root: busRoot, origin: 'resource', key: 'queue:coord-stale', owner: 'worker',
      leaseMs: 1_000, leaseUntil: now + 1_000, sourceId: 'test:coord-stale', now });
    expect(held.status).toBe('acquired');
    expect((await read()).items.filter(i => i.source === 'bus')).toHaveLength(0);
    now += 2_000;
    expect((await read()).items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:coord-stale']);
  });

  it('degrades the bus source when the coordination table is unreadable', async () => {
    postWork('coord-blind');
    mkdirSync(join(busRoot, 'coordination'), { recursive: true, mode: 0o700 });
    writeFileSync(join(busRoot, 'coordination', 'claims.json'), '{"version":1,"claims":{},"statuses":[]}', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources.bus.state).toBe('degraded');
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:coord-blind']);
  });

  it('skips a damaged retained row and still lists the surviving bus items', async () => {
    mkdirSync(join(busRoot, 'bus-inbox'), { recursive: true, mode: 0o700 });
    const work = (id: string) => ({ id, from: 'leader', to: 'worker', priority: 'P2',
      ttl: 48 * 3_600_000, body: { kind: 'work', text: `fake work ${id}` } });
    const rows = [
      { cursor: 1, receivedAt: now, envelope: work('survivor-a') },
      // Fails validateBusEnvelope: the tolerant scan skips and counts it
      // rather than failing the whole bus source the way the strict paged
      // read did.
      { cursor: 2, receivedAt: now, envelope: { id: 'damaged' } },
      { cursor: 3, receivedAt: now, envelope: work('survivor-b') },
    ];
    writeFileSync(join(busRoot, 'bus-inbox', 'messages.json'),
      JSON.stringify({ version: 2, highWater: 3, rows }), { mode: 0o600 });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id).sort())
      .toEqual(['bus:survivor-a', 'bus:survivor-b']);
    expect(inbox.sources.bus).toEqual({ state: 'degraded', pending: 2 });
  });
});

describe('readUnifiedInbox iMessage patch transfers', () => {
  const patchesDir = (): string => join(runsDir, 'imessage', 'patches');
  const writeReceipt = (name: string, body: string): void => {
    mkdirSync(patchesDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(patchesDir(), name), body, { mode: 0o600 });
  };
  const receiptJson = (id: string, outcome: string, over: Record<string, unknown> = {}): string => JSON.stringify({
    v: 1, id, outcome, rowids: [7, 8, 9],
    senderId: 'imessage:0123456789abcdef',
    completedAt: new Date(now - 60 * 60_000).toISOString(),
    ...over,
  });

  it('lists fresh expired and rejected receipts as warn patch-transfer-failed items', async () => {
    writeReceipt('fix-auth.receipt.json', receiptJson('fix-auth', 'expired', {
      reason: 'expired', sha256: 'a'.repeat(64), parts: 12,
      completedAt: new Date(now - 2 * 3_600_000).toISOString(),
    }));
    writeReceipt('bad-hash.receipt.json', receiptJson('bad-hash', 'rejected', {
      reason: 'hash-mismatch', sha256: 'b'.repeat(64), parts: 4,
      completedAt: new Date(now - 3_600_000).toISOString(),
    }));
    const inbox = await read();
    expect(inbox.sources['imessage-patches']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'imessage-patches');
    expect(items).toHaveLength(2);
    const expired = items.find(i => i.id === 'imessage-patches:fix-auth')!;
    expect(expired).toMatchObject({
      kind: 'patch-transfer-failed', severity: 'warn', blocking: false,
      title: 'iMessage patch transfer fix-auth expired',
      since: new Date(now - 2 * 3_600_000).toISOString(),
      expiresAt: new Date(now - 2 * 3_600_000 + 7 * 24 * 3_600_000).toISOString(),
      act: ['phm fleet teammate-texts', 'phm comms inbox --source imessage-patches --json'],
    });
    expect(expired.detail).toContain('imessage:0123456789abcdef');
    expect(expired.detail).toContain('expired before completion');
    expect(expired.detail).toContain('declared 12 part(s)');
    expect(expired.detail).toContain(`sha256 ${'a'.repeat(16)}`);
    expect(expired.jobIds).toBeUndefined();
    const rejected = items.find(i => i.id === 'imessage-patches:bad-hash')!;
    expect(rejected.title).toBe('iMessage patch transfer bad-hash rejected');
    expect(rejected.detail).toContain('rejected (hash-mismatch)');
  });

  it('never lists verified receipts — the bus announcement covers them — nor failures past the freshness window', async () => {
    writeReceipt('good-patch.receipt.json', receiptJson('good-patch', 'verified', {
      sha256: 'c'.repeat(64), parts: 3, bytes: 128,
    }));
    writeReceipt('ancient.receipt.json', receiptJson('ancient', 'expired', {
      completedAt: new Date(now - 8 * 24 * 3_600_000).toISOString(),
    }));
    const inbox = await read();
    expect(inbox.sources['imessage-patches']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'imessage-patches')).toHaveLength(0);
  });

  it('reports degraded on a partially readable receipt set and still lists what verified', async () => {
    writeReceipt('fix-auth.receipt.json', receiptJson('fix-auth', 'expired'));
    writeReceipt('corrupt.receipt.json', '{not json');
    const inbox = await read();
    expect(inbox.sources['imessage-patches']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'imessage-patches').map(i => i.id))
      .toEqual(['imessage-patches:fix-auth']);
  });

  it('degrades when the bounded scan window is full — older receipts may sit unobserved', async () => {
    const receipts: PatchReceipt[] = Array.from({ length: PATCH_RECEIPT_SCAN_MAX }, (_, i): PatchReceipt => ({
      v: 1, id: `scan-${String(i).padStart(3, '0')}`, outcome: 'verified',
      rowids: [i + 1], senderId: 'imessage:0123456789abcdef',
      completedAt: new Date(now - (i + 1) * 60_000).toISOString(),
      sha256: 'd'.repeat(64), parts: 1, bytes: 10,
    }));
    const inbox = await read({
      readPatchReceipts: () => ({ state: 'healthy' as const, receipts }),
    });
    expect(inbox.sources['imessage-patches']).toEqual({ state: 'degraded', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'imessage-patches')).toHaveLength(0);
  });

  it('reports unavailable — never an empty list — when the receipt read throws', async () => {
    const inbox = await read({
      readPatchReceipts: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['imessage-patches']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'imessage-patches')).toHaveLength(0);
  });

  it('filters by source and kind like every other source', async () => {
    writeReceipt('fix-auth.receipt.json', receiptJson('fix-auth', 'expired'));
    const bySource = await read({ filter: { source: 'imessage-patches' } });
    expect(bySource.items.map(i => i.id)).toEqual(['imessage-patches:fix-auth']);
    const byKind = await read({ filter: { kind: 'patch-transfer-failed' } });
    expect(byKind.items.map(i => i.id)).toEqual(['imessage-patches:fix-auth']);
    const noMatch = await read({ filter: { kind: 'teammate-task' } });
    expect(noMatch.items.filter(i => i.source === 'imessage-patches')).toHaveLength(0);
  });
});

describe('readUnifiedInbox teammate findings', () => {
  const findingsDir = (): string => join(runsDir, 'imessage');
  const writeWatermark = (lastRowid: number, over: Record<string, unknown> = {}): void => {
    mkdirSync(findingsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(findingsDir(), 'findings-bridge.json'), JSON.stringify({
      v: 1, lastRowid, announcedPatchIds: [], at: new Date(now - 60_000).toISOString(), ...over,
    }), { mode: 0o600 });
  };
  const writeReceipt = (name: string, body: string): void => {
    const dir = join(findingsDir(), 'patches');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, name), body, { mode: 0o600 });
  };
  const receiptJson = (id: string, over: Record<string, unknown> = {}): string => JSON.stringify({
    v: 1, id, outcome: 'verified', rowids: [7],
    senderId: 'imessage:0123456789abcdef',
    completedAt: new Date(now - 3_600_000).toISOString(),
    sha256: 'e'.repeat(64), parts: 2, bytes: 64,
    ...over,
  });
  const findingsRead = (over: Partial<FindingsBridgePendingRead> = {}): FindingsBridgePendingRead => ({
    state: 'ok', lastRowid: 0, watermarkAt: new Date(now - 60_000).toISOString(),
    owed: [], owedPatches: [], inboxState: 'healthy', receiptsState: 'missing',
    receiptsFull: false, windowed: false, coverageGap: false, ...over,
  });
  const realRead = { readFindingsBridge: readFindingsBridgePending };

  it('lists rows past the watermark as info teammate-finding-owed items through the real read', async () => {
    recordTeammateText({ rowid: 70, handle: '+1555fake', text: 'gate is red on lane work' }, runsDir, new Date(now - 30 * 60_000));
    recordTeammateText({ rowid: 71, handle: '+1555fake', text: 'PATCH-BEGIN fake transfer' }, runsDir, new Date(now - 20 * 60_000));
    recordTeammateText({ rowid: 72, handle: '+1555fake', text: 'ancient finding' }, runsDir, new Date(now - 8 * 24 * 3_600_000));
    writeWatermark(69);
    // An answered text still owes the bus mirror — the findings bridge covers
    // every durable row, so this item is the only surface that still lists it.
    markTeammateTextsAnswered([70], runsDir, new Date(now));
    const inbox = await read(realRead);
    expect(inbox.sources['teammate-findings']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'teammate-findings');
    expect(items.map(i => i.id)).toEqual(['teammate-findings:teammate-70']);
    const item = items[0]!;
    expect(item).toMatchObject({
      kind: 'teammate-finding-owed', severity: 'info', blocking: false,
      title: 'gate is red on lane work',
      since: new Date(now - 30 * 60_000).toISOString(),
      expiresAt: new Date(now - 30 * 60_000 + 7 * 24 * 3_600_000).toISOString(),
      act: ['phm imessage poll --apply --json', 'phm comms inbox --source teammate-findings --json'],
    });
    expect(item.detail).toContain('posts to teammate.findings as imessage-teammate-70');
  });

  it('lists verified patch receipts the announced ring does not cover', async () => {
    writeReceipt('good-patch.receipt.json', receiptJson('good-patch'));
    writeReceipt('announced.receipt.json', receiptJson('announced'));
    writeReceipt('failed.receipt.json', receiptJson('failed', { outcome: 'rejected', reason: 'hash-mismatch' }));
    writeWatermark(0, { announcedPatchIds: ['announced'] });
    const inbox = await read(realRead);
    expect(inbox.sources['teammate-findings']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'teammate-findings:patch-good-patch')!;
    expect(item).toMatchObject({
      kind: 'teammate-patch-owed', severity: 'info', blocking: false,
      since: new Date(now - 3_600_000).toISOString(),
      expiresAt: new Date(now - 3_600_000 + 7 * 24 * 3_600_000).toISOString(),
    });
    expect(item.title).toContain('good-patch');
    expect(item.detail).toContain('imessage-patch-good-patch');
    // The rejected receipt belongs to imessage-patches, never this source.
    expect(inbox.items.filter(i => i.source === 'teammate-findings').map(i => i.id))
      .toEqual(['teammate-findings:patch-good-patch']);
  });

  it('reports the corrupt watermark as one warn item and a degraded source', async () => {
    mkdirSync(findingsDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(findingsDir(), 'findings-bridge.json'), '{corrupt', { mode: 0o600 });
    recordTeammateText({ rowid: 70, handle: '+1555fake', text: 'still owed but unprovable' }, runsDir, new Date(now - 60_000));
    const inbox = await read(realRead);
    expect(inbox.sources['teammate-findings']).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.id === 'teammate-findings:bridge-watermark')!;
    expect(item).toMatchObject({
      kind: 'teammate-findings-unreadable', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
      act: ['phm imessage poll --apply --json', 'phm comms inbox --source teammate-findings --json'],
    });
    expect(item.detail).toContain('findings-bridge.json');
  });

  it('builds items from an injected read and reports unavailable honestly', async () => {
    const inbox = await read({ readFindingsBridge: () => findingsRead({
      owed: [{ rowid: 5, senderId: 'imessage:0123456789abcdef', at: new Date(now - 60_000).toISOString(), text: 'fake owed finding' }],
      owedPatches: [{ id: 'p-1', senderId: 'imessage:0123456789abcdef', completedAt: new Date(now - 3_600_000).toISOString(), sha256: 'f'.repeat(64), parts: 3 }],
    }) });
    expect(inbox.sources['teammate-findings']).toEqual({ state: 'healthy', pending: 2 });
    expect(inbox.items.filter(i => i.source === 'teammate-findings').map(i => i.id).sort())
      .toEqual(['teammate-findings:patch-p-1', 'teammate-findings:teammate-5']);

    const throwing = await read({ readFindingsBridge: () => { throw new Error('boom'); } });
    expect(throwing.sources['teammate-findings']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'teammate-findings')).toHaveLength(0);
    const unavailable = await read({ readFindingsBridge: () => findingsRead({ state: 'unavailable', lastRowid: null, watermarkAt: null }) });
    expect(unavailable.sources['teammate-findings']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'teammate-findings')).toHaveLength(0);
  });

  it('degrades on any partial leg — degraded reads, full windows and the coverage gap', async () => {
    for (const over of [
      { inboxState: 'degraded' as const },
      { receiptsState: 'degraded' as const },
      { receiptsState: 'healthy' as const, receiptsFull: true },
      { coverageGap: true },
    ]) {
      const inbox = await read({ readFindingsBridge: () => findingsRead(over) });
      expect(inbox.sources['teammate-findings']).toEqual({ state: 'degraded', pending: 0 });
      expect(inbox.items.filter(i => i.source === 'teammate-findings')).toHaveLength(0);
    }
    const missing = await read({ readFindingsBridge: () => findingsRead({ inboxState: 'missing', receiptsState: 'missing' }) });
    expect(missing.sources['teammate-findings']).toEqual({ state: 'missing', pending: 0 });
  });

  it('filters by source and kind like every other source', async () => {
    recordTeammateText({ rowid: 70, handle: '+1555fake', text: 'fake owed finding' }, runsDir, new Date(now - 60_000));
    writeWatermark(0);
    const bySource = await read({ ...realRead, filter: { source: 'teammate-findings' } });
    expect(bySource.items.map(i => i.id)).toEqual(['teammate-findings:teammate-70']);
    const byKind = await read({ ...realRead, filter: { kind: 'teammate-finding-owed' } });
    expect(byKind.items.map(i => i.id)).toEqual(['teammate-findings:teammate-70']);
    const noMatch = await read({ ...realRead, filter: { kind: 'patch-transfer-failed' } });
    expect(noMatch.items.filter(i => i.source === 'teammate-findings')).toHaveLength(0);
  });
});

describe('v2 work-feed jobs in the bus source', () => {
  it('lists open feed jobs with real titles, priorities and claim acts', async () => {
    postJob('RQ-OPEN', { title: 'fake open job', priority: 'P1', claimKeys: ['queue:RQ-OPEN', 'path:ashlrai/phantom:docs/**'] });
    postJob('RQ-DONE'); postStatus('RQ-DONE', 'done');
    // A live hold keeps the running job in progress, not stalled.
    postJob('RQ-RUN'); postStatus('RQ-RUN', 'running'); holdKey('queue:RQ-RUN');
    postJob('RQ-RESCHED'); postStatus('RQ-RESCHED', 'rescheduled');
    const emptyPost = postJob('RQ-EMPTY', { claimKeys: [] });
    postV2Body({ kind: 'work.post', jobId: 'RQ-OLD', title: 'fake old job', provider: 'codex-cmp',
      repo: 'ashlrai/phantom', claimKeys: ['queue:RQ-OLD'] }, { ttl: 1, at: now - 10_000 });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-EMPTY', 'bus-feed:RQ-OPEN', 'bus-feed:RQ-RESCHED']);
    const open = items.find(i => i.id === 'bus-feed:RQ-OPEN')!;
    expect(open).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake open job',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · queued · 0/2 claim keys held',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: ['phm agents bus claim acquire --key queue:RQ-OPEN --owner <label> --lease-ms 600000',
        'phm agents bus work feed --claims'],
    });
    expect(items.find(i => i.id === 'bus-feed:RQ-RESCHED')!.detail).toContain('rescheduled');
    // A queued job with no claim keys lists too: `work claim` refuses it
    // `no-claim-keys`, so it is unclaimable work needing a decision — the
    // announcement's own post handle, never a claim act.
    const empty = items.find(i => i.id === 'bus-feed:RQ-EMPTY')!;
    expect(empty).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake job RQ-EMPTY',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · queued · declares no claim keys; nothing can claim it',
      act: [`phm agents bus show ${emptyPost}`, 'phm agents bus work feed --job RQ-EMPTY --claims'],
    });
    expect(empty.act.join(' ')).not.toContain('claim acquire');
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 3 });
  });

  it('filters pending items by claim-key overlap on the jobs they cite', async () => {
    postJob('RQ-KEY-A', { claimKeys: ['queue:RQ-KEY-A', 'path:ashlrai/phantom:src/**'] });
    postJob('RQ-KEY-B', { claimKeys: ['queue:RQ-KEY-B', 'repo:other/repo'] });
    // A job declaring no claim keys can never prove scope — it stays out of
    // every --key match even though its item cites the job id.
    postJob('RQ-KEY-NONE', { claimKeys: [] });
    // A queue: query keeps only the item citing the job whose declared keys overlap it.
    const byQueue = await read({ filter: { key: 'queue:RQ-KEY-A' } });
    expect(byQueue.items.map(i => i.id)).toEqual(['bus-feed:RQ-KEY-A']);
    expect(byQueue.filter).toEqual({ key: 'queue:RQ-KEY-A' });
    // A path: query matches the declared path key; the other repo's job stays out.
    const byPath = await read({ filter: { key: 'path:ashlrai/phantom:src/core/**' } });
    expect(byPath.items.map(i => i.id)).toEqual(['bus-feed:RQ-KEY-A']);
    // A repo: query matches every item citing a job declaring scope inside
    // that repo — the path key counts — while the keyless job never matches.
    const byRepo = await read({ filter: { key: 'repo:ashlrai/phantom' } });
    expect(byRepo.items.map(i => i.id)).toEqual(['bus-feed:RQ-KEY-A']);
    const byOtherRepo = await read({ filter: { key: 'repo:other/repo' } });
    expect(byOtherRepo.items.map(i => i.id)).toEqual(['bus-feed:RQ-KEY-B']);
    // --key composes with --job conjunctively: the cited job must satisfy both.
    const both = await read({ filter: { key: 'repo:ashlrai/phantom', job: 'RQ-KEY-B' } });
    expect(both.items).toEqual([]);
    const either = await read({ filter: { key: 'repo:ashlrai/phantom', job: 'RQ-KEY-A' } });
    expect(either.items.map(i => i.id)).toEqual(['bus-feed:RQ-KEY-A']);
  });

  it('filters pending items by the repo their cited jobs were announced for', async () => {
    postJob('RQ-REPO-A');
    // A job announced for another repo — post the body directly so the
    // feed projects it under that repo's job.repo scope.
    postV2Body({ kind: 'work.post', jobId: 'RQ-REPO-B', title: 'fake other-repo job',
      provider: 'codex-cmp', repo: 'other/repo', claimKeys: ['queue:RQ-REPO-B'] });
    // --repo keeps only items citing a feed job announced for that repo.
    const byRepo = await read({ filter: { repo: 'ashlrai/phantom' } });
    expect(byRepo.items.map(i => i.id)).toEqual(['bus-feed:RQ-REPO-A']);
    expect(byRepo.filter).toEqual({ repo: 'ashlrai/phantom' });
    const byOtherRepo = await read({ filter: { repo: 'other/repo' } });
    expect(byOtherRepo.items.map(i => i.id)).toEqual(['bus-feed:RQ-REPO-B']);
    // An unknown repo is a verified-empty page — never an error, never a
    // widened view.
    const unknownRepo = await read({ filter: { repo: 'nobody/nothing' } });
    expect(unknownRepo.items).toEqual([]);
    expect(unknownRepo.filter).toEqual({ repo: 'nobody/nothing' });
    // --repo composes with --job conjunctively: the cited job must satisfy both.
    const both = await read({ filter: { repo: 'ashlrai/phantom', job: 'RQ-REPO-B' } });
    expect(both.items).toEqual([]);
    const either = await read({ filter: { repo: 'ashlrai/phantom', job: 'RQ-REPO-A' } });
    expect(either.items.map(i => i.id)).toEqual(['bus-feed:RQ-REPO-A']);
    // And with --key: the job must sit in the repo AND declare an
    // overlapping claim key.
    const repoAndKey = await read({ filter: { repo: 'ashlrai/phantom', key: 'repo:other/repo' } });
    expect(repoAndKey.items).toEqual([]);
  });

  it('carries the newest status detail into the feed item detail', async () => {
    postJob('RQ-WHY');
    postV2Body({ kind: 'work.status', jobId: 'RQ-WHY', status: 'rescheduled',
      detail: 'waiting on fake upstream' }, { from: 'agent:peer' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-WHY')!;
    expect(item.detail).toContain('rescheduled — waiting on fake upstream');
    // A newer status without detail clears it from the item too.
    postV2Body({ kind: 'work.status', jobId: 'RQ-WHY', status: 'queued' }, { from: 'agent:peer' });
    const cleared = await read();
    expect(cleared.items.find(i => i.id === 'bus-feed:RQ-WHY')!.detail)
      .not.toContain('waiting on fake upstream');
  });

  it('hides fully held jobs and reports partial holds honestly', async () => {
    postJob('RQ-HELD'); holdKey('queue:RQ-HELD');
    postJob('RQ-PART', { claimKeys: ['queue:RQ-PART', 'path:ashlrai/phantom:src/**'] });
    holdKey('queue:RQ-PART');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-PART']);
    expect(items[0]!.detail).toContain('1/2 claim keys held');
    expect(items[0]!.act[0]).toBe('phm agents bus claim acquire --key path:ashlrai/phantom:src/** --owner <label> --lease-ms 600000');
  });

  it('lists a refused feed as pending work naming the blamed receipt', async () => {
    postJob('RQ-POISON');
    const poisonId = postV2Body({ kind: 'work.status', jobId: 'RQ-POISON', status: 'done' }, { from: 'agent:other' });
    const inbox = await read();
    expect(inbox.sources.bus).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.id === 'bus-feed-refused')!;
    expect(item).toMatchObject({
      source: 'bus', kind: 'bus-work', severity: 'high', blocking: false,
      title: 'work feed refused: owner-mismatch',
      detail: `every announced job is hidden and work verbs refuse until the receipt expires · receipt ${poisonId}`,
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [`phm agents bus show ${poisonId}`, 'phm agents bus work feed'],
    });
    // The refused feed still hides every job — no feed items list beside it.
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
  });

  it('lists a receipt-less refusal with unknown times and no show link', async () => {
    postWork('legacy-ok', { priority: 'P1' });
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readFeed: () => ({ status: 'refused', reason: 'invalid-receipts', receipts: 2, skipped: 0,
        asOf: new Date(now).toISOString() }),
    });
    expect(inbox.sources.bus.state).toBe('degraded');
    const item = inbox.items.find(i => i.id === 'bus-feed-refused')!;
    expect(item).toMatchObject({
      kind: 'bus-work', severity: 'high',
      title: 'work feed refused: invalid-receipts',
      since: null, expiresAt: null,
      act: ['phm agents bus work feed'],
    });
    expect(item.detail).toBe('every announced job is hidden and work verbs refuse until the receipt expires');
    // Legacy claimable work still lists beside the refusal item.
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id).sort())
      .toEqual(['bus-feed-refused', 'bus:legacy-ok']);
  });

  it('degrades the bus source on a refused feed while legacy items still list', async () => {
    postWork('legacy-ok', { priority: 'P1' });
    postJob('RQ-POISON'); postStatus('RQ-POISON', 'done', 'agent:other');
    const inbox = await read();
    expect(inbox.sources.bus.state).toBe('degraded');
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id))
      .toEqual(['bus-feed-refused', 'bus:legacy-ok']);
  });

  it('degrades rather than guessing when a post cannot resolve a provider', async () => {
    postV2Body({ kind: 'work.post', jobId: 'RQ-NOPROV', title: 'fake', repo: 'ashlrai/phantom', claimKeys: ['queue:RQ-NOPROV'] });
    const inbox = await read();
    expect(inbox.sources.bus).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.id === 'bus-feed-refused')!;
    expect(item.title).toBe('work feed refused: missing-provider');
    expect(item.act[0]).toMatch(/^phm agents bus show v2-\d+$/);
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
  });

  it('lists feed candidates as degraded when the coordination table is unreadable', async () => {
    postJob('RQ-BLIND');
    mkdirSync(join(busRoot, 'coordination'), { recursive: true, mode: 0o700 });
    writeFileSync(join(busRoot, 'coordination', 'claims.json'), '{"version":1,"claims":{},"statuses":[]}', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources.bus.state).toBe('degraded');
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-BLIND')!;
    expect(item.detail).toContain('claim holds unknown');
    expect(item.act[0]).toBe('phm agents bus claim acquire --key queue:RQ-BLIND --owner <label> --lease-ms 600000');
  });
});

describe('stuck work-feed jobs in the bus source', () => {
  it('lists blocked and failed jobs with the status report deep link, not a claim act', async () => {
    postJob('RQ-STUCK', { title: 'fake stuck job' });
    const blockedId = postV2Body({ kind: 'work.status', jobId: 'RQ-STUCK', status: 'blocked',
      detail: 'fake waiting on security review' });
    postJob('RQ-BROKEN', { title: 'fake broken job' });
    const failedId = postV2Body({ kind: 'work.status', jobId: 'RQ-BROKEN', status: 'failed' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-BROKEN', 'bus-feed:RQ-STUCK']);
    const stuck = items.find(i => i.id === 'bus-feed:RQ-STUCK')!;
    expect(stuck).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake stuck job',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · blocked — fake waiting on security review',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [`phm agents bus show ${blockedId}`, 'phm agents bus work feed --job RQ-STUCK --claims'],
    });
    const broken = items.find(i => i.id === 'bus-feed:RQ-BROKEN')!;
    expect(broken).toMatchObject({
      severity: 'high', title: 'fake broken job',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · failed',
      act: [`phm agents bus show ${failedId}`, 'phm agents bus work feed --job RQ-BROKEN --claims'],
    });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 2 });
  });

  it('hides jobs whose newest status is not stuck and still lists claimable work beside them', async () => {
    postJob('RQ-QUEUED');
    postJob('RQ-DONE2'); postStatus('RQ-DONE2', 'done');
    // Live holds keep the in-progress jobs off the stalled list too.
    postJob('RQ-RUN2'); postStatus('RQ-RUN2', 'running'); holdKey('queue:RQ-RUN2');
    postJob('RQ-IDLE'); postStatus('RQ-IDLE', 'idle'); holdKey('queue:RQ-IDLE');
    postJob('RQ-TERM'); postStatus('RQ-TERM', 'terminated');
    postJob('RQ-REVIVED'); postV2Body({ kind: 'work.status', jobId: 'RQ-REVIVED', status: 'blocked' });
    postStatus('RQ-REVIVED', 'done');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-QUEUED']);
    expect(items[0]!.detail).toContain('queued');
    expect(items[0]!.act[0]).toContain('claim acquire');
  });

  it('lists a stuck job with no claim keys and cites the newest status report', async () => {
    postJob('RQ-NOKEYS', { claimKeys: [] });
    postV2Body({ kind: 'work.status', jobId: 'RQ-NOKEYS', status: 'blocked', detail: 'fake first reason' });
    const newestId = postV2Body({ kind: 'work.status', jobId: 'RQ-NOKEYS', status: 'blocked', detail: 'fake newest reason' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-NOKEYS')!;
    expect(item).toMatchObject({ severity: 'warn', title: 'fake job RQ-NOKEYS' });
    expect(item.detail).toContain('blocked — fake newest reason');
    expect(item.detail).not.toContain('first reason');
    expect(item.act).toEqual([`phm agents bus show ${newestId}`, 'phm agents bus work feed --job RQ-NOKEYS --claims']);
  });

  it('scrubs secret-shaped status detail before it reaches the item', async () => {
    postJob('RQ-SECRET');
    postV2Body({ kind: 'work.status', jobId: 'RQ-SECRET', status: 'failed',
      detail: 'token sk-abcdefghijklmnop leaked' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-SECRET')!;
    expect(item.detail).toContain('failed — token [REDACTED] leaked');
    expect(item.detail).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('unclaimable work-feed jobs in the bus source', () => {
  it('lists a rescheduled zero-key job with its status detail and no claim act', async () => {
    const post = postJob('RQ-NOCLAIM', { claimKeys: [] });
    postV2Body({ kind: 'work.status', jobId: 'RQ-NOCLAIM', status: 'rescheduled',
      detail: 'fake waiting on review' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-NOCLAIM')!;
    expect(item).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake job RQ-NOCLAIM',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · rescheduled — fake waiting on review · declares no claim keys; nothing can claim it',
      act: [`phm agents bus show ${post}`, 'phm agents bus work feed --job RQ-NOCLAIM --claims'],
    });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('ranks a P0 unclaimable announcement high and keeps claimable work beside it', async () => {
    postJob('RQ-P0EMPTY', { claimKeys: [], priority: 'P0' });
    postJob('RQ-FINE');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-FINE', 'bus-feed:RQ-P0EMPTY']);
    expect(items.find(i => i.id === 'bus-feed:RQ-P0EMPTY')!.severity).toBe('high');
    expect(items.find(i => i.id === 'bus-feed:RQ-FINE')!.act[0]).toContain('claim acquire');
  });

  it('still hides open jobs in non-open statuses even with no claim keys', async () => {
    postJob('RQ-RUNEMPTY', { claimKeys: [] });
    postStatus('RQ-RUNEMPTY', 'running');
    postJob('RQ-IDLEMPTY', { claimKeys: [] });
    postStatus('RQ-IDLEMPTY', 'idle');
    const inbox = await read();
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
  });
});

describe('stalled work-feed jobs in the bus source', () => {
  it('lists a running job whose declared keys provably lost every live hold', async () => {
    postJob('RQ-STALL', { title: 'fake stalled job' });
    const statusId = postV2Body({ kind: 'work.status', jobId: 'RQ-STALL', status: 'running',
      detail: 'fake worker went quiet' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-STALL']);
    expect(items[0]).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake stalled job',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · running — fake worker went quiet · no live claim on its declared keys; only the announcer can move it',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [`phm agents bus show ${statusId}`, 'phm agents bus work feed --job RQ-STALL --claims'],
    });
    // A stalled job is not claimable work: no claim act is offered.
    expect(items[0]!.act.join(' ')).not.toContain('claim acquire');
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('ranks a P0 stalled announcement high and keeps an idle one warn beside claimable work', async () => {
    postJob('RQ-IDLEP0', { priority: 'P0' });
    postStatus('RQ-IDLEP0', 'idle');
    postJob('RQ-RUNP2');
    postStatus('RQ-RUNP2', 'running');
    postJob('RQ-OPEN2');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-IDLEP0', 'bus-feed:RQ-OPEN2', 'bus-feed:RQ-RUNP2']);
    expect(items.find(i => i.id === 'bus-feed:RQ-IDLEP0')!.severity).toBe('high');
    expect(items.find(i => i.id === 'bus-feed:RQ-RUNP2')!.severity).toBe('warn');
    expect(items.find(i => i.id === 'bus-feed:RQ-RUNP2')!.detail).toContain('running');
    expect(items.find(i => i.id === 'bus-feed:RQ-OPEN2')!.act[0]).toContain('claim acquire');
  });

  it('hides in-progress jobs while any declared key keeps a live hold', async () => {
    postJob('RQ-HELDSTUDY'); postStatus('RQ-HELDSTUDY', 'running'); holdKey('queue:RQ-HELDSTUDY');
    postJob('RQ-PARTSTUDY', { claimKeys: ['queue:RQ-PARTSTUDY', 'path:ashlrai/phantom:src/**'] });
    postStatus('RQ-PARTSTUDY', 'idle'); holdKey('queue:RQ-PARTSTUDY');
    const inbox = await read();
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 0 });
  });

  it('lists a job as stalled only once its last hold lapses', async () => {
    postJob('RQ-LAPSE'); postStatus('RQ-LAPSE', 'running');
    holdKey('queue:RQ-LAPSE');
    expect((await read()).items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
    now += 700_000;
    const items = (await read()).items.filter(i => i.id.startsWith('bus-feed:'));
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-LAPSE']);
    expect(items[0]!.detail).toContain('no live claim on its declared keys');
  });

  it('keeps unproven stalls hidden when the coordination table is unreadable', async () => {
    postJob('RQ-BLINDSTALL'); postStatus('RQ-BLINDSTALL', 'running');
    mkdirSync(join(busRoot, 'coordination'), { recursive: true, mode: 0o700 });
    writeFileSync(join(busRoot, 'coordination', 'claims.json'), '{"version":1,"claims":{},"statuses":[]}', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
    expect(inbox.sources.bus.state).toBe('degraded');
  });

  it('keeps queued candidates visible when hold coverage is absent or truncated', async () => {
    postJob('RQ-CANDIDATE');
    for (const claims of [undefined, { source: 'available' as const, truncated: true, holds: [{
      jobId: 'RQ-CANDIDATE', claimKey: 'queue:RQ-CANDIDATE', owner: 'fake-holder',
      leaseUntil: now + 60_000, origin: 'resource' as const, sourceId: 'fake-hold',
    }] }]) {
      const inbox = await read({ readFeed: () => ({
        status: 'ok', receipts: 1, skipped: 0, asOf: new Date(now).toISOString(), claims,
        jobs: [{ id: 'RQ-CANDIDATE', title: 'fake candidate', owner: 'agent:peer', to: 'leaders',
          provider: 'codex-cmp', repo: 'ashlrai/phantom', status: 'queued', updatedAt: now,
          claimKeys: ['queue:RQ-CANDIDATE'], postId: 'v2-1', statusId: null }],
      }) });
      expect(inbox.sources.bus).toEqual({ state: 'degraded', pending: 1 });
      expect(inbox.items.find(i => i.id === 'bus-feed:RQ-CANDIDATE')?.detail).toContain('claim holds unknown');
    }
  });

  it('keeps stalls hidden under truncated hold coverage', async () => {
    // The bus store must be readable for the feed section to run at all.
    postJob('RQ-TRUNC'); postStatus('RQ-TRUNC', 'running');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readFeed: () => ({
        status: 'ok', receipts: 2, skipped: 0, asOf: new Date(now).toISOString(),
        jobs: [{
          id: 'RQ-TRUNC', owner: 'agent:peer', to: 'leaders', provider: 'codex-cmp',
          repo: 'ashlrai/phantom', title: 'fake stalled job', claimKeys: ['queue:RQ-TRUNC'],
          status: 'running', updatedAt: now, postId: 'v2-1', statusId: 'v2-2',
        }],
        claims: { source: 'available', holds: [], truncated: true },
      }),
    });
    expect(inbox.items.filter(i => i.id.startsWith('bus-feed:'))).toHaveLength(0);
    expect(inbox.sources.bus).toEqual({ state: 'degraded', pending: 0 });
  });

  it('distinguishes a reported work.result from abandoned stalled work', async () => {
    const workResult = (jobId: string, outcome: string, reason?: string) =>
      postV2Body({ kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
        queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        outcome, ...(reason === undefined ? {} : { reason }) }, { from: 'agent:worker-9' });
    // A terminal report means the worker answered: the item cites the result
    // receipt and says the report was made, instead of reading as abandoned.
    postJob('RQ-DONE-REPORTED');
    const doneStatus = postV2Body({ kind: 'work.status', jobId: 'RQ-DONE-REPORTED', status: 'running' });
    const doneResult = workResult('RQ-DONE-REPORTED', 'complete', 'paths-not-allowed');
    // An in-flight report means the dispatch pipeline still owns the outcome:
    // the job hides like a held one would.
    postJob('RQ-INFLIGHT'); postStatus('RQ-INFLIGHT', 'running');
    workResult('RQ-INFLIGHT', 'admitted');
    // A failed report relabels the same way complete does.
    postJob('RQ-FAILED-REPORTED'); postStatus('RQ-FAILED-REPORTED', 'idle');
    workResult('RQ-FAILED-REPORTED', 'failed', 'repo-not-allowed');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-DONE-REPORTED', 'bus-feed:RQ-FAILED-REPORTED']);
    const done = items.find(i => i.id === 'bus-feed:RQ-DONE-REPORTED')!;
    expect(done.detail).toContain('work.result complete reported by agent:worker-9 (paths-not-allowed)');
    expect(done.detail).toContain('only the announcer can move it');
    expect(done.act).toEqual([`phm agents bus show ${doneResult}`, `phm agents bus show ${doneStatus}`,
      'phm agents bus work feed --job RQ-DONE-REPORTED --claims']);
    const failed = items.find(i => i.id === 'bus-feed:RQ-FAILED-REPORTED')!;
    expect(failed.detail).toContain('work.result failed reported by agent:worker-9 (repo-not-allowed)');
  });

  it('annotates claimable feed jobs with any reported work.result outcome', async () => {
    postJob('RQ-REPORTED-OPEN');
    postV2Body({ kind: 'work.result', jobId: 'RQ-REPORTED-OPEN', claimKey: 'queue:RQ-REPORTED-OPEN',
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', outcome: 'admitted' },
      { from: 'agent:worker-9' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-REPORTED-OPEN')!;
    // An open job still lists as claimable — the report is evidence a claimant
    // sees, never a reason to hide provably free work.
    expect(item.detail).toContain('result admitted reported by agent:worker-9');
    expect(item.act[0]).toContain('claim acquire');
  });
});

describe('reported-outcome divergence in the bus source', () => {
  const workResult = (jobId: string, outcome: string, reason?: string) =>
    postV2Body({ kind: 'work.result', jobId, claimKey: `queue:${jobId}`,
      queueId: 'peer-work-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      receiptId: 'pw-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      outcome, ...(reason === undefined ? {} : { reason }) }, { from: 'agent:worker-9' });

  it('lists an open job whose newest work.result reports a terminal outcome as reconciliation, not claimable', async () => {
    postJob('RQ-DIVERGED', { title: 'fake diverged job' });
    now += 60_000;
    const resultId = workResult('RQ-DIVERGED', 'complete');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-DIVERGED']);
    const item = items[0]!;
    expect(item).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'fake diverged job', since: new Date(now).toISOString(),
    });
    expect(item.detail).toContain('work.result complete reported by agent:worker-9');
    expect(item.detail).toContain('newer than the last status');
    expect(item.detail).toContain('only the announcer can reconcile it');
    expect(item.act).toEqual([`phm agents bus show ${resultId}`, 'phm agents bus work feed --job RQ-DIVERGED --claims']);
    // Reported-done work is not fresh claimable work: no claim act is offered.
    expect(item.act.join(' ')).not.toContain('claim acquire');
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('flags a failed report the same way and keeps a P0 announcement high', async () => {
    postJob('RQ-DIVERGED-P0', { priority: 'P0' });
    now += 60_000;
    const resultId = workResult('RQ-DIVERGED-P0', 'failed', 'repo-not-allowed');
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-DIVERGED-P0')!;
    expect(item.severity).toBe('high');
    expect(item.detail).toContain('work.result failed (repo-not-allowed) reported by agent:worker-9');
    expect(item.act[0]).toBe(`phm agents bus show ${resultId}`);
    expect(item.act.join(' ')).not.toContain('claim acquire');
  });

  it('keeps an open job claimable when the last status already reflects the report', async () => {
    // The owner saw the complete report and rescheduled the job afterwards:
    // the status move postdates the result, so nothing diverges.
    postJob('RQ-RECONCILED');
    now += 60_000;
    workResult('RQ-RECONCILED', 'complete');
    now += 60_000;
    postStatus('RQ-RECONCILED', 'rescheduled');
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'bus-feed:RQ-RECONCILED')!;
    expect(item.detail).toContain('result complete reported by agent:worker-9');
    expect(item.act[0]).toContain('claim acquire');
  });

  it('keeps in-flight reports claimable and hides a terminal-status job entirely', async () => {
    postJob('RQ-INFLIGHT-OPEN');
    now += 60_000;
    workResult('RQ-INFLIGHT-OPEN', 'admitted');
    postJob('RQ-TERMINAL', { title: 'fake done job' });
    now += 60_000;
    workResult('RQ-TERMINAL', 'complete');
    now += 60_000;
    postStatus('RQ-TERMINAL', 'done');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-INFLIGHT-OPEN']);
    expect(items[0]!.act[0]).toContain('claim acquire');
  });
});

describe('work-status registry rows in the bus source', () => {
  // The durable per-job registry `setWorkStatus` writes — one row per job id
  // holding the last accepted `work.status` — outlives the retained feed
  // receipts, so a non-terminal row whose announcement is gone still lists.
  function registryStatus(jobId: string, status: string,
    over: { claimKeys?: string[]; owner?: string; updatedAt?: number } = {}) {
    const result = setWorkStatus({ root: busRoot, jobId,
      owner: over.owner ?? 'agent:peer', provider: 'codex-cmp', repo: 'ashlrai/phantom',
      claimKeys: over.claimKeys ?? [`queue:${jobId}`], status, updatedAt: over.updatedAt ?? now });
    expect(result.status).toBe('acquired');
  }

  it('lists non-terminal registry rows whose announcement left the retained feed', async () => {
    registryStatus('RQ-REG-BLOCKED', 'blocked');
    registryStatus('RQ-REG-FAILED', 'failed');
    registryStatus('RQ-REG-OPEN', 'queued');
    registryStatus('RQ-REG-RESCHED', 'rescheduled');
    registryStatus('RQ-REG-DONE', 'done');
    registryStatus('RQ-REG-TERM', 'terminated');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([
      'bus-status:RQ-REG-BLOCKED', 'bus-status:RQ-REG-FAILED',
      'bus-status:RQ-REG-OPEN', 'bus-status:RQ-REG-RESCHED',
    ]);
    const blocked = items.find(i => i.id === 'bus-status:RQ-REG-BLOCKED')!;
    expect(blocked).toMatchObject({
      kind: 'bus-work', severity: 'warn', blocking: false,
      title: 'bus work RQ-REG-BLOCKED',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · blocked · not in the live work feed',
      since: new Date(now).toISOString(), expiresAt: null,
      jobIds: ['RQ-REG-BLOCKED'],
      act: ['phm agents bus work statuses --job RQ-REG-BLOCKED'],
    });
    expect(items.find(i => i.id === 'bus-status:RQ-REG-FAILED')!.severity).toBe('high');
    const open = items.find(i => i.id === 'bus-status:RQ-REG-OPEN')!;
    expect(open).toMatchObject({
      severity: 'info', title: 'bus work RQ-REG-OPEN',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · queued · not in the live work feed · 0/1 claim keys held',
      act: ['phm agents bus claim acquire --key queue:RQ-REG-OPEN --owner <label> --lease-ms 600000',
        'phm agents bus work statuses --job RQ-REG-OPEN'],
    });
    expect(items.find(i => i.id === 'bus-status:RQ-REG-RESCHED')!.detail).toContain('rescheduled');
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 4 });
  });

  it('keeps a registry row under the feed item while the announcement is retained', async () => {
    postJob('RQ-REG-FEED', { title: 'fake retained job' });
    registryStatus('RQ-REG-FEED', 'blocked');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    // The live feed projection stays authoritative: one pending thing, one
    // item — the registry row never lists a second `bus-status:` copy.
    expect(items.map(i => i.id)).toEqual(['bus-feed:RQ-REG-FEED']);
  });

  it('applies the feed hold rules to registry claim keys', async () => {
    registryStatus('RQ-REG-HELD', 'queued'); holdKey('queue:RQ-REG-HELD');
    registryStatus('RQ-REG-PART', 'queued', { claimKeys: ['queue:RQ-REG-PART', 'path:ashlrai/phantom:src/**'] });
    holdKey('queue:RQ-REG-PART');
    registryStatus('RQ-REG-NOKEYS', 'queued', { claimKeys: [] });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    // The fully held open row is in progress and hidden; the partial hold
    // still claims through its free key and the keyless row needs a decision.
    expect(items.map(i => i.id).sort()).toEqual(['bus-status:RQ-REG-NOKEYS', 'bus-status:RQ-REG-PART']);
    const part = items.find(i => i.id === 'bus-status:RQ-REG-PART')!;
    expect(part.detail).toContain('1/2 claim keys held');
    expect(part.act[0]).toBe('phm agents bus claim acquire --key path:ashlrai/phantom:src/** --owner <label> --lease-ms 600000');
    const nokeys = items.find(i => i.id === 'bus-status:RQ-REG-NOKEYS')!;
    expect(nokeys).toMatchObject({
      severity: 'warn',
      detail: 'owner agent:peer · codex-cmp · ashlrai/phantom · queued · not in the live work feed · declares no claim keys; nothing can claim it',
      act: ['phm agents bus work statuses --job RQ-REG-NOKEYS'],
    });
    expect(nokeys.act.join(' ')).not.toContain('claim acquire');
  });

  it('lists provably unheld running and idle rows as stalled and hides held or keyless ones', async () => {
    registryStatus('RQ-REG-STALL', 'running');
    registryStatus('RQ-REG-IDLE', 'idle');
    registryStatus('RQ-REG-HELD-RUN', 'running'); holdKey('queue:RQ-REG-HELD-RUN');
    registryStatus('RQ-REG-NOKEY-RUN', 'running', { claimKeys: [] });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual(['bus-status:RQ-REG-IDLE', 'bus-status:RQ-REG-STALL']);
    for (const item of items) {
      expect(item).toMatchObject({ severity: 'warn', blocking: false });
      expect(item.detail).toContain('no live claim on its declared keys; only the announcer can move it');
      expect(item.act.join(' ')).not.toContain('claim acquire');
    }
  });

  it('lists a stalled registry row only once its last hold lapses', async () => {
    registryStatus('RQ-REG-LAPSE', 'running');
    holdKey('queue:RQ-REG-LAPSE');
    expect((await read()).items.filter(i => i.id.startsWith('bus-status:'))).toHaveLength(0);
    now += 700_000;
    const items = (await read()).items.filter(i => i.id.startsWith('bus-status:'));
    expect(items.map(i => i.id)).toEqual(['bus-status:RQ-REG-LAPSE']);
  });

  it('lists no registry rows when the coordination table is unreadable', async () => {
    registryStatus('RQ-REG-BLIND', 'blocked');
    mkdirSync(join(busRoot, 'coordination'), { recursive: true, mode: 0o700 });
    writeFileSync(join(busRoot, 'coordination', 'claims.json'), '{"version":1,"claims":{},"statuses":[]}', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources.bus.state).toBe('degraded');
    expect(inbox.items.filter(i => i.id.startsWith('bus-status:'))).toHaveLength(0);
  });

  it('cites the job id for --job matching and suppresses its waiting job thread', async () => {
    registryStatus('RQ-REG-THREAD', 'blocked');
    postV2Body({ kind: 'note', text: 'fake note', thread: 'job:RQ-REG-THREAD' },
      { from: 'agent:asker', to: 'agent:reviewer' });
    const inbox = await read();
    // One pending thing, one item: the registry row is the job's pending
    // representation, so its `job:` conversation thread does not repeat it.
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus-status:RQ-REG-THREAD']);
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    const filtered = await read({ filter: { job: 'RQ-REG-THREAD' } });
    expect(filtered.items.map(i => i.id)).toEqual(['bus-status:RQ-REG-THREAD']);
  });
});

describe('worker-handoff assignments in the bus source', () => {
  const handoff = (taskId: string, prompt: string) => ({ kind: 'worker-handoff', taskId, prompt });

  it('lists a live handoff with receive and inspect acts until its TTL ends', async () => {
    const id = postV2Body(handoff('RQ-HANDOFF-1', 'fake handoff prompt'), { to: 'agent:worker-9', priority: 'P1' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual([`bus-handoff:${id}`]);
    expect(items[0]).toMatchObject({
      kind: 'bus-handoff', severity: 'warn', blocking: false,
      title: 'handoff task RQ-HANDOFF-1: fake handoff prompt',
      detail: 'from agent:peer to agent:worker-9 · P1 · cursor 1',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [
        `phm fleet handoff-receive --id ${id} --to agent:worker-9 --snapshot <abs-json> -- <program> [args...]`,
        `phm agents bus show ${id}`,
      ],
    });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists channel-addressed handoffs with the literal group label', async () => {
    const id = postV2Body(handoff('RQ-HANDOFF-2', 'fake channel handoff'), { to: 'group:ops:general', priority: 'P0' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === `bus-handoff:${id}`)!;
    expect(item).toMatchObject({ kind: 'bus-handoff', severity: 'high' });
    expect(item.detail).toContain('to group:ops:general');
    expect(item.act[0]).toContain('--to group:ops:general');
  });

  it('hides expired and malformed handoff bodies', async () => {
    postV2Body(handoff('RQ-HANDOFF-3', 'fake expired'), { ttl: 1, at: now - 10_000 });
    // Extra keys, a non-fleet task id and an empty prompt all fail the shared
    // isWorkerHandoffBody contract the receive verbs enforce.
    postV2Body({ ...handoff('RQ-HANDOFF-4', 'fake extra key'), note: 'x' });
    postV2Body(handoff('bad id!', 'fake bad task'));
    postV2Body(handoff('RQ-HANDOFF-5', '   '));
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus')).toHaveLength(0);
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 0 });
  });

  it('lists handoffs next to unclaimed work without confusing the two kinds', async () => {
    postWork('still-work', { priority: 'P1' });
    const id = postV2Body(handoff('RQ-HANDOFF-6', 'fake alongside'), { to: 'agent:worker-9' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([`bus-handoff:${id}`, 'bus:still-work']);
    expect(items.find(i => i.id === `bus-handoff:${id}`)).toMatchObject({ kind: 'bus-handoff', severity: 'info' });
    expect(items.find(i => i.id === 'bus:still-work')).toMatchObject({ kind: 'bus-work' });
  });

  it('drops a handoff the addressee already answered with a routed reply', async () => {
    const id = postV2Body(handoff('RQ-HANDOFF-7', 'fake answered handoff'), { to: 'agent:worker-9', priority: 'P1' });
    // Pending until the assignee's routed answer cites it.
    expect((await read()).items.map(i => i.id)).toContain(`bus-handoff:${id}`);
    // The worker-exit reply the handoff verbs publish routes recipient ->
    // sender and cites the handoff id — the same evidence conversations credit.
    postV2Body({ kind: 'worker-exit', inReplyTo: id, exitCode: 0, succeeded: true },
      { from: 'agent:worker-9', to: 'agent:peer' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus')).toHaveLength(0);
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 0 });
  });

  it('keeps a handoff pending when the citation is not the assignee answering back', async () => {
    const id = postV2Body(handoff('RQ-HANDOFF-8', 'fake unanswered handoff'), { to: 'agent:worker-9' });
    // The assigner replying to the assignee is the handoff's own direction,
    // not the assignee's answer; a bystander's citation is no answer at all.
    postV2Body({ kind: 'worker-exit', inReplyTo: id, exitCode: 0, succeeded: true },
      { from: 'agent:peer', to: 'agent:worker-9' });
    postV2Body({ kind: 'note', inReplyTo: id, text: 'fyi' }, { from: 'agent:bystander', to: 'leaders' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual([`bus-handoff:${id}`]);
  });

  it('drops a handoff answered under another label of the same identities', async () => {
    registerAgentIdentity({ handle: 'worker-9', aliases: ['w9-lane'] }, { root: busRoot });
    registerAgentIdentity({ handle: 'peer', aliases: ['peer-alias'] }, { root: busRoot });
    const id = postV2Body(handoff('RQ-HANDOFF-9', 'fake alias-answered handoff'), { to: 'agent:worker-9' });
    expect((await read()).items.map(i => i.id)).toContain(`bus-handoff:${id}`);
    // The assignee's lane alias answers the assigner's alias — the same two
    // identities under different routing labels, still recipient -> sender.
    postV2Body({ kind: 'note', inReplyTo: id, text: 'done on the lane' },
      { from: 'w9-lane', to: 'peer-alias' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus')).toHaveLength(0);
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 0 });
  });

  it('drops a channel-addressed handoff a channel member answered', async () => {
    registerAgentIdentity({ handle: 'worker-9' }, { root: busRoot });
    registerAgentIdentity({ handle: 'peer' }, { root: busRoot });
    registerAgentIdentity({ handle: 'member-1' }, { root: busRoot });
    registerAgentIdentity({ handle: 'outsider' }, { root: busRoot });
    expect(createAgentChannel({ name: 'ops', createdBy: 'peer', members: ['worker-9', 'member-1'] },
      { root: busRoot }).status).toBe('created');
    const id = postV2Body(handoff('RQ-HANDOFF-10', 'fake room handoff'), { to: 'group:ops:general' });
    // member-1 — a room member, not the assigner — answers under its own
    // label routed to the assigner: the room is the assignee set.
    postV2Body({ kind: 'note', inReplyTo: id, text: 'room took it' },
      { from: 'agent:member-1', to: 'agent:peer' });
    const answered = await read();
    expect(answered.items.filter(i => i.source === 'bus')).toHaveLength(0);
    // A registered non-member's citation is no answer: the next room handoff
    // stays pending.
    const second = postV2Body(handoff('RQ-HANDOFF-11', 'fake room handoff two'), { to: 'group:ops:general' });
    postV2Body({ kind: 'note', inReplyTo: second, text: 'not mine to answer' },
      { from: 'agent:outsider', to: 'agent:peer' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual([`bus-handoff:${second}`]);
  });
});

describe('dead-letter reports in the bus source', () => {
  /** The sink's wire body (bus-transport-file `createFileDeadLetterSink`): a
   * protocol status whose payload carries the deadLetter summary, the
   * payloadDropped flag and the kept original transport envelope or null. */
  const deadLetterBody = (over: { reason?: string; priority?: string; attempts?: number; payloadDropped?: boolean; withPayload?: boolean } = {}) => ({
    protocol: { version: 1, kind: 'status' },
    correlation_id: 'corr-dead-1',
    payload: {
      deadLetter: {
        id: 'orig-env-1', from: 'agent:sender', to: 'agent:gone', kind: 'task',
        priority: over.priority ?? 'P1', correlationId: 'corr-dead-1',
        reason: over.reason ?? 'exhausted', deadLetteredAt: now,
        attempts: Array.from({ length: over.attempts ?? 2 }, (_, i) => ({
          attempt: i + 1, transport: 'fake-transport', outcome: 'retryable', at: now - i * 1000,
        })),
      },
      payloadDropped: over.payloadDropped ?? false,
      envelope: over.withPayload === false ? null : {
        id: 'orig-env-1', from: 'agent:sender', to: 'agent:gone', kind: 'task',
        priority: over.priority ?? 'P1', body: { kind: 'work', text: 'fake lost work' },
        correlationId: 'corr-dead-1', ttlMs: 3_600_000,
      },
    },
  });
  const postLetter = (body: unknown, extra: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; at?: number } = {}) =>
    postV2Body(body as BusJsonValue, { from: 'bus-router', to: 'bus.dead-letter', ...extra });

  it('lists a dead letter with its failure facts and inspect acts', async () => {
    const id = postLetter(deadLetterBody());
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual([`bus-dead-letter:${id}`]);
    expect(items[0]).toMatchObject({
      kind: 'bus-dead-letter', severity: 'warn', blocking: false,
      title: 'dead letter exhausted: agent:sender → agent:gone',
      detail: 'reason exhausted · 2 attempts · kind task · original orig-env-1 · correlation corr-dead-1 · cursor 1',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [`phm agents bus show ${id}`, 'phm agents bus dead-letters', 'phm comms bus read --to bus.dead-letter'],
    });
    expect(items[0]!.jobIds).toBeUndefined();
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('reports the reason and parties the letter kept, high on an original P0', async () => {
    const noRoute = postLetter(deadLetterBody({ reason: 'no-route', priority: 'P0', attempts: 0 }), { priority: 'P0' });
    const dropped = postLetter(deadLetterBody({ reason: 'expired', payloadDropped: true, withPayload: false }));
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items).toHaveLength(2);
    const first = items.find(i => i.id === `bus-dead-letter:${noRoute}`)!;
    const second = items.find(i => i.id === `bus-dead-letter:${dropped}`)!;
    expect(first).toMatchObject({
      kind: 'bus-dead-letter', severity: 'high',
      title: 'dead letter no-route: agent:sender → agent:gone',
    });
    expect(first.detail).toContain('0 attempts');
    expect(second).toMatchObject({ severity: 'warn', title: 'dead letter expired: agent:sender → agent:gone' });
    expect(second.detail).toContain('original payload dropped');
    // The correlation id lives on the letter's own protocol body, so it
    // survives the original payload being dropped.
    expect(second.detail).toContain('correlation corr-dead-1');
  });

  it('lists an addressed envelope whose payload never parsed, honestly thin', async () => {
    // Anything on the reserved sink address is a delivery report; a body
    // without the deadLetter summary keeps unknowns out of the text.
    const id = postLetter({ kind: 'note', text: 'fake unparsed report' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === `bus-dead-letter:${id}`)!;
    expect(item).toMatchObject({
      kind: 'bus-dead-letter', severity: 'warn',
      title: 'dead letter: delivery failure',
      detail: 'cursor 1',
    });
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('drops an expired letter and never mistakes one for claimable work', async () => {
    postLetter(deadLetterBody(), { ttl: 1, at: now - 10_000 });
    const live = postLetter(deadLetterBody());
    postWork('still-work');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([`bus-dead-letter:${live}`, 'bus:still-work']);
    expect(items.find(i => i.id === `bus-dead-letter:${live}`)).toMatchObject({ kind: 'bus-dead-letter' });
    expect(items.find(i => i.id === 'bus:still-work')).toMatchObject({ kind: 'bus-work' });
  });

  it('filters by its own kind without joining --job or the work kinds', async () => {
    const id = postLetter(deadLetterBody());
    postWork('kind-work-neighbor');
    const letters = await read({ filter: { kind: 'bus-dead-letter' } });
    expect(letters.items.map(i => i.id)).toEqual([`bus-dead-letter:${id}`]);
    expect(letters.items[0]!.source).toBe('bus');
    // A dead letter names no job citation, so --job never claims one.
    const byJob = await read({ filter: { kind: 'bus-dead-letter', job: 'RQ-NOTHING' } });
    expect(byJob.total).toBe(0);
    const work = await read({ filter: { kind: 'bus-work' } });
    expect(work.items.map(i => i.id)).toEqual(['bus:kind-work-neighbor']);
  });
});

describe('forum mentions in the bus source', () => {
  /** The forum's wake body (forum/service.ts defaultDeliver): a `type`-keyed
   * notice — channelId, threadId, postId and a bounded excerpt — posted from
   * 'forum' to the mentioned agent's callsign under a ten-minute TTL. */
  const mentionBody = (over: { channelId?: string; threadId?: string; postId?: string; excerpt?: string } = {}) => ({
    type: 'forum.mention',
    channelId: over.channelId ?? 'general',
    threadId: over.threadId ?? 't-abc123',
    postId: over.postId ?? 'p-def456',
    excerpt: over.excerpt ?? '@devin-lead can you sanity-check the shed plan?',
  });
  const postMention = (body: unknown, extra: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; at?: number; to?: string } = {}) =>
    postV2Body(body as BusJsonValue, { from: 'forum', to: extra.to ?? 'devin-lead', priority: extra.priority ?? 'P2', ttl: extra.ttl ?? 600_000, at: extra.at });

  it('lists a live mention naming the addressee, thread and post with inspect acts', async () => {
    const id = postMention(mentionBody());
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual([`bus-mention:${id}`]);
    expect(items[0]).toMatchObject({
      kind: 'forum-mention', severity: 'warn', blocking: false,
      title: 'forum mention for devin-lead: forum.mention general t-abc123: @devin-lead can you sanity-check the shed plan?',
      detail: 'thread t-abc123 · post p-def456 · channel general · from forum · cursor 1',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
      act: [`phm forum read --thread t-abc123`, `phm agents bus show ${id}`, 'phm comms bus read --to devin-lead'],
    });
    expect(items[0]!.jobIds).toBeUndefined();
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('deep-links the forum read only for a token-shaped thread id', async () => {
    const unsafe = postMention(mentionBody({ threadId: 't-abc; rm -rf' }));
    const missing = postMention({ type: 'forum.mention' });
    const inbox = await read();
    for (const id of [unsafe, missing]) {
      const item = inbox.items.find(i => i.id === `bus-mention:${id}`)!;
      expect(item.act).toEqual([`phm agents bus show ${id}`, 'phm comms bus read --to devin-lead']);
    }
  });

  it('drops an expired mention and never mistakes one for claimable work', async () => {
    postMention(mentionBody(), { ttl: 1, at: now - 10_000 });
    const live = postMention(mentionBody());
    postWork('still-work');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([`bus-mention:${live}`, 'bus:still-work']);
    expect(items.find(i => i.id === `bus-mention:${live}`)).toMatchObject({ kind: 'forum-mention' });
    expect(items.find(i => i.id === 'bus:still-work')).toMatchObject({ kind: 'bus-work' });
  });

  it('filters by its own kind without joining --job or the work kinds', async () => {
    const id = postMention(mentionBody());
    postWork('mention-neighbor');
    const mentions = await read({ filter: { kind: 'forum-mention' } });
    expect(mentions.items.map(i => i.id)).toEqual([`bus-mention:${id}`]);
    expect(mentions.items[0]!.source).toBe('bus');
    // A mention names no job citation, so --job never claims one.
    const byJob = await read({ filter: { kind: 'forum-mention', job: 'RQ-NOTHING' } });
    expect(byJob.total).toBe(0);
    const work = await read({ filter: { kind: 'bus-work' } });
    expect(work.items.map(i => i.id)).toEqual(['bus:mention-neighbor']);
  });

  it('scrubs secret-shaped excerpt text before it reaches the item', async () => {
    const id = postMention(mentionBody({ excerpt: 'use key sk-abcdefghijklmnop for the eval' }));
    const inbox = await read();
    const item = inbox.items.find(i => i.id === `bus-mention:${id}`)!;
    expect(item).toMatchObject({ kind: 'forum-mention' });
    expect(item.title).toContain('[REDACTED]');
    expect(item.title).not.toContain('sk-abcdefghijklmnop');
    expect(JSON.stringify(item)).not.toContain('sk-abcdefghijklmnop');
  });

  it('keeps unknown mention fields out of the detail rather than guessing', async () => {
    const id = postMention({ type: 'forum.mention' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === `bus-mention:${id}`)!;
    expect(item).toMatchObject({
      kind: 'forum-mention', severity: 'warn',
      title: 'forum mention for devin-lead: forum thread',
      detail: 'from forum · cursor 1',
    });
  });
});

describe('fleet broadcast notices in the bus source', () => {
  /** The fleet-ops broadcast bodies (`buildMeterIncidentEnvelope` /
   * `buildWasteIncidentEnvelope`): `from:'fleet'`, `to:'all'`, a `kind`
   * discriminator and one human-readable `text` line. */
  const meterFlat = (over: { provider?: string; text?: string } = {}) => ({
    kind: 'meter-flat', provider: over.provider ?? 'codex', running: 2,
    observedMinutes: 45, firstUsedPercent: 10, lastUsedPercent: 10,
    text: over.text ?? 'codex meter flat 45 min at 10% while 2 jobs run',
  });
  const postNotice = (body: unknown, extra: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; at?: number; from?: string; to?: string } = {}) =>
    postV2Body(body as BusJsonValue, { from: extra.from ?? 'fleet', to: extra.to ?? 'all', priority: extra.priority ?? 'P1', ...extra });

  it('lists a live P1 broadcast with its summary, route and inspect acts', async () => {
    const id = postNotice(meterFlat());
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual([`bus-notice:${id}`]);
    expect(items[0]).toMatchObject({
      kind: 'bus-notice', severity: 'warn', blocking: false,
      title: 'meter-flat: codex meter flat 45 min at 10% while 2 jobs run',
      detail: 'from fleet to all · P1 · kind meter-flat · cursor 1',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 24 * 3_600_000).toISOString(),
      act: [`phm agents bus show ${id}`, 'phm comms bus read --to all'],
    });
    // `all` is no channel or topic address, so neither citation field lists.
    expect(items[0]!.channels).toBeUndefined();
    expect(items[0]!.topics).toBeUndefined();
    expect(inbox.sources.bus).toEqual({ state: 'healthy', pending: 1 });
  });

  it('reports a broadcast P0 high and keeps routine P2 broadcast traffic out', async () => {
    const p0 = postNotice(meterFlat({ provider: 'grok' }), { priority: 'P0' });
    postNotice({ kind: 'fleet-event', event: 'job.launched', job: 'RQ-ECHO', lane: 'codex', text: 'fake echo' }, { priority: 'P2' });
    postNotice({ kind: 'lane-released', lane: 'codex', at: now, by: 'fleet', reason: 'fake reset', text: 'codex released: fake reset' }, { priority: 'P2' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id)).toEqual([`bus-notice:${p0}`]);
    expect(items[0]).toMatchObject({ kind: 'bus-notice', severity: 'high' });
  });

  it('never mistakes a broadcast for claimable work, feed traffic or addressed mail', async () => {
    // A claimable `kind:'work'` body to `all` stays a bus-work item; a
    // `work.post` broadcast is the feed's own job item; an addressed P1
    // note is no broadcast at all.
    const workId = postV2Body({ kind: 'work', text: 'fake broadcast work' } as BusJsonValue,
      { from: 'fleet', to: 'all', priority: 'P1' });
    postJob('RQ-BROADCAST-FEED', { to: 'all', priority: 'P1', claimKeys: ['queue:RQ-BROADCAST-FEED', 'path:ashlrai/phantom:docs/**'] });
    postV2Body({ kind: 'note', text: 'fake addressed note' } as BusJsonValue,
      { from: 'fleet', to: 'agent:peer', priority: 'P1' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([`bus:${workId}`, 'bus-feed:RQ-BROADCAST-FEED'].sort());
    expect(items.find(i => i.id === `bus:${workId}`)).toMatchObject({ kind: 'bus-work' });
    expect(items.find(i => i.id === 'bus-feed:RQ-BROADCAST-FEED')).toMatchObject({ kind: 'bus-work' });
  });

  it('drops an expired broadcast and filters by its own kind', async () => {
    postNotice(meterFlat(), { ttl: 1, at: now - 10_000 });
    const live = postNotice(meterFlat({ provider: 'devin' }));
    postWork('still-work');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'bus');
    expect(items.map(i => i.id).sort()).toEqual([`bus-notice:${live}`, 'bus:still-work'].sort());
    const notices = await read({ filter: { kind: 'bus-notice' } });
    expect(notices.items.map(i => i.id)).toEqual([`bus-notice:${live}`]);
    const work = await read({ filter: { kind: 'bus-work' } });
    expect(work.items.map(i => i.id)).toEqual(['bus:still-work']);
  });

  it('scrubs secret-shaped notice text before it reaches the item', async () => {
    const id = postNotice(meterFlat({ text: 'meter flat — key sk-abcdefghijklmnop leaked' }));
    const inbox = await read();
    const item = inbox.items.find(i => i.id === `bus-notice:${id}`)!;
    expect(item).toMatchObject({ kind: 'bus-notice' });
    expect(item.title).toContain('[REDACTED]');
    expect(item.title).not.toContain('sk-abcdefghijklmnop');
    expect(JSON.stringify(item)).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('unified inbox recorded channel citations', () => {
  it('filters each bus projection on its recorded recipient, not body labels or the dead-letter sink', async () => {
    postJob('RQ-CHANNEL-FEED', { to: 'group:ops:alerts' });
    const handoff = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-CHANNEL-HANDOFF', prompt: 'fake handoff' },
      { to: 'group:eng:general' });
    const mention = postV2Body({ type: 'forum.mention', channelId: 'eng', threadId: 't-ch', postId: 'p-ch' },
      { from: 'forum', to: 'group:ops:general' });
    const letter = postV2Body({
      protocol: { version: 1, kind: 'status' },
      payload: { deadLetter: { id: 'orig-ch', from: 'agent:a', to: 'group:eng:general', kind: 'task', reason: 'exhausted' } },
    } as BusJsonValue, { from: 'bus-router', to: 'bus.dead-letter' });

    const unfiltered = await read();
    const eng = await read({ filter: { source: 'bus', channel: 'eng' } });
    expect(eng.items.map(item => item.id).sort()).toEqual([
      `bus-dead-letter:${letter}`, `bus-handoff:${handoff}`,
    ]);
    const ops = await read({ filter: { source: 'bus', channel: 'ops' } });
    expect(ops.items.map(item => item.id).sort()).toEqual([
      'bus-feed:RQ-CHANNEL-FEED', `bus-mention:${mention}`,
    ]);
    expect(eng.sources).toEqual(unfiltered.sources);
    expect(ops.sources).toEqual(unfiltered.sources);
  });

  it('filters each bus projection on its recorded recipient topic, composing with channel', async () => {
    postJob('RQ-TOPIC-FEED', { to: 'group:ops:alerts' });
    const handoff = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-TOPIC-HANDOFF', prompt: 'fake handoff' },
      { to: 'group:eng:general' });
    const mention = postV2Body({ type: 'forum.mention', channelId: 'eng', threadId: 't-tp', postId: 'p-tp' },
      { from: 'forum', to: 'group:ops:general' });
    const letter = postV2Body({
      protocol: { version: 1, kind: 'status' },
      payload: { deadLetter: { id: 'orig-tp', from: 'agent:a', to: 'group:eng:general', kind: 'task', reason: 'exhausted' } },
    } as BusJsonValue, { from: 'bus-router', to: 'bus.dead-letter' });

    const unfiltered = await read();
    expect(unfiltered.items.find(item => item.id === 'bus-feed:RQ-TOPIC-FEED')?.topics).toEqual(['alerts']);
    expect(unfiltered.items.find(item => item.id === `bus-handoff:${handoff}`)?.topics).toEqual(['general']);
    // The dead letter cites the recorded ORIGINAL recipient's topic, never the sink's.
    expect(unfiltered.items.find(item => item.id === `bus-dead-letter:${letter}`)?.topics).toEqual(['general']);

    const alerts = await read({ filter: { source: 'bus', topic: 'alerts' } });
    expect(alerts.items.map(item => item.id)).toEqual(['bus-feed:RQ-TOPIC-FEED']);
    const general = await read({ filter: { source: 'bus', topic: 'general' } });
    expect(general.items.map(item => item.id).sort()).toEqual([
      `bus-dead-letter:${letter}`, `bus-handoff:${handoff}`, `bus-mention:${mention}`,
    ]);
    // channel AND topic compose into one room AND one topic — ops:general is the mention alone.
    const opsGeneral = await read({ filter: { source: 'bus', channel: 'ops', topic: 'general' } });
    expect(opsGeneral.items.map(item => item.id)).toEqual([`bus-mention:${mention}`]);
    const engGeneral = await read({ filter: { source: 'bus', channel: 'eng', topic: 'general' } });
    expect(engGeneral.items.map(item => item.id).sort()).toEqual([
      `bus-dead-letter:${letter}`, `bus-handoff:${handoff}`,
    ]);
    // A room name is not a topic: 'eng'/'ops' never match the topic dimension.
    expect((await read({ filter: { topic: 'eng' } })).items).toEqual([]);
    expect((await read({ filter: { topic: 'ops' } })).items).toEqual([]);
    expect(alerts.sources).toEqual(unfiltered.sources);
    expect(general.sources).toEqual(unfiltered.sources);
  });

  it('does not cite a topic from an incomplete or malformed recorded recipient', async () => {
    const ids = ['group:eng', 'group:eng:', 'group::general', 'group:Eng:general', 'agent:peer'].map(to =>
      postV2Body({ kind: 'work', text: 'synthetic invalid topic address' }, { to }));
    const unfiltered = await read();
    for (const id of ids) {
      const item = unfiltered.items.find(row => row.id === `bus:${id}`);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty('topics');
    }
    expect((await read({ filter: { topic: 'general' } })).items).toEqual([]);
  });

  it('does not cite a channel from an incomplete or malformed recorded recipient', async () => {
    const ids = ['group:eng', 'group:eng:', 'group::general', 'group:Eng:general'].map(to =>
      postV2Body({ kind: 'work', text: 'synthetic invalid room address' }, { to }));
    const unfiltered = await read();
    for (const id of ids) {
      const item = unfiltered.items.find(row => row.id === `bus:${id}`);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty('channels');
    }
    expect((await read({ filter: { channel: 'eng' } })).items).toEqual([]);
  });

  it('uses the existing read projections for work-board, peer mail, wakes and conversations', async () => {
    const room = 'group:eng:general';
    const isoNow = new Date(now).toISOString();
    postV2Body({ kind: 'note', text: 'can you review?', thread: 'room-review' }, { from: 'agent:peer', to: room, at: now - 2 });
    postV2Body({ kind: 'work.status', status: 'blocked', detail: 'waiting on fixture', thread: 'room-review' },
      { from: 'agent:peer', to: 'group:ops:alerts', at: now - 1 });
    const inputs = {
      readPeerInbox: () => ({ state: 'available' as const, truncated: false, messages: [{
        id: 'room-mail', from: 'agent:a', to: room, priority: 'P2' as const,
        receivedAt: now, ttl: 60_000, body: { kind: 'note', text: 'fake peer mail' }, admittedFor: ['agent1'],
      }] }),
      readWorkBoard: () => ({ items: [{
        id: 'room-work', channel: 'bus', channelRef: null, receivedAt: isoNow,
        state: 'RECEIVED' as const, asOf: isoNow, source: 'bus' as const, missing: [],
        owner: null, claimReceipt: null, to: room,
      }], inbox: 'ok' as const, truncated: false, claims: 'available' as const, coordination: 'available' as const }),
      readWakes: () => ({ status: 'ok' as const, scope: 'fleet' as const, matched: 1, truncated: false,
        wakes: [{ id: 'room-wake', from: 'agent:peer', to: room, kind: 'bus.send' as const, at: now }],
      }),
    };
    const eng = await read({ ...inputs, filter: { channel: 'eng' } });
    expect(eng.items.map(item => item.source).sort()).toEqual(['conversations', 'peer-inbox', 'wakes', 'work-board']);
    expect(eng.items.find(item => item.id === 'conversations:room-review')?.channels).toEqual(['eng', 'ops']);
    const ops = await read({ ...inputs, filter: { channel: 'ops' } });
    expect(ops.items.map(item => item.id)).toEqual(['conversations:room-review']);
    const miss = await read({ ...inputs, filter: { channel: 'general' } });
    expect(miss.items).toEqual([]);
  });
});

describe('agent conversation threads in the unified inbox', () => {
  const ask = (text: string, thread: string, extra: { from?: string; to?: string; at?: number } = {}) =>
    postV2Body({ kind: 'note', text, thread }, { from: extra.from ?? 'agent:asker', to: extra.to ?? 'agent:reviewer', at: extra.at });

  it('lists waiting agent threads with inspect and reply deep links', async () => {
    const id = ask('can you review the diff?', 'review-7', { at: now - 3_600_000 });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'conversations');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'conversations:review-7', kind: 'agent-thread', severity: 'info', blocking: false,
      title: 'can you review the diff?',
      detail: 'from asker · waiting on reviewer · 1 message · waiting 1h 0m',
      since: new Date(now - 3_600_000).toISOString(),
      expiresAt: null,
      act: ['phm agents conversations', `phm agents bus show ${id}`,
        'phm agents bus post --to <sender-label> --text "<reply>" --thread review-7'],
    });
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 1 });
  });

  it('warns on handoff-kind waits that are not receivable worker-handoffs', async () => {
    ask('take this over?', 'esc-3');
    postV2Body({ kind: 'handoff', text: 'please take this', thread: 'esc-3' }, { from: 'agent:lead', to: 'agent:worker' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'conversations:esc-3')!;
    expect(item).toMatchObject({ kind: 'agent-thread', severity: 'warn', title: 'please take this' });
    expect(item.detail).toContain('waiting on worker');
  });

  it('keeps a handoff wait warned when the sender posts a follow-up in the thread', async () => {
    const id = postV2Body({ kind: 'handoff', text: 'please take this', thread: 'esc-9' },
      { from: 'agent:lead', to: 'agent:worker', at: now - 3_600_000 });
    // The sender's own status note is not an answer: the wait still names
    // the handoff — its warn severity, title, deep link and recipient.
    postV2Body({ kind: 'note', text: 'bumping this', thread: 'esc-9' },
      { from: 'agent:lead', to: 'agent:worker', at: now - 60_000 });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'conversations:esc-9')!;
    expect(item).toMatchObject({
      kind: 'agent-thread', severity: 'warn', blocking: false, title: 'please take this',
      detail: 'from lead · waiting on worker · 2 messages · waiting 1h 0m',
      since: new Date(now - 3_600_000).toISOString(),
      act: ['phm agents conversations', `phm agents bus show ${id}`,
        'phm agents bus post --to <sender-label> --text "<reply>" --thread esc-9'],
    });
  });

  it('clears the item once the thread is answered', async () => {
    ask('can you review the diff?', 'review-7');
    postV2Body({ kind: 'context', text: 'done — shipped', thread: 'review-7' }, { from: 'agent:reviewer', to: 'agent:asker' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('keeps one item when the waiting message is already pending bus work', async () => {
    // A claimable work body ending in a question is both unclaimed work and an
    // unanswered ask; the bus item carries the claim act, so no thread repeats it.
    const id = postV2Body({ kind: 'work', text: 'fake work — can you take it?' }, { from: 'agent:lead', to: 'agent:worker' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual([`bus:${id}`]);
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('keeps one item when the waiting message is a live worker-handoff', async () => {
    const id = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-H-9', prompt: 'fake handoff' }, { from: 'agent:lead', to: 'agent:worker-9' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual([`bus-handoff:${id}`]);
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('keeps one item when the feed already lists the job thread', async () => {
    postV2Body({ kind: 'work.post', jobId: 'RQ-FEED-1', title: 'fake feed job', provider: 'codex-cmp',
      repo: 'ashlrai/phantom', claimKeys: ['queue:RQ-FEED-1'] }, { from: 'agent:peer', to: 'agent:worker' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus-feed:RQ-FEED-1']);
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('lists a job announcement thread the feed does not cover', async () => {
    // A fully held job has no feed item and no claim act — the unanswered
    // announcement is exactly what this source exists to surface.
    postJob('RQ-HELD', { claimKeys: ['queue:RQ-HELD'], to: 'agent:worker' });
    holdKey('queue:RQ-HELD');
    postV2Body({ kind: 'work.post', jobId: 'RQ-SILENT', title: 'fake silent job', provider: 'codex-cmp',
      repo: 'ashlrai/phantom', claimKeys: [] }, { from: 'agent:peer', to: 'agent:worker' });
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'conversations:job:RQ-HELD')!;
    expect(item).toMatchObject({ kind: 'agent-thread', severity: 'info', source: 'conversations' });
    expect(item.act).toContain('phm agents bus post --to <sender-label> --text "<reply>" --thread job:RQ-HELD');
    // The unclaimable zero-key announcement is covered by its feed item
    // instead — one pending thing, one item.
    expect(inbox.items.find(i => i.id === 'bus-feed:RQ-SILENT')).toBeDefined();
    expect(inbox.items.find(i => i.id === 'conversations:job:RQ-SILENT')).toBeUndefined();
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists blocked threads as warn items naming who reported and who was told', async () => {
    const id = postV2Body({ kind: 'work.status', status: 'blocked', detail: 'waiting on creds', thread: 'ops-4' },
      { from: 'agent:worker-9', to: 'agent:lead', at: now - 7_200_000 });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'conversations');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'conversations:ops-4', kind: 'agent-thread', severity: 'warn', blocking: false,
      title: 'blocked: waiting on creds',
      detail: 'from worker-9 · to lead · blocked for 2h 0m · 1 message',
      since: new Date(now - 7_200_000).toISOString(),
      expiresAt: null,
      act: ['phm agents conversations', `phm agents bus show ${id}`,
        'phm agents bus post --to <sender-label> --text "<reply>" --thread ops-4'],
    });
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists waiting and blocked threads side by side', async () => {
    ask('can you review the diff?', 'review-9');
    postV2Body({ kind: 'work.status', status: 'failed', detail: 'tests red', thread: 'deploy-2' },
      { from: 'agent:worker', to: 'agent:lead' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'conversations').map(i => i.id).sort())
      .toEqual(['conversations:deploy-2', 'conversations:review-9']);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 2 });
  });

  it('clears the blocked item once a later message moves the thread', async () => {
    postV2Body({ kind: 'work.status', jobId: 'RQ-BLK-3', status: 'blocked' },
      { from: 'agent:worker', to: 'agent:lead', at: now - 2_000 });
    postV2Body({ kind: 'work.status', jobId: 'RQ-BLK-3', status: 'done' },
      { from: 'agent:worker', to: 'agent:lead', at: now - 1_000 });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('keeps one item when the feed already lists the blocked job thread', async () => {
    postJob('RQ-BLK-2', { claimKeys: ['queue:RQ-BLK-2'], to: 'agent:worker' });
    postV2Body({ kind: 'work.status', jobId: 'RQ-BLK-2', status: 'blocked', detail: 'waiting on creds' },
      { from: 'agent:peer', to: 'agent:lead' });
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus-feed:RQ-BLK-2']);
    expect(inbox.items.filter(i => i.source === 'conversations')).toHaveLength(0);
    expect(inbox.sources.conversations).toEqual({ state: 'healthy', pending: 0 });
  });

  it('reports unavailable and degraded reads honestly and uses the seam', async () => {
    const convStub = (over: Partial<AgentConversations>): AgentConversations => {
      const merged = { schema: 'agents.conversations.v1' as const, version: 1 as const,
        generatedAt: new Date(now).toISOString(), source: 'available' as const,
        conversations: [] as AgentConversations['conversations'], matched: 0 as AgentConversations['matched'],
        waiting: 0 as AgentConversations['waiting'], skipped: 0, ...over };
      return { ...merged, omitted: merged.matched === null || merged.conversations === null ? null : merged.matched - merged.conversations.length };
    };
    const seen: unknown[] = [];
    const degraded = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readConversations: (query) => { seen.push(query); return convStub({ skipped: 2 }); } });
    expect(seen).toEqual([{}]);
    expect(degraded.sources.conversations).toEqual({ state: 'degraded', pending: 0 });
    const unavailable = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readConversations: () => convStub({ source: 'unavailable', conversations: null, matched: null, waiting: null }) });
    expect(unavailable.sources.conversations).toEqual({ state: 'unavailable', pending: null });
    const throwing = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readConversations: () => { throw new Error('boom'); } });
    expect(throwing.sources.conversations).toEqual({ state: 'unavailable', pending: null });
  });
});

describe('wake hints in the unified inbox', () => {
  const wakeRow = (id: string, to: string, at: number, extra: Partial<AgentWakeRow> = {}): AgentWakeRow =>
    ({ id, from: 'agent:peer', to, kind: 'bus.send', at, ...extra });
  const wakesPage = (wakes: AgentWakeRow[]): AllWakesPage =>
    ({ status: 'ok', scope: 'fleet', wakes, matched: wakes.length, truncated: false });
  const resolvedMsg = (summary: string, jobId?: string): AgentWakeRow['message'] => ({
    status: 'resolved', id: 'env-1', ts: new Date(now).toISOString(), priority: 'P2',
    from: 'agent:peer', to: 'agent:helper', channel: null, fromAgent: null, summary,
    ...(jobId === undefined ? {} : { job: { jobId, feed: 'ok' as const, job: null } }),
  });

  it('groups pending wake hints by addressee into one warn item each', async () => {
    registerAgentIdentity({ handle: 'helper', aliases: ['helper-alias'] }, { root: busRoot });
    const inbox = await read({
      readWakes: () => wakesPage([
        wakeRow('m-1', 'agent:helper', now - 7_200_000, { message: resolvedMsg('review the diff') }),
        wakeRow('m-2', 'helper', now - 3_600_000, { message: resolvedMsg('check the feed') }),
        wakeRow('m-3', 'helper-alias', now - 1_800_000),
        wakeRow('m-4', 'worker-9', now - 900_000),
      ]),
    });
    const items = inbox.items.filter(i => i.source === 'wakes');
    // helper's three label spellings merge into one identity group; the
    // unregistered worker-9 stays a literal-label group.
    expect(items).toHaveLength(2);
    const helper = items.find(i => i.title.includes('helper'))!;
    expect(helper).toMatchObject({
      kind: 'wake-hint', severity: 'warn', blocking: false,
      title: '3 pending wake hints for helper',
      since: new Date(now - 1_800_000).toISOString(), expiresAt: null,
    });
    expect(helper.detail).toContain('"review the diff"');
    expect(helper.act).toEqual(['phm agents bus wakes helper', 'phm agents bus wakes --all']);
    const worker = items.find(i => i.title.includes('worker-9'))!;
    expect(worker).toMatchObject({ title: '1 pending wake hint for worker-9', kind: 'wake-hint' });
    expect(inbox.sources.wakes).toEqual({ state: 'healthy', pending: 2 });
  });

  it('carries provable job citations so --job finds the hint', async () => {
    const page = wakesPage([
      wakeRow('wh-1', 'agent:helper', now - 3_600_000, {
        claimHolder: { statusId: 'st-1', jobId: 'RQ-WAKE-1', status: 'done', priority: 'P2' } }),
      wakeRow('m-2', 'agent:helper', now - 1_800_000, { message: resolvedMsg('feed says ship', 'RQ-WAKE-2') }),
      wakeRow('m-3', 'agent:helper', now - 900_000, { message: resolvedMsg('no job here') }),
    ]);
    const inbox = await read({ readWakes: () => page });
    const item = inbox.items.find(i => i.source === 'wakes')!;
    expect(item.jobIds).toEqual(['RQ-WAKE-1', 'RQ-WAKE-2']);
    const byJob = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readWakes: () => page, filter: { job: 'RQ-WAKE-1' } });
    expect(byJob.items.filter(i => i.source === 'wakes')).toHaveLength(1);
    expect(byJob.items.find(i => i.source === 'wakes')!.jobIds).toContain('RQ-WAKE-1');
  });

  it('reports the wakes source unavailable when the fleet read cannot resolve', async () => {
    const inbox = await read({ readWakes: () => ({ status: 'unavailable', reason: 'registry unreadable' }) });
    expect(inbox.sources.wakes).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'wakes')).toHaveLength(0);
    const throwing = await read({ readWakes: () => { throw new Error('boom'); } });
    expect(throwing.sources.wakes).toEqual({ state: 'unavailable', pending: null });
  });

  it('reports a readable empty wake queue as healthy with nothing pending', async () => {
    const inbox = await read({ readWakes: () => wakesPage([]) });
    expect(inbox.sources.wakes).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'wakes')).toHaveLength(0);
  });

  it('degrades the wakes source when the bounded queue tail cut hints', async () => {
    const page: AllWakesPage = { status: 'ok', scope: 'fleet',
      wakes: [wakeRow('m-1', 'agent:helper', now - 900_000)],
      matched: 1, truncated: true };
    const inbox = await read({ readWakes: () => page });
    // The found group still lists and counts; degraded flags the partial read
    // the same way mailbox/board/conversations degrade on their own caps.
    expect(inbox.sources.wakes).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'wakes')).toHaveLength(1);
  });

  it('degrades the wakes source when matched hints exceed the shown slice', async () => {
    const page: AllWakesPage = { status: 'ok', scope: 'fleet',
      wakes: [wakeRow('m-1', 'agent:helper', now - 900_000),
        wakeRow('m-2', 'agent:helper', now - 1_800_000)],
      matched: 9, truncated: false };
    const inbox = await read({ readWakes: () => page });
    expect(inbox.sources.wakes).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'wakes')).toHaveLength(1);
  });

  it('degrades the wakes source when the queue read skipped damaged rows', async () => {
    // A clean page stays healthy; damaged queue rows the tail dropped are
    // degraded evidence, never a healthy "no hints".
    const clean = await read({ readWakes: () => wakesPage([]) });
    expect(clean.sources.wakes).toEqual({ state: 'healthy', pending: 0 });
    const page: AllWakesPage = { status: 'ok', scope: 'fleet',
      wakes: [wakeRow('m-1', 'agent:helper', now - 900_000)],
      matched: 1, truncated: false, skipped: 2 };
    const inbox = await read({ readWakes: () => page });
    expect(inbox.sources.wakes).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'wakes')).toHaveLength(1);
  });

  it('honors source, kind, since and contains filters on wake items', async () => {
    const page = wakesPage([
      wakeRow('m-1', 'agent:helper', now - 7_200_000, { message: resolvedMsg('old ping') }),
      wakeRow('m-2', 'agent:helper', now - 900_000, { message: resolvedMsg('fresh ping about the release') }),
    ]);
    const readWakes = () => page;
    const base = { runsDir, busRoot, now: () => now, readRequests: () => ({ status: 'missing' as const, requests: [] }), readWakes };
    const bySource = await readUnifiedInbox({ ...base, filter: { source: 'wakes' } });
    expect(bySource.items.every(i => i.source === 'wakes')).toBe(true);
    expect(bySource.items.filter(i => i.source === 'wakes')).toHaveLength(1);
    const byKind = await readUnifiedInbox({ ...base, filter: { kind: 'wake-hint' } });
    expect(byKind.items.filter(i => i.source === 'wakes')).toHaveLength(1);
    const bySince = await readUnifiedInbox({ ...base, filter: { since: now - 1_000_000 } });
    expect(bySince.items.filter(i => i.source === 'wakes')).toHaveLength(1);
    const tooNew = await readUnifiedInbox({ ...base, filter: { since: now - 500_000 } });
    expect(tooNew.items.filter(i => i.source === 'wakes')).toHaveLength(0);
    const byContains = await readUnifiedInbox({ ...base, filter: { contains: 'release' } });
    expect(byContains.items.filter(i => i.source === 'wakes')).toHaveLength(1);
    const missContains = await readUnifiedInbox({ ...base, filter: { contains: 'nonexistent-needle' } });
    expect(missContains.items.filter(i => i.source === 'wakes')).toHaveLength(0);
  });
});

describe('bot seat handoffs in the unified inbox', () => {
  const handoff = (seatId: string, kind: 'bus-claim' | 'node-job', ref: string, n = 0): SeatHandoff => ({
    schema: 'phantom-bot-handoff.v1', handoffId: `h-${seatId}-${n}`,
    seatId, work: { kind, ref }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: new Date(now).toISOString(),
  });
  const seat = (over: Partial<SeatHandoffPlanEntry> = {}): SeatHandoffPlanEntry => ({
    seatId: 'devin-review', participantId: 'devin-review', state: 'draining', eligible: true,
    handoffs: [handoff('devin-review', 'bus-claim', 'queue:RQ-SEAT-1')], ...over,
  });
  const plan = (seats: SeatHandoffPlanEntry[]): SeatHandoffsPlan =>
    ({ schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats });
  const owedNotice = (over: Partial<SeatHandoffNoticeOwed> = {}): SeatHandoffNoticeOwed => ({
    handoffId: 'h-1', seatId: 'devin-review',
    work: { kind: 'bus-claim', ref: 'queue:RQ-SEAT-1' },
    createdAt: new Date(now - 3_600_000).toISOString(),
    owed: ['bus', 'owner'], bus: 'failed', owner: 'halted', ...over,
  });
  const notices = (owed: SeatHandoffNoticeOwed[], skipped = 0): SeatHandoffNoticesRead =>
    ({ status: 'ok', owed, skipped });
  const readSeats = (seats: SeatHandoffPlanEntry[], readNotices: () => Promise<SeatHandoffNoticesRead> = async () => ({ status: 'missing' })) => readUnifiedInbox({
    runsDir, busRoot, now: () => now,
    readSeatHandoffs: async () => plan(seats),
    readSeatNotices: readNotices,
    readRequests: () => ({ status: 'missing', requests: [] }),
  });

  it('lists eligible seats with pending handoffs as warn items with plan and apply acts', async () => {
    const inbox = await readSeats([
      seat({ seatId: 'devin-review', state: 'draining',
        handoffs: [handoff('devin-review', 'bus-claim', 'queue:RQ-SEAT-1'),
                   handoff('devin-review', 'node-job', 'job-77', 1)] }),
      // An eligible seat with nothing pending is already on its way to idle,
      // not pending work; an ineligible seat's held work is not a candidate.
      seat({ seatId: 'idle-seat', state: 'idle', eligible: true, handoffs: [] }),
      seat({ seatId: 'active-seat', state: 'active', eligible: false,
        handoffs: [handoff('active-seat', 'bus-claim', 'queue:RQ-X')] }),
    ]);
    const items = inbox.items.filter(i => i.source === 'seats');
    expect(items.map(i => i.id)).toEqual(['seats:devin-review']);
    expect(items[0]).toMatchObject({
      kind: 'seat-handoff', severity: 'warn', blocking: false, priority: 'today',
      title: 'Seat devin-review (draining): 2 pending handoffs',
      detail: 'draining · bus-claim queue:RQ-SEAT-1, node-job job-77',
      since: null, expiresAt: null,
      act: ['phm bots handoff --seat devin-review', 'phm bots handoff --seat devin-review --apply', 'phm bots handoffs'],
    });
    expect(inbox.sources.seats).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists one item per seat and clips the detail ref list with an overflow count', async () => {
    const handoffs = Array.from({ length: 6 }, (_, i) => handoff('devin-review', 'bus-claim', `queue:RQ-${i}`, i));
    const inbox = await readSeats([
      seat({ handoffs }),
      seat({ seatId: 'codex-fast', state: 'idle',
        handoffs: [handoff('codex-fast', 'node-job', 'job-1', 1), handoff('codex-fast', 'node-job', 'job-2', 2)] }),
    ]);
    expect(inbox.items.filter(i => i.source === 'seats').map(i => i.id).sort()).toEqual(['seats:codex-fast', 'seats:devin-review']);
    expect(inbox.sources.seats).toEqual({ state: 'healthy', pending: 2 });
    const item = inbox.items.find(i => i.id === 'seats:devin-review')!;
    expect(item.title).toBe('Seat devin-review (draining): 6 pending handoffs');
    expect(item.detail).toBe('draining · bus-claim queue:RQ-0, bus-claim queue:RQ-1, bus-claim queue:RQ-2, bus-claim queue:RQ-3 +2 more');
  });

  it('cites the feed jobs each bus-claim handoff key provably blocks on jobIds and --job', async () => {
    const feedJob = (id: string, claimKeys: string[]) => ({ id, title: `fake ${id}`, owner: 'agent:peer',
      to: 'leaders', provider: 'codex-cmp' as const, repo: 'ashlrai/phantom', status: 'queued' as const,
      updatedAt: now, claimKeys, postId: `v2-${id}`, statusId: null });
    const feed = { status: 'ok' as const, receipts: 1, skipped: 0, asOf: new Date(now).toISOString(),
      jobs: [feedJob('RQ-SEAT-1', ['queue:RQ-SEAT-1']), feedJob('RQ-REPO', ['repo:ashlrai/phantom']),
        feedJob('RQ-OTHER', ['queue:RQ-OTHER'])] };
    const readWithFeed = (job?: string) => readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readSeatHandoffs: async () => plan([seat({ handoffs: [
        handoff('devin-review', 'bus-claim', 'queue:RQ-SEAT-1'),
        handoff('devin-review', 'bus-claim', 'repo:ashlrai/phantom', 1),
        handoff('devin-review', 'node-job', 'job-77', 2),
        // A team-scope key parses to no claim kind: it cites nothing rather
        // than a guessed job.
        handoff('devin-review', 'bus-claim', 'team:ashlrai/phantom::src', 3),
      ] })]),
      readFeed: () => feed,
      readRequests: () => ({ status: 'missing', requests: [] }),
      ...(job === undefined ? {} : { filter: { job } }),
    });

    const inbox = await readWithFeed();
    const item = inbox.items.find(i => i.id === 'seats:devin-review')!;
    expect(item.jobIds).toEqual(['RQ-REPO', 'RQ-SEAT-1', 'job-77']);

    // --job finds the seat through the claim-key overlap citation, and a
    // job no handoff key provably blocks keeps the item out of the match.
    const byJob = await readWithFeed('RQ-SEAT-1');
    expect(byJob.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:devin-review']);
    const byRepo = await readWithFeed('RQ-REPO');
    expect(byRepo.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:devin-review']);
    const byOther = await readWithFeed('RQ-OTHER');
    expect(byOther.items.filter(i => i.source === 'seats')).toHaveLength(0);
  });

  it('leaves bus-claim job citations absent when the feed cannot complete', async () => {
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readSeatHandoffs: async () => plan([seat({ handoffs: [
        handoff('devin-review', 'bus-claim', 'queue:RQ-SEAT-1'),
        handoff('devin-review', 'node-job', 'job-77', 1),
      ] })]),
      readFeed: () => ({ status: 'unavailable', asOf: new Date(now).toISOString() }),
      readRequests: () => ({ status: 'missing', requests: [] }),
    });
    const item = inbox.items.find(i => i.id === 'seats:devin-review')!;
    // The node-job ref still cites; the claim-key citation is unknown, not
    // fabricated — the item simply carries no jobIds for it.
    expect(item.jobIds).toEqual(['job-77']);
    expect(inbox.sources.seats).toEqual({ state: 'healthy', pending: 1 });
  });

  it('reports an empty roster as missing and a throwing read as unavailable while other sources still list', async () => {
    const empty = await readSeats([]);
    expect(empty.sources.seats).toEqual({ state: 'missing', pending: 0 });
    expect(empty.items.filter(i => i.source === 'seats')).toHaveLength(0);
    const throwing = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readSeatHandoffs: () => { throw new Error('boom'); },
      readSeatNotices: () => { throw new Error('boom'); },
      readRequests: () => ({ status: 'missing', requests: [] }) });
    expect(throwing.sources.seats).toEqual({ state: 'unavailable', pending: null });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const mixed = await readSeats([seat()]);
    expect(mixed.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    expect(mixed.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:devin-review']);
  });

  it('lists journaled handoffs with unconfirmed notices as warn seat-notice items', async () => {
    const inbox = await readSeats([], async () => notices([
      owedNotice(),
      owedNotice({ handoffId: 'h-2', work: { kind: 'node-job', ref: 'job-9' },
        createdAt: new Date(now - 7_200_000).toISOString(), owed: ['owner'], bus: 'duplicate', owner: 'failed' }),
      owedNotice({ handoffId: 'h-3', seatId: 'codex-fast', work: { kind: 'node-job', ref: 'job-3' },
        createdAt: null, owed: ['bus'], owner: undefined }),
    ]));
    const items = inbox.items.filter(i => i.source === 'seats');
    expect(items.map(i => i.id).sort()).toEqual(['seats:notice:codex-fast', 'seats:notice:devin-review']);
    const devin = items.find(i => i.id === 'seats:notice:devin-review')!;
    expect(devin).toMatchObject({
      kind: 'seat-notice', severity: 'warn', blocking: false,
      title: 'Seat devin-review: 3 unconfirmed handoff notices',
      detail: 'bus ×1 (failed) · owner ×2 (halted/failed) · bus-claim queue:RQ-SEAT-1, node-job job-9',
      since: new Date(now - 3_600_000).toISOString(), expiresAt: null,
      act: ['phm bots handoff --seat devin-review --apply', 'phm bots handoffs --apply', 'phm bots handoffs'],
    });
    expect(devin.jobIds).toEqual(['job-9']);
    const codex = items.find(i => i.id === 'seats:notice:codex-fast')!;
    expect(codex).toMatchObject({
      kind: 'seat-notice', title: 'Seat codex-fast: 1 unconfirmed handoff notice',
      detail: 'bus ×1 (failed) · node-job job-3', since: null,
    });
    expect(codex.jobIds).toEqual(['job-3']);
    expect(inbox.sources.seats).toEqual({ state: 'healthy', pending: 2 });
  });

  it('lists pending handoffs and notice debt side by side under the seats source', async () => {
    const inbox = await readSeats([seat()], async () => notices([owedNotice()]));
    const items = inbox.items.filter(i => i.source === 'seats');
    expect(items.map(i => i.id).sort()).toEqual(['seats:devin-review', 'seats:notice:devin-review']);
    expect(items.find(i => i.id === 'seats:devin-review')).toMatchObject({ kind: 'seat-handoff' });
    expect(items.find(i => i.id === 'seats:notice:devin-review')).toMatchObject({ kind: 'seat-notice' });
    expect(inbox.sources.seats).toEqual({ state: 'healthy', pending: 2 });
  });

  it('degrades the seats source when one side cannot be read and stays unavailable when both fail', async () => {
    // The notices read throws: plan items still list as the proven floor.
    const degraded = await readSeats([seat()], () => { throw new Error('boom'); });
    expect(degraded.sources.seats).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:devin-review']);
    // The plan read throws but the notices ledger proves debt: the notice
    // items still list as the floor — the pending-handoff side is unknown.
    const planDown = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readSeatHandoffs: () => { throw new Error('boom'); },
      readSeatNotices: async () => notices([owedNotice()]),
      readRequests: () => ({ status: 'missing', requests: [] }) });
    expect(planDown.sources.seats).toEqual({ state: 'degraded', pending: 1 });
    expect(planDown.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:notice:devin-review']);
    // A notices read that reports 'unavailable' degrades the same way.
    const noticesDown = await readSeats([seat()], async () => ({ status: 'unavailable' }));
    expect(noticesDown.sources.seats).toEqual({ state: 'degraded', pending: 1 });
    // Journal rows the debt read could not name degrade even with both
    // reads otherwise ok — pending stays a stated floor, never a silent 0.
    const skipped = await readSeats([], async () => notices([owedNotice()], 2));
    expect(skipped.sources.seats).toEqual({ state: 'degraded', pending: 1 });
  });

  it('cites notice-debt jobs through the same node-job and claim-key rules as plan items', async () => {
    const feed = { status: 'ok' as const, receipts: 1, skipped: 0, asOf: new Date(now).toISOString(),
      jobs: [{ id: 'RQ-SEAT-1', title: 'fake RQ-SEAT-1', owner: 'agent:peer', to: 'leaders',
        provider: 'codex-cmp' as const, repo: 'ashlrai/phantom', status: 'queued' as const,
        updatedAt: now, claimKeys: ['queue:RQ-SEAT-1'], postId: 'v2-RQ-SEAT-1', statusId: null }] };
    const opts = {
      runsDir, busRoot, now: () => now, readFeed: () => feed,
      readSeatHandoffs: async () => plan([]),
      readSeatNotices: async () => notices([
        owedNotice(),
        owedNotice({ handoffId: 'h-2', seatId: 'codex-fast', work: { kind: 'node-job', ref: 'job-3' },
          owed: ['bus'], owner: undefined }),
      ]),
      readRequests: () => ({ status: 'missing' as const, requests: [] }),
    };
    const inbox = await readUnifiedInbox(opts);
    expect(inbox.items.find(i => i.id === 'seats:notice:devin-review')?.jobIds).toEqual(['RQ-SEAT-1']);
    expect(inbox.items.find(i => i.id === 'seats:notice:codex-fast')?.jobIds).toEqual(['job-3']);
    const byJob = await readUnifiedInbox({ ...opts, filter: { job: 'RQ-SEAT-1' } });
    expect(byJob.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:notice:devin-review']);
    const byNodeJob = await readUnifiedInbox({ ...opts, filter: { job: 'job-3' } });
    expect(byNodeJob.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:notice:codex-fast']);
  });
});

describe('owner-thread awaiting replies in the unified inbox', () => {
  const ownerSettings: OwnerThreadSettings = {
    ...emptyOwnerSettings(),
    owners: { desktop: 'local-owner' },
    confirmed: true,
    team: [{ channel: 'bus', id: 'local-owner' }],
  };
  const ownerOptions = (): OwnerThreadOptions => ({
    runsDir, busRoot, now: () => now, settings: ownerSettings, halted: false, paused: false,
    mailbox: { async accept() { return { status: 'accepted' as const }; } },
  });
  const acceptOwner = (text: string, key: string, at = now) => acceptOwnerInbound(
    { channel: 'desktop', senderId: 'local-owner', text, idempotencyKey: key, at }, ownerOptions());

  it('lists each awaiting inbound as a warn item with thread and reply deep links', async () => {
    await acceptOwner('first owner ping', 'desktop-msg-0001');
    await acceptOwner('second owner ping', 'desktop-msg-0002', now + 1_000);
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'owner-thread');
    expect(items.map(i => i.id).sort()).toEqual(['owner-thread:m1', 'owner-thread:m2']);
    expect(items.find(i => i.id === 'owner-thread:m1')).toMatchObject({
      kind: 'owner-message', severity: 'warn', blocking: false,
      title: 'first owner ping',
      detail: 'via desktop · awaiting recorded reply',
      since: new Date(now).toISOString(),
      expiresAt: null,
      act: ['phm comms thread', 'phm comms send-owner --text "<reply>" --reply-to desktop-msg-0001'],
    });
    expect(inbox.sources['owner-thread']).toEqual({ state: 'healthy', pending: 2 });
  });

  it('clears an item once a recorded reply cites the inbound', async () => {
    await acceptOwner('ping the leader', 'desktop-msg-0001');
    expect((await read()).items.filter(i => i.source === 'owner-thread')).toHaveLength(1);
    // No transports attached: the reply records as refused yet still answers
    // the inbound — the same mark `phm comms status` reports.
    const reply = await sendOwnerReply({ text: 'leader answer', replyTo: 'desktop-msg-0001', idempotencyKey: 'reply-owner-01' }, ownerOptions());
    expect(reply.status).toBe('refused');
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'owner-thread')).toHaveLength(0);
    expect(inbox.sources['owner-thread']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('does not clear the item for a proactive notice', async () => {
    await acceptOwner('still waiting', 'desktop-msg-0001');
    await postOwnerNotice({ text: 'leader line', idempotencyKey: 'notice-owner-01' }, ownerOptions());
    expect((await read()).items.filter(i => i.source === 'owner-thread')).toHaveLength(1);
  });

  it('reports an unreadable thread as unavailable and still lists the other sources', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await read();
    expect(inbox.sources['owner-thread']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-thread')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('degrades on a throwing seam and builds items from a stubbed read', async () => {
    const throwing = await readUnifiedInbox({ runsDir, busRoot, now: () => now, readOwnerAwaiting: () => { throw new Error('boom'); } });
    expect(throwing.sources['owner-thread']).toEqual({ state: 'unavailable', pending: null });
    const stubbed = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readOwnerAwaiting: () => ({ status: 'ok', items: [{
        id: 'm9', idempotencyKey: 'stub-key-0001', channel: 'telegram' as const,
        at: new Date(now - 60_000).toISOString(), text: 'stubbed owner text',
      }], archivesCoverage: { archives: 0, skipped: 0 } }),
    });
    const item = stubbed.items.find(i => i.source === 'owner-thread')!;
    expect(item).toMatchObject({
      id: 'owner-thread:m9', kind: 'owner-message', severity: 'warn',
      title: 'stubbed owner text', detail: 'via telegram · awaiting recorded reply',
      act: ['phm comms thread', 'phm comms send-owner --text "<reply>" --reply-to stub-key-0001'],
    });
    expect(stubbed.sources['owner-thread']).toEqual({ state: 'healthy', pending: 1 });
  });
});

describe('owner-delivery undelivered replies in the unified inbox', () => {
  const ownerSettings: OwnerThreadSettings = {
    ...emptyOwnerSettings(),
    owners: { desktop: 'local-owner' },
    confirmed: true,
    team: [{ channel: 'bus', id: 'local-owner' }],
  };
  const ownerOptions = (over: Partial<OwnerThreadOptions> = {}): OwnerThreadOptions => ({
    runsDir, busRoot, now: () => now, settings: ownerSettings, halted: false, paused: false,
    mailbox: { async accept() { return { status: 'accepted' as const }; } },
    ...over,
  });
  const acceptOwner = (text: string, key: string, at = now) => acceptOwnerInbound(
    { channel: 'desktop', senderId: 'local-owner', text, idempotencyKey: key, at }, ownerOptions());

  it('lists a recorded reply no channel confirmed as a warn item with a resend deep link', async () => {
    await acceptOwner('ping the leader', 'desktop-msg-0001');
    // No transports attached: the reply records as refused on every fanout
    // destination yet still answers the inbound — the delivery gap this lists.
    const reply = await sendOwnerReply({ text: 'leader answer', replyTo: 'desktop-msg-0001', idempotencyKey: 'reply-owner-01' }, ownerOptions());
    expect(reply.status).toBe('refused');
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'owner-delivery');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'owner-delivery:m2', kind: 'owner-reply-undelivered', severity: 'warn', blocking: false,
      title: 'Leader reply undelivered on desktop',
      detail: 'desktop: failed (No transport is attached for this channel.) · "leader answer"',
      since: new Date(now).toISOString(),
      expiresAt: null,
      act: ['phm comms thread', 'phm comms send-owner --reply-to desktop-msg-0001 --idempotency-key reply-owner-01 --text "<same reply text>"'],
    });
    expect(inbox.sources['owner-delivery']).toEqual({ state: 'healthy', pending: 1 });
    // The answered inbound itself stays cleared — the two marks are independent.
    expect(inbox.items.filter(i => i.source === 'owner-thread')).toHaveLength(0);
  });

  it('clears the item once a resend confirms the destination', async () => {
    await acceptOwner('ping the leader', 'desktop-msg-0001');
    await sendOwnerReply({ text: 'leader answer', replyTo: 'desktop-msg-0001', idempotencyKey: 'reply-owner-01' }, ownerOptions());
    expect((await read()).items.filter(i => i.source === 'owner-delivery')).toHaveLength(1);
    const retry = await sendOwnerReply({ text: 'leader answer', replyTo: 'desktop-msg-0001', idempotencyKey: 'reply-owner-01' }, ownerOptions({
      transports: { desktop: { async pull() { return []; }, async deliver() { return { status: 'sent' as const, reason: 'ok' }; } } },
    }));
    expect(retry.status).toBe('sent');
    const inbox = await read();
    expect(inbox.items.filter(i => i.source === 'owner-delivery')).toHaveLength(0);
    expect(inbox.sources['owner-delivery']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('reports an unreadable thread as unavailable and still lists the other sources', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'owner-thread.json'), 'not json', { mode: 0o600 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await read();
    expect(inbox.sources['owner-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-delivery')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('degrades on a throwing seam and builds items from a stubbed read', async () => {
    const throwing = await readUnifiedInbox({ runsDir, busRoot, now: () => now, readOwnerUndelivered: () => { throw new Error('boom'); } });
    expect(throwing.sources['owner-delivery']).toEqual({ state: 'unavailable', pending: null });
    const stubbed = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readOwnerUndelivered: () => ({ status: 'ok', receiptsCoverage: { truncated: false, skipped: 0 }, items: [
        { id: 'm7', idempotencyKey: 'reply-owner-07', replyTo: 'desktop-msg-0007',
          at: new Date(now - 60_000).toISOString(), text: 'stubbed answer',
          destinations: [{ channel: 'telegram' as const, state: 'unknown' as const, reason: null }] },
        { id: 'm8', idempotencyKey: 'reply-owner-08', replyTo: 'not a valid key!',
          at: new Date(now - 30_000).toISOString(), text: 'stubbed answer two',
          destinations: [{ channel: 'slack' as const, state: 'failed' as const, reason: 'stub reason' }] },
      ] }),
    });
    const good = stubbed.items.find(i => i.id === 'owner-delivery:m7')!;
    expect(good).toMatchObject({
      kind: 'owner-reply-undelivered', severity: 'warn', blocking: false,
      title: 'Leader reply undelivered on telegram',
      detail: 'telegram: unknown · "stubbed answer"',
      act: ['phm comms thread', 'phm comms send-owner --reply-to desktop-msg-0007 --idempotency-key reply-owner-07 --text "<same reply text>"'],
    });
    // A replyTo that fails the send-owner shape guard keeps the inspect link only.
    const guarded = stubbed.items.find(i => i.id === 'owner-delivery:m8')!;
    expect(guarded.act).toEqual(['phm comms thread']);
    expect(stubbed.sources['owner-delivery']).toEqual({ state: 'healthy', pending: 2 });
  });

  it('degrades the source when the receipt tail the items fold from is partial', async () => {
    // A truncated or damaged delivery-receipts window means a listed
    // destination's 'delivered' receipt may sit outside the window — the
    // items still list (they are the proven gaps the window did show) but
    // the source reports degraded, never a complete verdict.
    for (const coverage of [{ truncated: true, skipped: 0 }, { truncated: false, skipped: 2 }]) {
      const inbox = await readUnifiedInbox({
        runsDir, busRoot, now: () => now,
        readOwnerUndelivered: () => ({ status: 'ok', receiptsCoverage: coverage, items: [
          { id: 'm9', idempotencyKey: 'reply-owner-09', replyTo: 'desktop-msg-0009',
            at: new Date(now - 60_000).toISOString(), text: 'partial answer',
            destinations: [{ channel: 'desktop' as const, state: 'unknown' as const, reason: null }] },
        ] }),
      });
      expect(inbox.sources['owner-delivery']).toEqual({ state: 'degraded', pending: 1 });
      expect(inbox.items.filter(i => i.source === 'owner-delivery')).toHaveLength(1);
    }
  });
});

describe('owner-reply plan-send ledger in the unified inbox', () => {
  const readReply = (readOwnerReply: UnifiedInboxOptions['readOwnerReply'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readOwnerReply, ...extra });

  const planHeading = '2026-11-21 04:00 ET, Opus leader pass 9';
  const planId = planReplyId(planHeading);
  const planLogEntry = `## ${planHeading}\n**Reply for Mason**: "Update nine\nAll quiet."\n`;
  const writeLeaderFile = (name: string, text: string) => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', name), text, { mode: 0o600 });
  };

  it('lists each pending send once as a warn item resolved through the plan-log read', async () => {
    writeLeaderFile('PLAN-LOG.md', planLogEntry);
    writeLeaderFile('owner-reply.json', JSON.stringify({ [planId]: 'pending', 'plan-bbbbbbbbbbbbbbbb': 'sent' }));
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'owner-reply');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `owner-reply:${planId}`, kind: 'owner-reply-unconfirmed', severity: 'warn', blocking: false,
      title: 'iMessage PLAN-LOG reply unconfirmed',
      since: null, expiresAt: null,
      act: ['phm owner reply --dry-run --json', 'phm fleet owner-live --json'],
    });
    expect(items[0]!.detail).toContain('Update nine All quiet.');
    expect(items[0]!.detail).toContain(planId);
    expect(items[0]!.detail).toContain('2026-11-21 04:00');
    expect(inbox.sources['owner-reply']).toEqual({ state: 'healthy', pending: 1 });
    // The --source/--kind filters see the item like every other source's.
    expect((await read({ filter: { source: 'owner-reply' } })).items.map(i => i.id)).toEqual([`owner-reply:${planId}`]);
    expect((await read({ filter: { kind: 'owner-reply-unconfirmed' } })).items.map(i => i.id)).toEqual([`owner-reply:${planId}`]);
  });

  it('reports an honest unresolved note when the plan-log read no longer holds the reply', async () => {
    const inbox = await readReply(() => ({ status: 'ok' as const, pending: ['plan-0123456789abcdef', 'plan-ffffffffffffffff'], keys: 3 }));
    expect(inbox.sources['owner-reply']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'owner-reply');
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).toMatchObject({ kind: 'owner-reply-unconfirmed', severity: 'warn', blocking: false, since: null, expiresAt: null });
      expect(item.detail).toContain('reply text not in the current plan-log read');
    }
  });

  it('lists nothing for a sent-only ledger and reports a verified-absent file missing', async () => {
    writeLeaderFile('owner-reply.json', JSON.stringify({ [planId]: 'sent' }));
    const settled = await read();
    expect(settled.sources['owner-reply']).toEqual({ state: 'healthy', pending: 0 });
    expect(settled.items.filter(i => i.source === 'owner-reply')).toHaveLength(0);
    rmSync(join(runsDir, 'leader', 'owner-reply.json'));
    const absent = await read();
    expect(absent.sources['owner-reply']).toEqual({ state: 'missing', pending: 0 });
    expect(absent.items.filter(i => i.source === 'owner-reply')).toHaveLength(0);
  });

  it('reports a malformed or shape-invalid ledger unavailable — the pending set stays unknown', async () => {
    for (const text of ['not json', JSON.stringify({ 'not-a-plan-id': 'pending' }), JSON.stringify({ [planId]: 'maybe' })]) {
      writeLeaderFile('owner-reply.json', text);
      writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
      const inbox = await read();
      expect(inbox.sources['owner-reply']).toEqual({ state: 'unavailable', pending: null });
      expect(inbox.items.filter(i => i.source === 'owner-reply')).toHaveLength(0);
      expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
      rmSync(join(runsDir, 'NEEDS-MASON.md'));
    }
  });

  it('degrades to unavailable when the seam throws', async () => {
    const inbox = await read({ readOwnerReply: () => { throw new Error('ledger boom'); } });
    expect(inbox.sources['owner-reply']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-reply')).toHaveLength(0);
  });
});

describe('readUnifiedInbox owner mirror', () => {
  type MirrorRead = NonNullable<UnifiedInboxOptions['readOwnerMirror']>;
  const mirrorEntry = (idempotencyKey: string, message: { id: string; channel: 'desktop' | 'telegram'; direction: 'inbound' | 'outbound'; at: string; text: string } | null) =>
    ({ idempotencyKey, message });
  const mirrorOk = (entries: ReturnType<typeof mirrorEntry>[]) =>
    (): ReturnType<MirrorRead> => ({ status: 'ok', entries });
  const readMirror = (readOwnerMirror: UnifiedInboxOptions['readOwnerMirror'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readOwnerMirror, ...extra });

  it('lists each owed bus mirror as a warn owner-mirror-pending item with inspect deep links', async () => {
    const at = new Date(now - 60_000).toISOString();
    const inbox = await readMirror(mirrorOk([
      mirrorEntry('desktop-msg-0001', { id: 'm3', channel: 'desktop', direction: 'inbound', at, text: 'owner ping while bus was down' }),
      mirrorEntry('reply-owner-01', { id: 'm4', channel: 'desktop', direction: 'outbound', at, text: 'leader answer while bus was down' }),
      mirrorEntry('ghost-msg-0001', null),
    ]));
    expect(inbox.sources['owner-mirror']).toEqual({ state: 'healthy', pending: 3 });
    const live = inbox.items.filter(i => i.source === 'owner-mirror' && i.severity === 'warn');
    expect(live.map(i => i.id).sort()).toEqual(['owner-mirror:m3', 'owner-mirror:m4']);
    expect(live.find(i => i.id === 'owner-mirror:m3')).toMatchObject({
      kind: 'owner-mirror-pending', blocking: false,
      title: 'Owner desktop message awaiting bus mirror',
      since: at, expiresAt: null,
      act: ['phm comms thread', 'phm comms status --json', 'phm agents bus status --json'],
    });
    expect(live.find(i => i.id === 'owner-mirror:m3')!.detail).toContain('owner ping while bus was down');
    expect(live.find(i => i.id === 'owner-mirror:m3')!.detail).toContain('ot-desktop-msg-0001');
    expect(live.find(i => i.id === 'owner-mirror:m4')!.title).toBe('Leader desktop reply awaiting bus mirror');
    // A rotated key resolves no live message: the next write drops that debt
    // unposted, so it lists once as info — never a warn for work that cannot run.
    const stale = inbox.items.find(i => i.id === 'owner-mirror:ghost-msg-0001')!;
    expect(stale).toMatchObject({
      kind: 'owner-mirror-pending', severity: 'info', blocking: false,
      title: 'Rotated owner-thread message still owes a bus mirror',
      since: null, expiresAt: null,
      act: ['phm comms status --json', 'phm comms thread'],
    });
    expect(stale.detail).toContain('drops the debt unposted');
    for (const item of inbox.items.filter(i => i.source === 'owner-mirror')) expect(item.jobIds).toBeUndefined();
  });

  it('reports a verified-empty debt list healthy at a real zero', async () => {
    const inbox = await readMirror(mirrorOk([]));
    expect(inbox.sources['owner-mirror']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-mirror')).toHaveLength(0);
  });

  it('reports an unreadable thread unavailable — the debt set is unknown, never an empty list', async () => {
    const inbox = await readMirror(() => ({ status: 'unavailable' }));
    expect(inbox.sources['owner-mirror']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-mirror')).toHaveLength(0);
  });

  it('degrades to unavailable when the read throws', async () => {
    const inbox = await read({ readOwnerMirror: () => { throw new Error('mirror boom'); } });
    expect(inbox.sources['owner-mirror']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-mirror')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = mirrorOk([mirrorEntry('desktop-msg-0001',
      { id: 'm3', channel: 'desktop', direction: 'inbound', at: new Date(now).toISOString(), text: 'ping' })]);
    const bySource = await readMirror(pending, { filter: { source: 'owner-mirror' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('owner-mirror');
    const byKind = await readMirror(pending, { filter: { kind: 'owner-mirror-pending' } });
    expect(byKind.items.map(i => i.id)).toEqual(['owner-mirror:m3']);
    // A mirror debt names no job — --job never matches it.
    const byJob = await readMirror(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'owner-mirror')).toHaveLength(0);
  });

  it('lists the real pendingMirror debt while the bus is down and clears it on the retrying write', async () => {
    const ownerSettings: OwnerThreadSettings = {
      ...emptyOwnerSettings(),
      owners: { desktop: 'local-owner' },
      confirmed: true,
      team: [{ channel: 'bus', id: 'local-owner' }],
    };
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'x');
    const goodBus = join(root, 'bus-good');
    const ownerOptions = (over: Partial<OwnerThreadOptions> = {}): OwnerThreadOptions => ({
      runsDir, busRoot: join(blocker, 'bus'), now: () => now, settings: ownerSettings, halted: false, paused: false,
      mailbox: { async accept() { return { status: 'accepted' as const }; } },
      ...over,
    });
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'ping while bus down', idempotencyKey: 'desktop-msg-0001', at: now }, ownerOptions());
    // The thread records the inbound fine; only the bus mirror is owed.
    const inbox = await read();
    expect(inbox.sources['owner-mirror']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'owner-mirror')!;
    expect(item).toMatchObject({
      id: 'owner-mirror:m1', kind: 'owner-mirror-pending', severity: 'warn', blocking: false,
      title: 'Owner desktop message awaiting bus mirror', since: new Date(now).toISOString(), expiresAt: null,
    });
    expect(item.detail).toContain('ping while bus down');
    expect(item.detail).toContain('ot-desktop-msg-0001');
    // Recovery: the next thread write retries the owed mirror and the item clears.
    await acceptOwnerInbound({ channel: 'desktop', senderId: 'local-owner', text: 'again', idempotencyKey: 'desktop-msg-0002', at: now + 1_000 },
      ownerOptions({ busRoot: goodBus }));
    const recovered = await read();
    expect(recovered.sources['owner-mirror']).toEqual({ state: 'healthy', pending: 0 });
    expect(recovered.items.filter(i => i.source === 'owner-mirror')).toHaveLength(0);
  });
});

describe('readUnifiedInbox channel mirror', () => {
  const DIGEST = 'a'.repeat(64);
  const receiptRow = (key: string, at: number, mirror?: ChannelReceipt['mirror']) =>
    ({ hash: createHash('sha256').update(`hash-${key}`).digest('hex'), receipt: { at, key, ...(mirror ? { mirror } : {}) } });
  const receiptsOk = (receipts: ReturnType<typeof receiptRow>[]) =>
    (): ChannelReceiptsRead => ({ status: 'ok', receipts });
  const readReceipts = (readChannelReceipts: UnifiedInboxOptions['readChannelReceipts'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readChannelReceipts, ...extra });

  it('lists each owed bus mirror as a warn channel-mirror-pending item with inspect deep links', async () => {
    const at = now - 60_000;
    const inbox = await readReceipts(receiptsOk([
      receiptRow('k1'.padEnd(64, '1'), at, { channel: 'email', pending: true, envelopeDigest: DIGEST }),
      receiptRow('k2'.padEnd(64, '2'), at - 1_000, { channel: 'telegram', pending: true, envelopeDigest: DIGEST }),
      receiptRow('k3'.padEnd(64, '3'), at, { channel: 'desktop', pending: false, envelopeDigest: DIGEST }),
      receiptRow('k4'.padEnd(64, '4'), at),
    ]));
    expect(inbox.sources['channel-mirror']).toEqual({ state: 'healthy', pending: 2 });
    const live = inbox.items.filter(i => i.source === 'channel-mirror');
    expect(live.map(i => i.id).sort()).toEqual(['channel-mirror:' + 'k1'.padEnd(64, '1'), 'channel-mirror:' + 'k2'.padEnd(64, '2')]);
    expect(live.find(i => i.id === 'channel-mirror:' + 'k1'.padEnd(64, '1'))).toMatchObject({
      kind: 'channel-mirror-pending', severity: 'warn', blocking: false,
      title: 'Email message awaiting bus mirror',
      since: new Date(at).toISOString(), expiresAt: new Date(at + 600_000).toISOString(),
      act: ['phm comms inbox read', 'phm agents bus status --json'],
    });
    expect(live.find(i => i.id === 'channel-mirror:' + 'k2'.padEnd(64, '2'))!.title).toBe('Telegram message awaiting bus mirror');
    for (const item of live) {
      expect(item.detail).toContain('bus interjection never confirmed posted');
      expect(item.jobIds).toBeUndefined();
      expect(item.channels).toBeUndefined();
    }
  });

  it('lists info once no retry remains — a closed window or a digest-less legacy receipt', async () => {
    const inbox = await readReceipts(receiptsOk([
      receiptRow('d1'.padEnd(64, '1'), now - 600_001, { channel: 'email', pending: true, envelopeDigest: DIGEST }),
      receiptRow('d2'.padEnd(64, '2'), now - 60_000, { channel: 'mobile', pending: true }),
    ]));
    expect(inbox.sources['channel-mirror']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'channel-mirror');
    const closed = items.find(i => i.id === 'channel-mirror:' + 'd1'.padEnd(64, '1'))!;
    expect(closed).toMatchObject({
      kind: 'channel-mirror-pending', severity: 'info', blocking: false,
      title: 'Email message\'s bus mirror can no longer post',
      since: new Date(now - 600_001).toISOString(), expiresAt: null,
    });
    expect(closed.detail).toContain('dedupe window closed');
    const legacy = items.find(i => i.id === 'channel-mirror:' + 'd2'.padEnd(64, '2'))!;
    expect(legacy).toMatchObject({
      kind: 'channel-mirror-pending', severity: 'info', blocking: false,
      title: 'Mobile message\'s bus mirror can no longer post', expiresAt: null,
    });
    expect(legacy.detail).toContain('envelope-digest');
  });

  it('reports verified-empty and unreadable stores honestly', async () => {
    const missing = await readReceipts(() => ({ status: 'missing' }));
    expect(missing.sources['channel-mirror']).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await readReceipts(() => ({ status: 'unavailable' }));
    expect(unavailable.sources['channel-mirror']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'channel-mirror')).toHaveLength(0);
    const thrown = await read({ readChannelReceipts: () => { throw new Error('receipts boom'); } });
    expect(thrown.sources['channel-mirror']).toEqual({ state: 'unavailable', pending: null });
    const settled = await readReceipts(receiptsOk([
      receiptRow('s1'.padEnd(64, '1'), now - 60_000, { channel: 'email', pending: false, envelopeDigest: DIGEST }),
      receiptRow('s2'.padEnd(64, '2'), now - 60_000),
    ]));
    expect(settled.sources['channel-mirror']).toEqual({ state: 'healthy', pending: 0 });
    expect(settled.items.filter(i => i.source === 'channel-mirror')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = receiptsOk([receiptRow('f1'.padEnd(64, '1'), now - 60_000, { channel: 'email', pending: true, envelopeDigest: DIGEST })]);
    const bySource = await readReceipts(pending, { filter: { source: 'channel-mirror' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('channel-mirror');
    const byKind = await readReceipts(pending, { filter: { kind: 'channel-mirror-pending' } });
    expect(byKind.items.map(i => i.id)).toEqual(['channel-mirror:' + 'f1'.padEnd(64, '1')]);
    const byJob = await readReceipts(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'channel-mirror')).toHaveLength(0);
  });

  it('lists the real pending mirror while the bus publish is down and clears it on the proven resend', async () => {
    const message = { channel: 'email' as const, verifiedSenderId: 'fake-mason', body: 'fake order while bus was down' };
    const options = { runsDir, busRoot, allowedSenderIds: new Set(['fake-mason']), now: () => new Date(now) };
    const first = await createChannelReceiver({ ...options, publish: async () => { throw new Error('fake outage'); } })(message);
    expect(first).toMatchObject({ ok: true, publishState: 'failed', ack: { status: 'accepted' } });
    const inbox = await read();
    expect(inbox.sources['channel-mirror']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'channel-mirror')!;
    expect(item).toMatchObject({
      kind: 'channel-mirror-pending', severity: 'warn', blocking: false,
      title: 'Email message awaiting bus mirror', since: new Date(now).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    });
    expect(item.id).toBe(`channel-mirror:${first.ok ? first.ack.dedupeKey : ''}`);
    // Recovery: an identical resend inside the window republishes the mirror.
    const retry = await createChannelReceiver(options)(message);
    expect(retry).toMatchObject({ ok: true, publishState: 'published', ack: { status: 'duplicate' } });
    const recovered = await read();
    expect(recovered.sources['channel-mirror']).toEqual({ state: 'healthy', pending: 0 });
    expect(recovered.items.filter(i => i.source === 'channel-mirror')).toHaveLength(0);
  });
});

describe('needs-you reply deliveries in the unified inbox', () => {
  const failingInbox = async () => ({ ok: false as const, reason: 'write-failed' as const });
  const deliveryOptions = () => ({ runsDir, bus: { root: busRoot, now: () => now }, now: () => now });

  it('lists a recorded answer not confirmed in the planner inbox with a retry deep link', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Pick a fake color\n');
    const itemId = listNeedsMason({ runsDir })[0]!.id;
    // The durable resolution succeeds but the planner-inbox append fails, so
    // the receipt stays pending — the resolved item itself leaves needs-you.
    const resolved = await resolveNeedsMasonWithInbox(
      { itemId, reply: 'Use fake blue' }, { ...deliveryOptions(), appendInbox: failingInbox });
    expect(resolved).toMatchObject({ ok: true, inbox: 'failed' });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'needs-you-delivery');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `needs-you-delivery:${itemId}`, kind: 'needs-you-delivery', severity: 'warn', blocking: false,
      title: `Needs-you answer ${itemId} not confirmed in the planner inbox`,
      detail: 'via Phantom desktop · "Pick a fake color"',
      since: null, expiresAt: null,
      act: [`phm fleet needs-resolve ${itemId}`, 'phm fleet needs'],
    });
    expect(inbox.sources['needs-you-delivery']).toEqual({ state: 'healthy', pending: 1 });
    // The resolved ledger line is gone from needs-you: one pending thing, one item.
    expect(inbox.sources['needs-you']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(0);
  });

  it('keeps delivered receipts and a missing directory out of the list', async () => {
    // No needs-mason-delivery directory at all: a verified-empty read.
    expect((await read()).sources['needs-you-delivery']).toEqual({ state: 'healthy', pending: 0 });
    writeDelivery(runsDir, 'nm-aaaaaaaaaaaa', { status: 'delivered', message: '', source: 'CLI', cursor: 0, duplicate: false });
    writeDelivery(runsDir, 'nm-bbbbbbbbbbbb', { status: 'pending', message: 'Re needs-you nm-bbbbbbbbbbbb: hi', source: 'CLI', cursor: 0, duplicate: false });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'needs-you-delivery');
    expect(items.map(i => i.id)).toEqual(['needs-you-delivery:nm-bbbbbbbbbbbb']);
    expect(items[0]).toMatchObject({ detail: 'via CLI · ledger text unknown' });
    expect(inbox.sources['needs-you-delivery']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists an unsafe receipt as unreadable with its delivery state unknown', async () => {
    mkdirSync(join(runsDir, 'needs-mason-delivery'), { recursive: true });
    writeFileSync(join(runsDir, 'needs-mason-delivery', 'nm-eeeeeeeeeeee.json'), '{not json');
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'needs-you-delivery:nm-eeeeeeeeeeee')!;
    expect(item).toMatchObject({
      kind: 'needs-you-delivery', severity: 'warn', blocking: false,
      title: 'Needs-you delivery receipt nm-eeeeeeeeeeee unreadable',
      act: ['phm fleet needs'],
    });
    expect(inbox.sources['needs-you-delivery']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('reports an unreadable delivery store as unavailable and still lists the other sources', async () => {
    writeFileSync(join(runsDir, 'needs-mason-delivery'), 'not a dir');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await read();
    expect(inbox.sources['needs-you-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'needs-you-delivery')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('degrades on a throwing seam and builds items from a stubbed read', async () => {
    const throwing = await readUnifiedInbox({ runsDir, busRoot, now: () => now, readNeedsDeliveries: () => { throw new Error('boom'); } });
    expect(throwing.sources['needs-you-delivery']).toEqual({ state: 'unavailable', pending: null });
    const stubbed = await readUnifiedInbox({
      runsDir, busRoot, now: () => now,
      readNeedsDeliveries: () => ({ status: 'ok',
        pending: [
          { itemId: 'nm-0123456789ab', source: 'CLI', text: 'fake question' },
          { itemId: 'nm-111111111111', source: 'Telegram', text: null },
        ],
        unsafe: ['nm-ffffffffffff'], delivered: 2 }),
    });
    const pending = stubbed.items.find(i => i.id === 'needs-you-delivery:nm-0123456789ab')!;
    expect(pending).toMatchObject({
      kind: 'needs-you-delivery', severity: 'warn', blocking: false,
      title: 'Needs-you answer nm-0123456789ab not confirmed in the planner inbox',
      detail: 'via CLI · "fake question"',
      act: ['phm fleet needs-resolve nm-0123456789ab', 'phm fleet needs'],
    });
    // A ledger line the read could not join stays unknown, never guessed.
    const unknown = stubbed.items.find(i => i.id === 'needs-you-delivery:nm-111111111111')!;
    expect(unknown.detail).toBe('via Telegram · ledger text unknown');
    const unsafe = stubbed.items.find(i => i.id === 'needs-you-delivery:nm-ffffffffffff')!;
    expect(unsafe).toMatchObject({
      title: 'Needs-you delivery receipt nm-ffffffffffff unreadable', act: ['phm fleet needs'],
    });
    expect(stubbed.sources['needs-you-delivery']).toEqual({ state: 'healthy', pending: 3 });
  });
});

describe('readUnifiedInbox comms requests', () => {
  const TTL = 48 * 3_600_000;
  const req = (over: Partial<CommsRequest> = {}): CommsRequest => ({
    id: 'req-1', kind: 'manager-approval', type: 'approval',
    text: 'Merge "fake change" → repo? Judged SHIP (v9/c9/s9/a9).',
    options: ['Approve & merge', 'Reject', 'Show diff'],
    status: 'sent',
    createdAt: new Date(now - 3 * 3_600_000).toISOString(),
    sentAt: new Date(now - 2 * 3_600_000).toISOString(),
    ...over,
  });
  const available = (requests: CommsRequest[]): CommsRequestsRead => ({ status: 'available', requests });
  const readReq = (read: () => CommsRequestsRead) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, requestTtlMs: TTL, readRequests: read });

  it('lists a sent approval as a blocking warn with real expiry and deep links', async () => {
    const r = req({ meta: { proposalId: 'prop-m1abc000-000001-abcdef0123456789abcdef' } });
    const inbox = await readReq(() => available([r]));
    const item = inbox.items.find(i => i.id === 'requests:req-1')!;
    expect(item).toMatchObject({
      source: 'requests', kind: 'comms-request', severity: 'warn', blocking: true, priority: 'now',
      title: 'Merge "fake change" → repo? Judged SHIP (v9/c9/s9/a9).',
      detail: 'approval · manager-approval · awaiting reply · 3 options · waiting 2h 0m',
      since: r.sentAt,
      expiresAt: new Date(Date.parse(r.sentAt!) + TTL).toISOString(),
      act: ['phm comms status', 'phm inbox show prop-m1abc000-000001-abcdef0123456789abcdef'],
    });
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 1 });
  });

  it('skips malformed store rows instead of crashing the inbox', async () => {
    const inbox = await readReq(() => available([null as unknown as CommsRequest, req()]));
    const items = inbox.items.filter(i => i.source === 'requests');
    expect(items.map(i => i.id)).toEqual(['requests:req-1']);
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 1 });
  });

  it('lists a pending question as a queued info item and never lists reports or resolved requests', async () => {
    const pending = req({ id: 'req-q', kind: 'leader-question', type: 'question', status: 'pending',
      sentAt: undefined, createdAt: new Date(now - 30 * 60_000).toISOString() });
    const report = req({ id: 'req-r', type: 'report', kind: 'fleet-digest', status: 'pending', options: [], sentAt: undefined });
    const answered = req({ id: 'req-a', status: 'answered' });
    const expired = req({ id: 'req-e', status: 'expired' });
    const inbox = await readReq(() => available([pending, report, answered, expired]));
    const items = inbox.items.filter(i => i.source === 'requests');
    expect(items.map(i => i.id)).toEqual(['requests:req-q']);
    expect(items[0]).toMatchObject({
      severity: 'info', blocking: false, priority: 'this-week',
      detail: 'question · leader-question · queued · 3 options · waiting 30m',
      since: pending.createdAt,
      expiresAt: new Date(Date.parse(pending.createdAt) + TTL).toISOString(),
      act: ['phm comms status'],
    });
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 1 });
  });

  it('notes the live send-failure count on a pending request and never on a sent one', async () => {
    const failing = req({ id: 'req-fail', kind: 'leader-question', type: 'question', status: 'pending',
      sentAt: undefined, sendFailures: 2, createdAt: new Date(now - 30 * 60_000).toISOString() });
    // A sent row's sendFailures is resolved history — it delivered, so the
    // count must not read as a live rejection.
    const sentFailing = req({ id: 'req-sentfail', status: 'sent', sendFailures: 3 });
    const inbox = await readReq(() => available([failing, sentFailing]));
    const pendingItem = inbox.items.find(i => i.id === 'requests:req-fail')!;
    expect(pendingItem.detail).toContain('queued');
    expect(pendingItem.detail).toContain('send failed 2 times');
    const sentItem = inbox.items.find(i => i.id === 'requests:req-sentfail')!;
    expect(sentItem.detail).toContain('awaiting reply');
    expect(sentItem.detail).not.toContain('send failed');
  });

  it('reports missing, unavailable and throwing reads honestly', async () => {
    const missing = await readReq(() => ({ status: 'missing', requests: [] }));
    expect(missing.sources.requests).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await readReq(() => ({ status: 'unavailable', requests: [] }));
    expect(unavailable.sources.requests).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'requests')).toHaveLength(0);
    const throwing = await readReq(() => { throw new Error('boom'); });
    expect(throwing.sources.requests).toEqual({ state: 'unavailable', pending: null });
  });

  it('treats an available-but-empty queue as healthy zero, not missing', async () => {
    const inbox = await readReq(() => available([]));
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 0 });
  });

  it('lists an expired request Mason never received as comms-request-undelivered', async () => {
    const expiredAt = new Date(now - 2 * 3_600_000).toISOString();
    const report = req({ id: 'req-dead', type: 'report', kind: 'fleet-digest', status: 'expired',
      sentAt: undefined, options: [], expiredAt, expiredReason: 'send failed 3 times',
      createdAt: new Date(now - 30 * 3_600_000).toISOString() });
    const question = req({ id: 'req-dead-q', type: 'question', kind: 'leader-question', status: 'expired',
      sentAt: undefined, expiredAt: new Date(now - 3_600_000).toISOString(),
      createdAt: new Date(now - 50 * 3_600_000).toISOString() });
    const inbox = await readReq(() => available([report, question]));
    const items = inbox.items.filter(i => i.source === 'requests');
    expect(items.map(i => i.id).sort()).toEqual(['requests:req-dead', 'requests:req-dead-q']);
    const reportItem = items.find(i => i.id === 'requests:req-dead')!;
    expect(reportItem).toMatchObject({
      kind: 'comms-request-undelivered', severity: 'warn', blocking: false,
      since: expiredAt, expiresAt: new Date(Date.parse(expiredAt) + 7 * 24 * 3_600_000).toISOString(),
    });
    expect(reportItem.detail).toContain('send failed 3 times');
    expect(reportItem.detail).toContain('never delivered');
    expect(reportItem.act[0]).toBe('phm comms requests --status expired --id req-dead --json');
    const questionItem = items.find(i => i.id === 'requests:req-dead-q')!;
    expect(questionItem).toMatchObject({ kind: 'comms-request-undelivered', severity: 'high', blocking: false });
    expect(questionItem.detail).toContain('expired while queued');
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 2 });
  });

  it('never lists an expired request that was delivered, a migration retirement, or one outside the freshness window', async () => {
    const delivered = req({ id: 'req-sent-exp', status: 'expired',
      expiredAt: new Date(now - 3_600_000).toISOString() });
    const migrated = req({ id: 'req-mig', status: 'expired', sentAt: undefined,
      expiredAt: new Date(now - 3_600_000).toISOString(), expiredReason: 'migration: legacy Strategist briefing retired (3.14)' });
    const ancient = req({ id: 'req-old', status: 'expired', sentAt: undefined,
      expiredAt: new Date(now - 8 * 24 * 3_600_000).toISOString() });
    const noStamp = req({ id: 'req-nostamp', status: 'expired', sentAt: undefined, expiredAt: undefined });
    const inbox = await readReq(() => available([delivered, migrated, ancient, noStamp]));
    expect(inbox.items.filter(i => i.source === 'requests')).toHaveLength(0);
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 0 });
  });

  it('counts live and undelivered-expired requests together in the source pending total', async () => {
    const live = req({ id: 'req-live' });
    const dead = req({ id: 'req-dead2', type: 'report', status: 'expired', sentAt: undefined,
      options: [], expiredAt: new Date(now - 3_600_000).toISOString(), expiredReason: 'send failed 3 times' });
    const inbox = await readReq(() => available([live, dead]));
    expect(inbox.sources.requests).toEqual({ state: 'healthy', pending: 2 });
    expect(inbox.items.filter(i => i.source === 'requests').map(i => i.id).sort())
      .toEqual(['requests:req-dead2', 'requests:req-live']);
  });

  it('reports degraded when the store read was windowed — items found still list', async () => {
    const inbox = await readReq(() => ({ status: 'available', requests: [req()], windowed: true }));
    expect(inbox.sources.requests).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'requests').map(i => i.id)).toEqual(['requests:req-1']);
  });

  it('reports degraded with a zero floor when a windowed read found no live requests', async () => {
    const inbox = await readReq(() => ({ status: 'available', requests: [], windowed: true }));
    expect(inbox.sources.requests).toEqual({ state: 'degraded', pending: 0 });
  });

  it('reports degraded when the store read skipped damaged rows — items found still list', async () => {
    const inbox = await readReq(() => ({ status: 'available', requests: [req()], skipped: 2 }));
    expect(inbox.sources.requests).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'requests').map(i => i.id)).toEqual(['requests:req-1']);
  });

  it('reports degraded with a zero floor when a skipped read found no live requests', async () => {
    const inbox = await readReq(() => ({ status: 'available', requests: [], skipped: 1 }));
    expect(inbox.sources.requests).toEqual({ state: 'degraded', pending: 0 });
  });

  it('scrubs secret-shaped request text and never copies option labels', async () => {
    const r = req({ text: 'Approve key sk-abcdefghijklmnop\nnow', options: ['yes', 'no'] });
    const inbox = await readReq(() => available([r]));
    const item = inbox.items.find(i => i.source === 'requests')!;
    expect(item.title).toContain('[REDACTED]');
    expect(item.title).not.toContain('sk-abcdefghijklmnop');
    expect(item.title).not.toMatch(/\n/);
    expect(item.detail).toContain('2 options');
    expect(item.detail).not.toContain('yes');
  });

  it('does not deep-link a proposal id that fails the inbox-show shape guard', async () => {
    const r = req({ meta: { proposalId: 'bad id; touch /tmp/x' } });
    const inbox = await readReq(() => available([r]));
    expect(inbox.items.find(i => i.id === 'requests:req-1')!.act).toEqual(['phm comms status']);
  });

  it('leaves since and expiresAt unknown for an unparseable timestamp', async () => {
    const r = req({ createdAt: 'not-a-date', sentAt: 'also-bad' });
    const inbox = await readReq(() => available([r]));
    const item = inbox.items.find(i => i.id === 'requests:req-1')!;
    expect(item.since).toBeNull();
    expect(item.expiresAt).toBeNull();
    expect(item.detail).toBe('approval · manager-approval · awaiting reply · 3 options');
  });
});

describe('readUnifiedInbox email outbox', () => {
  const config = (over: Partial<EmailDropConfig> = {}): EmailDropConfig => ({
    v: 1, inboxDir: join(root, 'inbox'), outboxDir: join(root, 'outbox'),
    from: ['operator@example.test'], ...over,
  });
  /** A mixed outbox: three stuck artifacts and one row of every non-stuck state. */
  const seedOutbox = (): string => {
    const dir = join(root, 'outbox');
    for (const sub of ['sending', 'sent', 'drafted']) mkdirSync(join(dir, sub), { recursive: true });
    writeFileSync(join(dir, 'queued.reply.eml'), 'To: person@example.com\nSubject: hi\n\nbody\n', { mode: 0o600 });
    writeFileSync(join(dir, 'big.reply.eml'), 'x'.repeat(EMAIL_OUTBOX_MAX_BYTES + 1), { mode: 0o600 });
    writeFileSync(join(dir, 'sending', 'lost.reply.eml'), 'To: person@example.com\nSubject: hi\n\nbody\n', { mode: 0o600 });
    writeFileSync(join(dir, 'sent', 'done.reply.eml'), 'x', { mode: 0o600 });
    writeFileSync(join(dir, 'drafted', 'good.reply.eml'), 'To: person@example.com\nSubject: hi\n\nbody\n', { mode: 0o600 });
    writeFileSync(join(dir, 'drafted', 'broken.reply.eml'), 'Subject: no recipient\n\nbody\n', { mode: 0o600 });
    return dir;
  };

  it('lists only stuck reply artifacts as warn items with the fixed reason and deep links', async () => {
    await writeEmailDropConfig(runsDir, config());
    seedOutbox();
    const inbox = await read();
    expect(inbox.sources['email-outbox']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'email-outbox');
    expect(items).toHaveLength(3);
    expect(items.map(i => i.detail).sort()).toEqual(['reason interrupted-send', 'reason malformed', 'reason oversized']);
    const lost = items.find(i => i.id === outboxId('lost.reply.eml'))!;
    expect(lost).toMatchObject({
      kind: 'email-stuck', severity: 'warn', blocking: false, priority: 'today',
      title: 'Stuck email reply lost.reply.eml',
      since: null, expiresAt: null,
      act: ['phm fleet email-outbox', 'phm comms diagnose --json'],
    });
    // Queued, sent and drafted rows are the send pass's own concern — never items.
    expect(items.some(i => /queued|done|good/.test(i.title))).toBe(false);
  });

  it('resolves the outbox as the sibling of inboxDir when outboxDir is absent', async () => {
    await writeEmailDropConfig(runsDir, { v: 1, inboxDir: join(root, 'inbox'), from: ['operator@example.test'] });
    const dir = join(root, 'outbox'); // join(inboxDir, '..', 'outbox')
    mkdirSync(join(dir, 'sending'), { recursive: true });
    writeFileSync(join(dir, 'sending', 'lost.reply.eml'), 'x', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources['email-outbox']).toEqual({ state: 'healthy', pending: 1 });
    expect(inbox.items.find(i => i.id === outboxId('lost.reply.eml'))).toMatchObject({ kind: 'email-stuck' });
  });

  it('reports missing config, invalid config, a missing outbox and a non-directory outbox honestly', async () => {
    expect((await read()).sources['email-outbox']).toEqual({ state: 'missing', pending: 0 });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'email-drop.json'), '{oops', { mode: 0o600 });
    expect((await read()).sources['email-outbox']).toEqual({ state: 'degraded', pending: 0 });
    await writeEmailDropConfig(runsDir, config({ outboxDir: join(root, 'no-such-outbox') }));
    expect((await read()).sources['email-outbox']).toEqual({ state: 'missing', pending: 0 });
    const file = join(root, 'outbox-is-a-file');
    writeFileSync(file, 'x', { mode: 0o600 });
    await writeEmailDropConfig(runsDir, config({ outboxDir: file }));
    expect((await read()).sources['email-outbox']).toEqual({ state: 'unavailable', pending: null });
  });

  it('builds items from an injected read and reports a throwing seam as unavailable while other sources list', async () => {
    const pinned = { readRequests: () => ({ status: 'missing' as const, requests: [] }) };
    const stubbed = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readEmailOutbox: async () => ({ state: 'healthy', entries: [
        { name: 'a.reply.eml', state: 'stuck', reason: 'oversized' },
        { name: 'b.reply.eml', state: 'queued' },
        { name: 'c.reply.eml', state: 'stuck' },
      ] }),
    });
    const items = stubbed.items.filter(i => i.source === 'email-outbox');
    expect(items.map(i => i.id).sort()).toEqual([outboxId('a.reply.eml'), outboxId('c.reply.eml')].sort());
    expect(items.find(i => i.id === outboxId('c.reply.eml'))!.detail).toBe('reason unknown');
    expect(stubbed.sources['email-outbox']).toEqual({ state: 'healthy', pending: 2 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const throwing = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readEmailOutbox: async () => { throw new Error('boom'); },
    });
    expect(throwing.sources['email-outbox']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('scrubs secret-shaped artifact names out of the whole item', async () => {
    await writeEmailDropConfig(runsDir, config());
    const dir = join(root, 'outbox');
    mkdirSync(join(dir, 'sending'), { recursive: true });
    writeFileSync(join(dir, 'sending', 'sk-abcdefghijklmnop.reply.eml'), 'x', { mode: 0o600 });
    const item = (await read()).items.find(i => i.source === 'email-outbox')!;
    expect(item.title).toContain('[REDACTED]');
    expect(item.title).not.toContain('sk-abcdefghijklmnop');
    expect(item.title).not.toMatch(/\n/);
    // The opaque id and every other field must not echo the artifact name either.
    expect(JSON.stringify(item)).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('readUnifiedInbox email inbox', () => {
  const config = (over: Partial<EmailDropConfig> = {}): EmailDropConfig => ({
    v: 1, inboxDir: join(root, 'drop-inbox'), from: ['operator@example.test'], ...over,
  });
  const dropFile = (dir: string, name: string, at = '2026-11-07T10:00:00Z') => {
    writeFileSync(join(dir, name), 'From: a@b.c\r\n\r\nbody\r\n', { mode: 0o600 });
    const ms = Date.parse(at);
    utimesSync(join(dir, name), ms / 1000, ms / 1000);
  };
  const inboxId = (): string => `email-inbox:${createHash('sha256').update(runsDir).digest('hex').slice(0, 16)}`;

  it('lists the whole unprocessed .eml backlog as one warn item with the real count and newest mtime', async () => {
    const dir = join(root, 'drop-inbox');
    mkdirSync(dir, { recursive: true });
    await writeEmailDropConfig(runsDir, config());
    dropFile(dir, 'old.eml', '2026-11-06T09:00:00Z');
    dropFile(dir, 'new.eml', '2026-11-07T10:00:00Z');
    dropFile(dir, 'notes.txt');
    const inbox = await read();
    expect(inbox.sources['email-inbox']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'email-inbox');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: inboxId(), kind: 'email-inbound', severity: 'warn', blocking: false,
      title: '2 inbound email files awaiting ingestion',
      detail: null, since: '2026-11-07T10:00:00.000Z', expiresAt: null,
      act: ['phm comms email-cycle', 'phm comms diagnose --json'],
    });
    expect(items[0]!.jobIds).toBeUndefined();
  });

  it('reports missing config, invalid config, a missing inbox and a non-directory inbox honestly', async () => {
    expect((await read()).sources['email-inbox']).toEqual({ state: 'missing', pending: 0 });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'email-drop.json'), '{oops', { mode: 0o600 });
    expect((await read()).sources['email-inbox']).toEqual({ state: 'degraded', pending: 0 });
    await writeEmailDropConfig(runsDir, config());
    expect((await read()).sources['email-inbox']).toEqual({ state: 'missing', pending: 0 });
    const file = join(root, 'inbox-is-a-file');
    writeFileSync(file, 'x', { mode: 0o600 });
    await writeEmailDropConfig(runsDir, config({ inboxDir: file }));
    expect((await read()).sources['email-inbox']).toEqual({ state: 'unavailable', pending: null });
  });

  it('degrades an other-writable inbox and annotates a paused config without hiding the count', async () => {
    const dir = join(root, 'drop-inbox');
    mkdirSync(dir, { recursive: true });
    dropFile(dir, 'a.eml');
    await writeEmailDropConfig(runsDir, config());
    chmodSync(dir, 0o777);
    const unsafe = await read();
    expect(unsafe.sources['email-inbox']).toEqual({ state: 'degraded', pending: 1 });
    expect(unsafe.items.find(i => i.source === 'email-inbox')!.detail).toContain('writable by other users');
    chmodSync(dir, 0o700);
    await writeEmailDropConfig(runsDir, config({ enabled: false }));
    const paused = await read();
    expect(paused.sources['email-inbox']).toEqual({ state: 'healthy', pending: 1 });
    expect(paused.items.find(i => i.source === 'email-inbox')!.detail).toContain('enabled:false');
  });

  it('reports an unreadable inbox as unavailable while other sources still list', async () => {
    const dir = join(root, 'drop-inbox');
    mkdirSync(dir, { recursive: true });
    dropFile(dir, 'a.eml');
    await writeEmailDropConfig(runsDir, config());
    chmodSync(dir, 0o000);
    try {
      writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
      const inbox = await read();
      expect(inbox.sources['email-inbox']).toEqual({ state: 'unavailable', pending: null });
      expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it('builds the backlog item from an injected read and reports a throwing seam as unavailable', async () => {
    const pinned = { readRequests: () => ({ status: 'missing' as const, requests: [] }) };
    const stubbed = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readEmailInbox: async () => ({ state: 'healthy', pending: 3, since: '2026-11-07T11:00:00.000Z', unsafe: false, paused: false }),
    });
    const items = stubbed.items.filter(i => i.source === 'email-inbox');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ title: '3 inbound email files awaiting ingestion', since: '2026-11-07T11:00:00.000Z' });
    expect(stubbed.sources['email-inbox']).toEqual({ state: 'healthy', pending: 1 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const throwing = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readEmailInbox: async () => { throw new Error('boom'); },
    });
    expect(throwing.sources['email-inbox']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('never lets a secret-shaped or address-carrying filename reach the item', async () => {
    const dir = join(root, 'drop-inbox');
    mkdirSync(dir, { recursive: true });
    await writeEmailDropConfig(runsDir, config());
    dropFile(dir, 'sk-abcdefghijklmnop@example.com.eml');
    const item = (await read()).items.find(i => i.source === 'email-inbox')!;
    expect(JSON.stringify(item)).not.toContain('sk-abcdefghijklmnop');
    expect(JSON.stringify(item)).not.toContain('example.com.eml');
    expect(item.title).not.toMatch(/\n/);
  });
});

describe('readUnifiedInbox team approvals', () => {
  const approval = (over: Partial<TeamApprovalItem> = {}): TeamApprovalItem => ({
    id: 'ev-abc123',
    kind: 'access',
    summary: 'Access request: repo write on ashlrai/phantom',
    requestedBy: 'agent:claude',
    note: 'needs triage access',
    command: `phm team approve ev-abc123 --team ${DEFAULT_TEAM}`,
    ...over,
  });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
    readInboxProposals: () => ({ state: 'ok' as const, items: [], truncated: false }),
  };

  it('lists pending approvals as blocking warn items with approve/deny links', async () => {
    const teams: string[] = [];
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readTeamApprovals: (team) => {
        teams.push(team);
        return { state: 'ok', items: [
          approval(),
          approval({
            id: 'ev-def456', kind: 'handoff', summary: 'Consequential action: rotate the deploy key',
            requestedBy: 'agent:codex', note: null, command: `phm team approve ev-def456 --team ${DEFAULT_TEAM}`,
          }),
        ] };
      },
    });
    expect(teams).toEqual([DEFAULT_TEAM]);
    expect(inbox.sources['team-approvals']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'team-approvals');
    expect(items).toHaveLength(2);
    const first = items.find(i => i.id === 'team-approvals:ev-abc123')!;
    expect(first).toMatchObject({
      kind: 'team-approval', severity: 'warn', blocking: true, priority: 'now',
      title: 'Access request: repo write on ashlrai/phantom',
      since: null, expiresAt: null,
      act: [
        'phm team approve ev-abc123 --team default',
        'phm team deny ev-abc123 --team default',
        'phm approvals',
      ],
    });
    expect(first.detail).toBe('from agent:claude · "needs triage access"');
    // The projection carries no timestamp, so the item invents none.
    expect(items.find(i => i.id === 'team-approvals:ev-def456')).toMatchObject({
      detail: 'from agent:codex', since: null, expiresAt: null,
    });
  });

  it('reports unavailable on a refused or throwing read while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const refused = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readTeamApprovals: (): Section<TeamApprovalItem> => ({ state: 'unavailable', reason: 'boom', items: [] }),
    });
    expect(refused.sources['team-approvals']).toEqual({ state: 'unavailable', pending: null });
    expect(refused.items.filter(i => i.source === 'team-approvals')).toHaveLength(0);
    expect(refused.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    const throwing = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readTeamApprovals: () => { throw new Error('boom'); },
    });
    expect(throwing.sources['team-approvals']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });
});

describe('readUnifiedInbox inbox proposals', () => {
  const proposal = (over: Partial<ProposalApprovalItem> = {}): ProposalApprovalItem => ({
    id: 'prop-abc123',
    kind: 'outbound-email',
    title: 'Send follow-up to ops@example.com',
    detail: 'subject: fake subject',
    createdAt: '2026-11-06T12:00:00Z',
    partial: false,
    revision: 'approval-v1:abc',
    reviewPath: '/inbox/prop-abc123',
    ...over,
  });
  const section = (
    items: ProposalApprovalItem[],
    over: { state?: 'ok' | 'unavailable'; truncated?: boolean } = {},
  ): Section<ProposalApprovalItem> & { truncated: boolean } => ({
    state: over.state ?? 'ok',
    ...(over.state === 'unavailable' ? { reason: 'boom' } : {}),
    items,
    truncated: over.truncated ?? false,
  });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
    readTeamApprovals: (): Section<TeamApprovalItem> => ({ state: 'ok', items: [] }),
  };
  const readWith = (readInboxProposals: () => Section<ProposalApprovalItem> & { truncated: boolean }) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readInboxProposals });

  it('lists pending proposals as info items with review links and real timestamps', async () => {
    const inbox = await readWith(() => section([
      proposal(),
      proposal({
        id: 'prop-def456', kind: 'channel-post', title: 'Post the launch note', detail: null,
        createdAt: 'not-a-date', partial: true,
      }),
    ]));
    expect(inbox.sources.proposals).toEqual({ state: 'healthy', pending: 2 });
    const first = inbox.items.find(i => i.id === 'proposals:prop-abc123')!;
    expect(first).toMatchObject({
      kind: 'inbox-proposal', severity: 'info', blocking: false,
      title: 'Send follow-up to ops@example.com',
      detail: 'outbound-email proposal — subject: fake subject',
      since: '2026-11-06T12:00:00Z', expiresAt: null,
      act: ['phm inbox show prop-abc123', 'phm inbox approve prop-abc123', 'phm inbox reject prop-abc123'],
    });
    const partial = inbox.items.find(i => i.id === 'proposals:prop-def456')!;
    // A partial capture can be rejected but never approved.
    expect(partial.act).toEqual(['phm inbox show prop-def456', 'phm inbox reject prop-def456']);
    expect(partial.detail).toBe('channel-post proposal · partial capture');
    // An unparseable createdAt stays unknown — never invented.
    expect(partial.since).toBeNull();
  });

  it('keeps only the bare inbox link for a proposal id that fails the shape guard', async () => {
    const inbox = await readWith(() => section([proposal({ id: 'bad id; touch /tmp/x' })]));
    const item = inbox.items.find(i => i.source === 'proposals')!;
    expect(item.act).toEqual(['phm inbox']);
  });

  it('reports degraded on truncated or incomplete reads while listing what it found', async () => {
    const truncated = await readWith(() => section([proposal()], { truncated: true }));
    expect(truncated.sources.proposals).toEqual({ state: 'degraded', pending: 1 });
    expect(truncated.items.filter(i => i.source === 'proposals')).toHaveLength(1);
    const incomplete = await readWith(() => section([proposal()], { state: 'unavailable' }));
    expect(incomplete.sources.proposals).toEqual({ state: 'degraded', pending: 1 });
    expect(incomplete.items.filter(i => i.source === 'proposals')).toHaveLength(1);
  });

  it('reports unavailable on an empty refused read or a throwing seam while other sources list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const refused = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readInboxProposals: () => section([], { state: 'unavailable' }),
    });
    expect(refused.sources.proposals).toEqual({ state: 'unavailable', pending: null });
    expect(refused.items.filter(i => i.source === 'proposals')).toHaveLength(0);
    expect(refused.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    const throwing = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readInboxProposals: () => { throw new Error('boom'); },
    });
    expect(throwing.sources.proposals).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });
});

describe('readUnifiedInbox approvals pins and holds', () => {
  const pin = (over: Partial<StagedPinItem> = {}): StagedPinItem => ({
    name: 'caps-bundle-a1',
    filesTouched: 12,
    truncated: false,
    stagedAt: '2026-11-06T12:00:00Z',
    ageMs: 86_400_000,
    ...over,
  });
  const pinsSection = (
    items: StagedPinItem[],
    over: { state?: 'ok' | 'unavailable' } = {},
  ): Section<StagedPinItem> & { root: string } => ({
    state: over.state ?? 'ok',
    ...(over.state === 'unavailable' ? { reason: 'boom' } : {}),
    root: '/staged',
    items,
  });
  const hold = (over: Partial<HoldItem> = {}): HoldItem => ({
    id: 'hold-billing',
    title: 'Do not touch the billing migration',
    detail: 'Mason is reviewing it by hand',
    since: '2026-11-01',
    ...over,
  });
  const holdsSection = (
    items: HoldItem[],
    over: { state?: 'ok' | 'unavailable'; configured?: boolean } = {},
  ): Section<HoldItem> & { path: string; configured: boolean } => ({
    state: over.state ?? 'ok',
    ...(over.state === 'unavailable' ? { reason: 'boom' } : {}),
    path: '/holds.json',
    configured: over.configured ?? true,
    items,
  });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
    readTeamApprovals: (): Section<TeamApprovalItem> => ({ state: 'ok', items: [] }),
    readInboxProposals: () => ({ state: 'ok' as const, items: [], truncated: false }),
  };
  const readWith = (extra: Partial<UnifiedInboxOptions>) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, ...extra });

  it('lists staged pins as blocking warn items with the approvals deep link', async () => {
    const inbox = await readWith({
      readStagedPins: () => pinsSection([
        pin(),
        pin({ name: 'caps-bundle-b2', filesTouched: 40, truncated: true, stagedAt: 'not-a-date' }),
      ]),
    });
    expect(inbox.sources.pins).toEqual({ state: 'healthy', pending: 2 });
    const first = inbox.items.find(i => i.id === 'pins:caps-bundle-a1')!;
    expect(first).toMatchObject({
      kind: 'staged-pin', severity: 'warn', blocking: true, priority: 'now',
      title: 'Staged pin caps-bundle-a1',
      detail: '12 files under ~/.ashlr-runs/staged — awaiting Security pin',
      since: '2026-11-06T12:00:00Z', expiresAt: null,
      act: ['phm approvals'],
    });
    const second = inbox.items.find(i => i.id === 'pins:caps-bundle-b2')!;
    // A truncated file walk reports a floor, never a guessed exact count.
    expect(second.detail).toBe('40+ files under ~/.ashlr-runs/staged — awaiting Security pin');
    // An unparseable stagedAt stays unknown — never invented.
    expect(second.since).toBeNull();
  });

  it('lists explicit holds as warn items keeping only parseable stamps', async () => {
    const inbox = await readWith({
      readHolds: () => holdsSection([
        hold(),
        hold({ id: 'hold-legacy', title: 'Pause partner API work', detail: null, since: 'last tuesday' }),
      ]),
    });
    expect(inbox.sources.holds).toEqual({ state: 'healthy', pending: 2 });
    const first = inbox.items.find(i => i.id === 'holds:hold-billing')!;
    expect(first).toMatchObject({
      kind: 'explicit-hold', severity: 'warn', blocking: false,
      title: 'On hold: Do not touch the billing migration',
      detail: 'Mason is reviewing it by hand',
      act: ['phm approvals'],
    });
    // A stamp that parses as a time is kept as recorded.
    expect(first.since).toBe('2026-11-01');
    const legacy = inbox.items.find(i => i.id === 'holds:hold-legacy')!;
    expect(legacy.detail).toBeNull();
    // A stamp that cannot be read as a time stays unknown — never invented.
    expect(legacy.since).toBeNull();
  });

  it('reports unavailable on a refused or throwing read while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const refused = await readWith({
      readStagedPins: () => pinsSection([], { state: 'unavailable' }),
      readHolds: () => holdsSection([], { state: 'unavailable' }),
    });
    expect(refused.sources.pins).toEqual({ state: 'unavailable', pending: null });
    expect(refused.sources.holds).toEqual({ state: 'unavailable', pending: null });
    expect(refused.items.filter(i => i.source === 'pins' || i.source === 'holds')).toHaveLength(0);
    expect(refused.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    const throwing = await readWith({
      readStagedPins: () => { throw new Error('boom'); },
      readHolds: () => { throw new Error('boom'); },
    });
    expect(throwing.sources.pins).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.sources.holds).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });
});

describe('readUnifiedInbox slack requests', () => {
  const journalRow = (over: Partial<SlackObservation> = {}): SlackObservation => ({
    at: new Date(now - 30 * 60_000).toISOString(),
    decision: 'ingested',
    channelId: 'C0123ABCD',
    threadTs: '1762000000.000100',
    messageTs: '1762000000.000200',
    bus: 'failed',
    ...over,
  });
  const journal = (entries: SlackObservation[], state: 'ok' | 'missing' | 'degraded' = 'ok'): SlackJournalRead => ({ state, entries });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readSlackJournal: () => SlackJournalRead) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readSlackJournal });

  it('lists failed bus appends as warn items with per-request trace links; every other row stays out', async () => {
    const inbox = await readWith(() => journal([
      journalRow(),
      // A posted append has a durable envelope — the bus source owns it.
      journalRow({ bus: 'posted' }),
      // A duplicate append proves the envelope already exists.
      journalRow({ bus: 'duplicate', messageTs: '1762000000.000300' }),
      // A legacy ingested row carries no bus outcome — ingress unknown, never proven pending here.
      journalRow({ bus: undefined, messageTs: '1762000000.000400' }),
      // Ignored events never reached the bus append path at all.
      journalRow({ decision: 'ignored', reason: 'foreign-team', messageTs: '1762000000.000500' }),
      // An ingested row missing the ids the trace requires emits no row.
      journalRow({ channelId: undefined, messageTs: '1762000000.000600' }),
    ]));
    expect(inbox.sources.slack).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'slack');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'slack:C0123ABCD:1762000000.000200',
      kind: 'slack-request', severity: 'warn', blocking: false,
      title: 'Slack request failed bus ingress',
      detail: 'channel C0123ABCD · thread 1762000000.000100 · message 1762000000.000200 · waiting 30m',
      since: new Date(now - 30 * 60_000).toISOString(), expiresAt: null,
      act: [
        'phm fleet slack-trace --channel C0123ABCD --thread 1762000000.000100 --message 1762000000.000200 --json',
        'phm channels slack status --json',
      ],
    });
    // Journal rows carry author/request ids and never message text; the item
    // must not either.
    expect(JSON.stringify(items[0])).not.toContain('authorId');
    expect(JSON.stringify(items[0])).not.toContain('requestId');
  });

  it('collapses repeated failed ingests of the same message to the newest row', async () => {
    const inbox = await readWith(() => journal([
      journalRow({ at: new Date(now - 90 * 60_000).toISOString() }),
      journalRow({ at: new Date(now - 10 * 60_000).toISOString() }),
      journalRow({ messageTs: '1762000000.000900', threadTs: '1762000000.000800' }),
    ]));
    const items = inbox.items.filter(i => i.source === 'slack');
    expect(items.map(i => i.id).sort()).toEqual([
      'slack:C0123ABCD:1762000000.000200',
      'slack:C0123ABCD:1762000000.000900',
    ]);
    expect(items.find(i => i.id === 'slack:C0123ABCD:1762000000.000200')).toMatchObject({
      since: new Date(now - 10 * 60_000).toISOString(),
      detail: 'channel C0123ABCD · thread 1762000000.000100 · message 1762000000.000200 · waiting 10m',
    });
  });

  it('keeps only the bare trace links when row ids fail the shape guard', async () => {
    const inbox = await readWith(() => journal([
      journalRow({ channelId: 'bad id; touch /tmp/x', threadTs: 'also bad', messageTs: 'worse; rm -rf /' }),
    ]));
    const item = inbox.items.find(i => i.source === 'slack')!;
    expect(item.act).toEqual(['phm fleet slack-trace --json', 'phm channels slack status --json']);
  });

  it('reports the journal state as the source state, never a fabricated healthy', async () => {
    const missing = await readWith(() => journal([], 'missing'));
    expect(missing.sources.slack).toEqual({ state: 'missing', pending: 0 });
    const degraded = await readWith(() => journal([journalRow()], 'degraded'));
    expect(degraded.sources.slack).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'slack')).toHaveLength(1);
  });

  it('reports degraded when an ok journal read omitted valid rows past the projection limit', async () => {
    const inbox = await readWith(() => ({ ...journal([journalRow()]), projectionOmitted: true }));
    // The pending count is a floor over the retained window, not the whole journal.
    expect(inbox.sources.slack).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'slack')).toHaveLength(1);
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackJournal: () => { throw new Error('boom'); },
    });
    expect(inbox.sources.slack).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'slack')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });
});

describe('readUnifiedInbox slack sends', () => {
  const KEY_A = 'a'.repeat(64);
  const KEY_B = 'b'.repeat(64);
  const receipt = (over: Partial<SentReceipt> = {}): SentReceipt => ({
    key: KEY_A, channel: 'C0123ABCD', state: 'attempted',
    thread: '1762000000.000100', ...over,
  });
  const sends = (receipts: SentReceipt[], state: 'ok' | 'missing' | 'degraded' = 'ok'): SlackSendReceiptRead => ({ state, receipts });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readSlackSends: () => SlackSendReceiptRead) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readSlackSends });

  it('lists attempted sends as warn items and keeps proved sends out', async () => {
    const inbox = await readWith(() => sends([
      receipt(),
      // A sent receipt is a proved delivery — history, never pending.
      receipt({ key: KEY_B, state: 'sent', ts: '1762000001.000100' }),
    ]));
    expect(inbox.sources['slack-sends']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'slack-sends');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `slack-sends:${KEY_A}`,
      kind: 'slack-send-unconfirmed', severity: 'warn', blocking: false,
      title: 'Slack send unconfirmed',
      detail: 'channel C0123ABCD · thread 1762000000.000100',
      since: null, expiresAt: null,
      act: [
        'phm channels slack status --json',
        'phm fleet slack-trace --channel C0123ABCD --thread 1762000000.000100 --json',
        'phm channels slack run --seconds 60 --json',
      ],
    });
    // Receipts carry channel/thread/key evidence only — never send text,
    // digests or client ids.
    expect(JSON.stringify(items[0])).not.toContain('digest');
    expect(JSON.stringify(items[0])).not.toContain('clientId');
  });

  it('scopes the trace link to the channel alone when the send carried no thread', async () => {
    const inbox = await readWith(() => sends([receipt({ thread: undefined })]));
    const item = inbox.items.find(i => i.source === 'slack-sends')!;
    expect(item.detail).toBe('channel C0123ABCD');
    expect(item.act).toEqual([
      'phm channels slack status --json',
      'phm fleet slack-trace --channel C0123ABCD --json',
      'phm channels slack run --seconds 60 --json',
    ]);
  });

  it('keeps only the bare reads when receipt ids fail the shape guard', async () => {
    const inbox = await readWith(() => sends([receipt({ channel: 'bad id; touch /tmp/x', thread: 'also bad' })]));
    const item = inbox.items.find(i => i.source === 'slack-sends')!;
    expect(item.act).toEqual([
      'phm channels slack status --json',
      'phm fleet slack-trace --json',
      'phm channels slack run --seconds 60 --json',
    ]);
    expect(item.detail).toBe('channel bad id; touch /tmp/x');
  });

  it('collapses duplicate keys and identical unkeyed rows to one item each', async () => {
    const inbox = await readWith(() => sends([
      receipt(),
      receipt(),
      // A seam row without a store key still lists under a content hash.
      receipt({ key: undefined }),
      receipt({ key: undefined }),
      receipt({ key: undefined, thread: '1762000000.000999' }),
    ]));
    const items = inbox.items.filter(i => i.source === 'slack-sends');
    expect(items).toHaveLength(3);
    expect(items.filter(i => i.id === `slack-sends:${KEY_A}`)).toHaveLength(1);
    expect(new Set(items.map(i => i.id)).size).toBe(3);
  });

  it('reports the send-store state as the source state, never a fabricated healthy', async () => {
    const missing = await readWith(() => sends([], 'missing'));
    expect(missing.sources['slack-sends']).toEqual({ state: 'missing', pending: 0 });
    const degraded = await readWith(() => sends([receipt()], 'degraded'));
    expect(degraded.sources['slack-sends']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'slack-sends')).toHaveLength(1);
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackSends: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['slack-sends']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'slack-sends')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by its own source and kind like every other source', async () => {
    const inbox = await readWith(() => sends([receipt()]));
    const bySource = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackSends: () => sends([receipt()]),
      filter: { source: 'slack-sends' },
    });
    expect(bySource.items.map(i => i.id)).toEqual([`slack-sends:${KEY_A}`]);
    expect(bySource.filter).toEqual({ source: 'slack-sends' });
    const byKind = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackSends: () => sends([receipt()]),
      filter: { kind: 'slack-send-unconfirmed' },
    });
    expect(byKind.items.map(i => i.id)).toEqual([`slack-sends:${KEY_A}`]);
    expect(inbox.items.filter(i => i.kind === 'slack-send-unconfirmed')).toHaveLength(1);
  });
});

describe('readUnifiedInbox slack replies', () => {
  const AT = '2026-11-07T06:00:00.000Z';
  const CH = 'C0123ABCD';
  const THREAD = '1762000000.000100';
  const MSG = '1762000001.000200';
  const row = (over: Partial<SlackTraceRow> = {}): SlackTraceRow => ({
    at: AT, channelId: CH, threadTs: THREAD, messageTs: MSG,
    ingress: 'posted', outcome: 'unanswered', ...over,
  });
  const trace = (rows: SlackTraceRow[], over: Partial<SlackRequestTraceRead> = {}): SlackRequestTraceRead => {
    const counts = { total: rows.length, answered: 0, uncertain: 0, busFailed: 0, unanswered: 0 };
    for (const r of rows) {
      if (r.outcome === 'answered') counts.answered += 1;
      else if (r.outcome === 'uncertain') counts.uncertain += 1;
      else if (r.outcome === 'bus-failed') counts.busFailed += 1;
      else counts.unanswered += 1;
    }
    return { asOf: AT, rows, counts, sources: { journal: 'ok', sends: 'ok' }, ...over };
  };
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readSlackReplies: () => SlackRequestTraceRead) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readSlackReplies });

  it('lists unanswered and proven-uncertain rows as warn items and keeps the rest out', async () => {
    const inbox = await readWith(() => trace([
      row(),
      // An attempted reply receipt is unproven delivery — still pending work.
      row({ messageTs: '1762000002.000300', outcome: 'uncertain' }),
      // Proved deliveries, bus-ingress failures and unverifiable rows are
      // not this source's work: answered stays out, bus-failed stays with
      // the slack source, unverified cannot be certified unanswered.
      row({ messageTs: '1762000003.000400', outcome: 'answered' }),
      row({ messageTs: '1762000004.000500', outcome: 'bus-failed' }),
      row({ messageTs: '1762000005.000600', outcome: 'uncertain', evidence: 'unverified' }),
    ]));
    expect(inbox.sources['slack-replies']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'slack-replies');
    expect(items).toHaveLength(2);
    expect(items.map(i => i.id).sort()).toEqual([
      `slack-replies:${CH}:${MSG}`,
      `slack-replies:${CH}:1762000002.000300`,
    ]);
    const unanswered = items.find(i => i.kind === 'slack-reply-unanswered')!;
    expect(unanswered).toMatchObject({
      severity: 'warn', blocking: false,
      title: 'Slack request unanswered',
      since: AT, expiresAt: null,
      act: [
        `phm fleet slack-trace --channel ${CH} --thread ${THREAD} --message ${MSG} --json`,
        'phm leader inbox --json',
        'phm channels slack status --json',
      ],
    });
    expect(unanswered.detail).toContain(`channel ${CH}`);
    expect(unanswered.detail).toContain(`thread ${THREAD}`);
    expect(unanswered.detail).toContain(`message ${MSG}`);
    const uncertain = items.find(i => i.kind === 'slack-reply-uncertain')!;
    expect(uncertain.title).toBe('Slack reply uncertain');
    // Rows carry channel/thread/message evidence only — never request or
    // reply text.
    for (const item of items) {
      expect(JSON.stringify(item)).not.toContain('text');
      expect(item.expiresAt).toBeNull();
    }
  });

  it('collapses repeated journal rows of one message to the newest verdict', async () => {
    const inbox = await readWith(() => trace([
      row({ at: '2026-11-07T05:00:00.000Z' }),
      row({ at: '2026-11-07T07:00:00.000Z', outcome: 'answered' }),
    ]));
    // The newest row for the message is answered — nothing lists.
    expect(inbox.items.filter(i => i.source === 'slack-replies')).toHaveLength(0);
    const stillOpen = await readWith(() => trace([
      row({ at: '2026-11-07T05:00:00.000Z', outcome: 'answered' }),
      row({ at: '2026-11-07T07:00:00.000Z' }),
    ]));
    const items = stillOpen.items.filter(i => i.source === 'slack-replies');
    expect(items).toHaveLength(1);
    expect(items[0]!.since).toBe('2026-11-07T07:00:00.000Z');
  });

  it('keeps only the bare trace read when row ids fail the shape guard', async () => {
    const inbox = await readWith(() => trace([row({ channelId: 'bad id; touch /tmp/x', threadTs: 'nope', messageTs: 'alsono' })]));
    const item = inbox.items.find(i => i.source === 'slack-replies')!;
    expect(item.act).toEqual([
      'phm fleet slack-trace --json',
      'phm leader inbox --json',
      'phm channels slack status --json',
    ]);
  });

  it('reports degraded when either store read degraded or the journal projection omitted rows', async () => {
    const degradedSends = await readWith(() => trace([row()], { sources: { journal: 'ok', sends: 'degraded' } }));
    expect(degradedSends.sources['slack-replies']).toEqual({ state: 'degraded', pending: 1 });
    const omitted = await readWith(() => trace([row()], { journalProjectionOmitted: true }));
    expect(omitted.sources['slack-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(omitted.items.filter(i => i.source === 'slack-replies')).toHaveLength(1);
  });

  it('reports missing only when both stores are verified absent', async () => {
    const missing = await readWith(() => trace([], { sources: { journal: 'missing', sends: 'missing' } }));
    expect(missing.sources['slack-replies']).toEqual({ state: 'missing', pending: 0 });
    // One store present is still a real read — never a fabricated missing.
    const half = await readWith(() => trace([], { sources: { journal: 'missing', sends: 'ok' } }));
    expect(half.sources['slack-replies']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackReplies: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['slack-replies']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'slack-replies')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by its own source and kinds like every other source', async () => {
    const seam = () => trace([row(), row({ messageTs: '1762000002.000300', outcome: 'uncertain' })]);
    const bySource = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackReplies: seam, filter: { source: 'slack-replies' },
    });
    expect(bySource.items.map(i => i.id).sort()).toEqual([
      `slack-replies:${CH}:${MSG}`,
      `slack-replies:${CH}:1762000002.000300`,
    ]);
    expect(bySource.filter).toEqual({ source: 'slack-replies' });
    const byKind = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackReplies: seam, filter: { kind: 'slack-reply-uncertain' },
    });
    expect(byKind.items.map(i => i.id)).toEqual([`slack-replies:${CH}:1762000002.000300`]);
  });
});

describe('readUnifiedInbox slack outbound', () => {
  const at = (msAgo: number): string => new Date(now - msAgo).toISOString();
  const delivery = (over: Partial<Extract<SlackOutboundRow, { kind: 'delivery' }>> = {}): SlackOutboundRow => ({
    at: at(60_000), kind: 'delivery', status: 'refused',
    reason: 'unsupported-body-kind', topic: 'fleet-ops', envelopeId: 'env-1', ...over,
  });
  const pass = (over: Partial<Extract<SlackOutboundRow, { kind: 'notice-pass' }>> = {}): SlackOutboundRow => ({
    at: at(60_000), kind: 'notice-pass', status: 'board-unavailable', reason: 'board-read-failed',
    planned: 4, sent: 0, failed: 0, skipped: 4, ...over,
  });
  const journal = (entries: SlackOutboundRow[], over: Partial<SlackOutboundRead> = {}): SlackOutboundRead =>
    ({ state: 'ok', entries, ...over });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readSlackOutbound: () => SlackOutboundRead) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readSlackOutbound });

  it('lists adverse delivery and pass outcomes as warn cell items and keeps proved rows out', async () => {
    const inbox = await readWith(() => journal([
      // Two refused sends on one topic+reason fold to a single cell item.
      delivery(),
      delivery({ at: at(30_000), envelopeId: 'env-2' }),
      // A retried send of the same envelope is one event, not two.
      delivery({ at: at(10_000), envelopeId: 'env-1' }),
      // An unproven send on another topic is its own cell.
      delivery({ status: 'uncertain', reason: 'transport-or-storage-unavailable', topic: 'fleet-alerts', envelopeId: 'env-3' }),
      // A halted pass cell.
      pass(),
      pass({ at: at(20_000), reason: 'board-read-failed' }),
      // A degraded pass: completed but recorded failed notices.
      pass({ status: 'completed', reason: undefined, failed: 2, sent: 2, skipped: 0 }),
      // Context rows never list: proved deliveries, dry-run and clean passes.
      delivery({ status: 'sent', reason: undefined, envelopeId: 'env-4' }),
      delivery({ status: 'duplicate', reason: undefined, envelopeId: 'env-5' }),
      pass({ status: 'dry-run', reason: undefined }),
      pass({ status: 'completed', reason: undefined, failed: 0, sent: 4, skipped: 0 }),
    ]));
    expect(inbox.sources['slack-outbound']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'slack-outbound');
    expect(items).toHaveLength(4);
    const refused = items.find(i => i.kind === 'slack-send-refused')!;
    expect(refused).toMatchObject({
      severity: 'warn', blocking: false,
      title: 'Slack sends refused',
      since: at(10_000), expiresAt: null,
      act: ['phm channels slack status --json', 'phm channels slack run --seconds 60 --json', 'phm fleet slack-trace --json'],
    });
    // 3 rows but env-1's retry collapses: 2 distinct sends.
    expect(refused.detail).toContain('3 refused outcomes across 2 distinct sends');
    expect(refused.detail).toContain('topic fleet-ops');
    expect(refused.detail).toContain('reason unsupported-body-kind');
    const uncertain = items.find(i => i.kind === 'slack-send-uncertain')!;
    expect(uncertain.detail).toContain('topic fleet-alerts');
    expect(uncertain.detail).toContain('reason transport-or-storage-unavailable');
    const halted = items.find(i => i.kind === 'slack-notice-halted')!;
    expect(halted).toMatchObject({
      title: 'Slack claim-notice pass halted',
      act: ['phm fleet claim-notices --dry-run --json', 'phm channels slack status --json'],
    });
    expect(halted.detail).toContain('2 claim-notice passes');
    expect(halted.detail).toContain('board-unavailable');
    const degraded = items.find(i => i.kind === 'slack-notice-degraded')!;
    expect(degraded.title).toBe('Slack claim-notice pass degraded');
    expect(degraded.detail).toContain('failed 2');
    expect(degraded.detail).toContain('sent 2');
    // Journal rows carry ids, statuses, reasons, topics and pass tallies
    // only — never message text.
    expect(JSON.stringify(items)).not.toContain('env-1');
  });

  it('keeps cells apart by status, reason and topic and orders newest first', async () => {
    const inbox = await readWith(() => journal([
      delivery({ reason: 'policy-a', topic: 'fleet-ops', envelopeId: 'e1' }),
      delivery({ reason: 'policy-b', topic: 'fleet-ops', envelopeId: 'e2', at: at(50_000) }),
      delivery({ reason: 'policy-a', topic: 'fleet-alerts', envelopeId: 'e3', at: at(40_000) }),
      delivery({ reason: 'policy-a', topic: 'fleet-ops', status: 'uncertain', envelopeId: 'e4', at: at(30_000) }),
    ]));
    const items = inbox.items.filter(i => i.source === 'slack-outbound');
    expect(items).toHaveLength(4);
    // The most recently seen cell sorts first in the pending list.
    expect(items.map(i => i.since)).toEqual([at(30_000), at(40_000), at(50_000), at(60_000)]);
    // Item ids are stable cell identities — counts and timestamps never enter the hash.
    const again = await readWith(() => journal([
      delivery({ reason: 'policy-a', topic: 'fleet-ops', envelopeId: 'e9', at: at(5_000) }),
    ]));
    const stillThere = again.items.filter(i => i.source === 'slack-outbound' && i.kind === 'slack-send-refused');
    expect(stillThere).toHaveLength(1);
    expect(stillThere[0]!.id).toBe(items.find(i => i.kind === 'slack-send-refused' && i.detail?.includes('topic fleet-ops') && i.detail.includes('policy-a'))!.id);
  });

  it('drops rows outside the trailing day and beyond the future-skew allowance', async () => {
    const inbox = await readWith(() => journal([
      delivery({ at: at(24 * 3_600_000 + 60_000), envelopeId: 'old' }),
      delivery({ at: new Date(now + 120_000).toISOString(), envelopeId: 'future' }),
      delivery({ at: at(60_000), envelopeId: 'fresh' }),
    ]));
    const items = inbox.items.filter(i => i.source === 'slack-outbound');
    expect(items).toHaveLength(1);
    expect(items[0]!.detail).toContain('1 refused outcome across 1 distinct send');
    expect(items[0]!.since).toBe(at(60_000));
  });

  it('scrubs and bounds the recorded reason and topic before quoting them', async () => {
    const secret = `sk-ant-api03-${'x'.repeat(24)}`;
    const inbox = await readWith(() => journal([
      delivery({ reason: `policy refused ${secret}`, topic: `fleet-ops ${secret}`, envelopeId: 'e1' }),
      pass({ reason: `halted ${secret}` }),
    ]));
    const items = inbox.items.filter(i => i.source === 'slack-outbound');
    expect(items).toHaveLength(2);
    const text = JSON.stringify(items);
    expect(text).not.toContain(secret);
    expect(text).toContain('[REDACTED]');
  });

  it('reports the journal state as the source state, never a fabricated healthy', async () => {
    const missing = await readWith(() => journal([], { state: 'missing' }));
    expect(missing.sources['slack-outbound']).toEqual({ state: 'missing', pending: 0 });
    const degraded = await readWith(() => journal([delivery()], { state: 'degraded' }));
    expect(degraded.sources['slack-outbound']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'slack-outbound')).toHaveLength(1);
    // An ok read whose bounded projection omitted rows, or that skipped
    // damaged lines, is a floor — degraded, never healthy.
    const omitted = await readWith(() => journal([delivery()], { projectionOmitted: true }));
    expect(omitted.sources['slack-outbound']).toEqual({ state: 'degraded', pending: 1 });
    const skipped = await readWith(() => journal([delivery()], { skipped: 2 }));
    expect(skipped.sources['slack-outbound']).toEqual({ state: 'degraded', pending: 1 });
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackOutbound: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['slack-outbound']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'slack-outbound')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by its own source and kinds like every other source', async () => {
    const seam = () => journal([delivery(), pass()]);
    const bySource = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackOutbound: seam, filter: { source: 'slack-outbound' },
    });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.filter).toEqual({ source: 'slack-outbound' });
    const byKind = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readSlackOutbound: seam, filter: { kind: 'slack-notice-halted' },
    });
    expect(byKind.items.map(i => i.kind)).toEqual(['slack-notice-halted']);
    expect(byKind.items[0]!.title).toBe('Slack claim-notice pass halted');
  });
});

describe('readUnifiedInbox leader deliveries', () => {
  const AT = '2026-11-07T06:00:00.000Z';
  const entry = (over: Partial<LeaderThreadUndeliveredItem> = {}): LeaderThreadUndeliveredItem => ({
    id: 'lt-20261107060000-abc123', at: AT, channel: 'system', kind: 'memo',
    text: 'Memo lm-20261107060000-aaaaaa — Bottleneck: fake bottleneck', telegram: 'failed', attempts: 3, ...over,
  });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readLeaderUndelivered: NonNullable<UnifiedInboxOptions['readLeaderUndelivered']>) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readLeaderUndelivered });
  const ok = (items: LeaderThreadUndeliveredItem[]): LeaderThreadUndeliveredRead => ({ status: 'ok', items });

  it('lists failed and stalled deliveries as warn items naming kind, state and acts', async () => {
    const inbox = await readWith(() => ok([
      entry(),
      entry({ id: 'lt-20261107070000-def456', kind: 'question', channel: 'telegram', telegram: 'pending', attempts: 1, text: 'fake question text' }),
      entry({ id: 'lt-20261107080000-ghi789', kind: 'update', telegram: 'failed', attempts: 1 }),
    ]));
    expect(inbox.sources['leader-delivery']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'leader-delivery');
    expect(items).toHaveLength(3);
    const failed = items.find(i => i.id === 'leader-delivery:lt-20261107060000-abc123')!;
    expect(failed).toMatchObject({
      kind: 'leader-message-undelivered', severity: 'warn', blocking: false,
      title: 'Leader memo Telegram delivery failed',
      detail: 'system · Telegram failed after 3 send attempts · "Memo lm-20261107060000-aaaaaa — Bottleneck: fake bottleneck"',
      since: AT, expiresAt: null,
      act: ['phm channels --json', 'phm comms cycle', 'phm comms send-owner --text "<same message text>"'],
    });
    const stalled = items.find(i => i.id === 'leader-delivery:lt-20261107070000-def456')!;
    expect(stalled).toMatchObject({
      title: 'Leader question Telegram delivery stalled',
      detail: 'telegram · Telegram pending past the 72 h drain window — the comms drain no longer offers it · "fake question text"',
    });
    // Singular attempt count reads correctly.
    expect(items.find(i => i.id === 'leader-delivery:lt-20261107080000-ghi789')!.detail).toContain('failed after 1 send attempt');
  });

  it('scrubs secret-shaped text out of the item detail', async () => {
    const secret = `sk-ant-api03-${'x'.repeat(24)}`;
    const inbox = await readWith(() => ok([entry({ text: `memo mentions ${secret} inline` })]));
    const item = inbox.items.find(i => i.source === 'leader-delivery')!;
    expect(JSON.stringify(item)).not.toContain(secret);
    expect(item.detail).toContain('[REDACTED]');
  });

  it('reports the read state as the source state, never a fabricated healthy', async () => {
    const missing = await readWith(() => ({ status: 'missing' as const, items: [] }));
    expect(missing.sources['leader-delivery']).toEqual({ state: 'missing', pending: 0 });
    const degraded = await readWith(() => ({ status: 'degraded' as const, items: [entry()] }));
    expect(degraded.sources['leader-delivery']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'leader-delivery')).toHaveLength(1);
    const unavailable = await readWith(() => ({ status: 'unavailable' as const, items: [] }));
    expect(unavailable.sources['leader-delivery']).toEqual({ state: 'unavailable', pending: null });
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderUndelivered: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['leader-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'leader-delivery')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by its own source and kind like every other source', async () => {
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderUndelivered: () => ok([entry()]),
      filter: { source: 'leader-delivery' },
    });
    expect(inbox.items.map(i => i.id)).toEqual(['leader-delivery:lt-20261107060000-abc123']);
    expect(inbox.filter).toEqual({ source: 'leader-delivery' });
    const byKind = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderUndelivered: () => ok([entry()]),
      filter: { kind: 'leader-message-undelivered' },
    });
    expect(byKind.items.map(i => i.id)).toEqual(['leader-delivery:lt-20261107060000-abc123']);
    expect(inbox.items.filter(i => i.kind === 'leader-message-undelivered')).toHaveLength(1);
  });
});

describe('readUnifiedInbox leader network', () => {
  const REQ_A = 'a'.repeat(64);
  const REQ_B = 'b'.repeat(64);
  const REQ_C = 'c'.repeat(64);
  const DIGEST_A = 'd'.repeat(64);
  const request = (over: Partial<LeaderNetworkRequestFact> = {}): LeaderNetworkRequestFact => ({
    requestId: REQ_A, channel: 'telegram', to: 'leader',
    receivedAt: now - 3_600_000, text: 'fake owner request',
    inbox: true, bus: true, reply: null, jobIds: [], ...over,
  });
  const digest = (over: Partial<LeaderNetworkDigestFact> = {}): LeaderNetworkDigestFact => ({
    key: DIGEST_A, channel: 'telegram', day: '2026-11-06',
    at: now - 7_200_000, sent: false, attempted: true, ...over,
  });
  const ok = (requests: LeaderNetworkRequestFact[], digests: LeaderNetworkDigestFact[] = []): LeaderNetworkStateRead =>
    ({ status: 'ok', requests, digests });
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
  };
  const readWith = (readLeaderNetwork: NonNullable<UnifiedInboxOptions['readLeaderNetwork']>) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now, ...pinned, readLeaderNetwork });

  it('lists awaiting requests, incomplete ingests, unconfirmed replies and digests; proved routes stay out', async () => {
    const inbox = await readWith(() => ok([
      // Verified owner request fully ingested, unanswered — the leader's queue.
      request(),
      // Same shape but the bus mirror never landed — incomplete, not awaiting.
      request({ requestId: REQ_B, inbox: true, bus: false, text: null }),
      // Reply recorded, delivery attempt ambiguous — reconcile, never retry.
      request({ requestId: REQ_C, reply: { delivered: false, attempted: true, at: now - 1_800_000 } }),
      // Reply recorded but delivery failed non-ambiguously — still pending,
      // the network retries it on the next reply pass.
      request({ requestId: '9'.repeat(64), reply: { delivered: false, attempted: false, at: now - 600_000 } }),
      // Delivered reply and a non-leader route with its bus publish — history.
      request({ requestId: 'e'.repeat(64), reply: { delivered: true, attempted: true, at: now - 900_000 } }),
      request({ requestId: 'f'.repeat(64), to: 'worker', inbox: false, bus: true }),
    ], [digest()]));
    expect(inbox.sources['leader-network']).toEqual({ state: 'healthy', pending: 5 });
    const items = inbox.items.filter(i => i.source === 'leader-network');
    expect(items).toHaveLength(5);
    const awaiting = items.find(i => i.id === `leader-network:request-${REQ_A}`)!;
    expect(awaiting).toMatchObject({
      kind: 'leader-request', severity: 'warn', blocking: false,
      title: 'fake owner request',
      detail: `leader network · via telegram · awaiting reply · received ${new Date(now - 3_600_000).toISOString()}`,
      since: new Date(now - 3_600_000).toISOString(), expiresAt: null,
      act: ['phm leader inbox --json', 'phm comms thread'],
    });
    const incomplete = items.find(i => i.id === `leader-network:incomplete-${REQ_B}`)!;
    expect(incomplete).toMatchObject({
      kind: 'leader-request-incomplete', severity: 'warn', blocking: false,
      title: 'Leader request delivery incomplete via telegram',
      detail: expect.stringContaining('unproven: bus mirror'),
    });
    const unconfirmed = items.find(i => i.id === `leader-network:reply-${REQ_C}`)!;
    expect(unconfirmed).toMatchObject({
      kind: 'leader-reply-unconfirmed', severity: 'warn', blocking: false,
      title: 'Leader reply delivery unconfirmed via telegram',
      detail: expect.stringContaining('delivery outcome unknown — reconcile before retry'),
      since: new Date(now - 1_800_000).toISOString(),
    });
    const retryable = items.find(i => i.id === `leader-network:request-${'9'.repeat(64)}`)!;
    expect(retryable).toMatchObject({
      kind: 'leader-request', severity: 'warn', blocking: false,
      detail: expect.stringContaining('reply recorded'),
    });
    expect(retryable.detail).toContain('delivery incomplete — awaiting retry');
    const digestItem = items.find(i => i.id === `leader-network:digest-${DIGEST_A}`)!;
    expect(digestItem).toMatchObject({
      kind: 'leader-digest-unconfirmed', severity: 'warn', blocking: false,
      title: 'Leader away-digest delivery unconfirmed via telegram',
      detail: expect.stringContaining('day 2026-11-06'),
      act: ['phm leader inbox --json'],
    });
    // A sent digest and an attempted-then-cleared one are proved or retryable.
    const clean = await readWith(() => ok([], [
      digest({ key: '1'.repeat(64), sent: true }),
      digest({ key: '2'.repeat(64), attempted: false }),
    ]));
    expect(clean.items.filter(i => i.source === 'leader-network')).toHaveLength(0);
    expect(clean.sources['leader-network']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('names the missing legs for non-leader routes and leader inbox gaps', async () => {
    const inbox = await readWith(() => ok([
      // Non-leader route: only the bus publish is a required leg.
      request({ requestId: REQ_A, to: 'worker', inbox: false, bus: false }),
      // Leader route missing both legs names both.
      request({ requestId: REQ_B, inbox: false, bus: false, text: 'second fake request' }),
      // Leader route missing only the inbox append.
      request({ requestId: REQ_C, inbox: false, bus: true }),
    ]));
    const items = inbox.items.filter(i => i.source === 'leader-network');
    expect(items).toHaveLength(3);
    expect(items.find(i => i.id === `leader-network:incomplete-${REQ_A}`)!.detail).toContain('unproven: bus publish');
    expect(items.find(i => i.id === `leader-network:incomplete-${REQ_B}`)!.detail).toContain('unproven: inbox append, bus mirror');
    expect(items.find(i => i.id === `leader-network:incomplete-${REQ_C}`)!.detail).toContain('unproven: inbox append');
  });

  it('carries job citations from the request body and never owner identifiers', async () => {
    const inbox = await readWith(() => ok([
      request({ jobIds: ['RQ-LEADER-1', 'RQ-LEADER-2'] }),
    ]));
    const item = inbox.items.find(i => i.source === 'leader-network')!;
    expect(item.jobIds).toEqual(['RQ-LEADER-1', 'RQ-LEADER-2']);
    const serialized = JSON.stringify(item);
    // Route keys are sha256 digests; recipient ids, channel refs and raw
    // envelopes never reach an item.
    expect(serialized).not.toContain('recipient');
    expect(serialized).not.toContain('channelRef');
    expect(serialized).not.toContain('fingerprint');
  });

  it('scrubs secret-shaped request text out of the item title', async () => {
    const secret = `sk-ant-api03-${'x'.repeat(24)}`;
    const inbox = await readWith(() => ok([request({ text: `please rotate ${secret} now` })]));
    const item = inbox.items.find(i => i.source === 'leader-network')!;
    expect(JSON.stringify(item)).not.toContain(secret);
    expect(item.title).toContain('[REDACTED]');
  });

  it('reports the read state as the source state, never a fabricated healthy', async () => {
    const missing = await readWith(() => ({ status: 'missing' as const }));
    expect(missing.sources['leader-network']).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await readWith(() => ({ status: 'unavailable' as const }));
    expect(unavailable.sources['leader-network']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'leader-network')).toHaveLength(0);
  });

  it('reports unavailable on a throwing seam while other sources still list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderNetwork: () => { throw new Error('boom'); },
    });
    expect(inbox.sources['leader-network']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'leader-network')).toHaveLength(0);
    expect(inbox.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by its own source and kind like every other source', async () => {
    const inbox = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderNetwork: () => ok([request(), request({ requestId: REQ_B, inbox: false, bus: true })]),
      filter: { source: 'leader-network' },
    });
    expect(inbox.items.map(i => i.id).sort()).toEqual([
      `leader-network:incomplete-${REQ_B}`, `leader-network:request-${REQ_A}`,
    ]);
    expect(inbox.filter).toEqual({ source: 'leader-network' });
    const byKind = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readLeaderNetwork: () => ok([request()]),
      filter: { kind: 'leader-request' },
    });
    expect(byKind.items.map(i => i.id)).toEqual([`leader-network:request-${REQ_A}`]);
    expect(inbox.items.filter(i => i.kind === 'leader-request')).toHaveLength(1);
  });
});

describe('readUnifiedInbox peer dispatch', () => {
  const queueId = (c: string) => `peer-work-${c.repeat(32)}`;
  const receiptId = (c: string) => `pw-${c.repeat(32)}`;
  const receipt = (over: Record<string, unknown> = {}) => ({
    kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: `queue:${queueId('a')}`,
    queueId: queueId('a'), receiptId: receiptId('b'), outcome: 'admitted',
    peer: 'peer-a', consumer: 'dispatch', digest: 'c'.repeat(64),
    at: now - 3_600_000, ...over,
  });
  /** The journal `consumePeerWork` writes under `<busRoot>/agentnet/` — the default reader's real path. */
  const writeJournal = (receipts: unknown[]) => {
    const dir = join(busRoot, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
  };

  it('lists receipts whose latest outcome was never confirmed sent, and keeps sent ones out', async () => {
    writeJournal([
      // sent trails outcome — the peer still waits on the newer result.
      receipt({ sent: 'reserved' }),
      // sent absent entirely — never published.
      receipt({ outcome: 'complete', queueId: queueId('d'), receiptId: receiptId('e'), claimKey: `queue:${queueId('d')}` }),
      // Latest outcome already published — history, not pending.
      receipt({ outcome: 'failed', reason: 'repo-denied', sent: 'failed', queueId: queueId('f'), receiptId: receiptId('0'), claimKey: `queue:${queueId('f')}` }),
      // Outcome and sent agree — nothing owed.
      receipt({ outcome: 'reserved', sent: 'reserved', queueId: queueId('1'), receiptId: receiptId('2'), claimKey: `queue:${queueId('1')}` }),
    ]);
    const inbox = await read();
    expect(inbox.sources['peer-dispatch']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'peer-dispatch');
    expect(items).toHaveLength(2);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(`peer-dispatch:${receiptId('b')}`)).toMatchObject({
      kind: 'peer-dispatch-result',
      severity: 'warn', blocking: false,
      title: 'peer peer-a awaits admitted result for RQ-PEER-1',
      detail: `consumer dispatch · queue ${queueId('a')} · receipt ${receiptId('b')} · last sent reserved`,
      since: null, expiresAt: null, jobIds: ['RQ-PEER-1'],
      act: ['phm agentnet peers dispatch --apply'],
    });
    expect(byId.get(`peer-dispatch:${receiptId('e')}`)).toMatchObject({
      title: 'peer peer-a awaits complete result for RQ-PEER-1',
      detail: `consumer dispatch · queue ${queueId('d')} · receipt ${receiptId('e')} · last sent none`,
    });
    // Journal fields are callsigns, ids and outcome codes — never message text.
    expect(JSON.stringify(items)).not.toContain('fake work');
  });

  it('keeps one item per receipt id even if a hand-edited journal repeats one', async () => {
    writeJournal([receipt({ sent: 'reserved' }), receipt({ sent: 'reserved' })]);
    const inbox = await read();
    expect(inbox.sources['peer-dispatch']).toEqual({ state: 'healthy', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'peer-dispatch')).toHaveLength(1);
  });

  it('reports the journal state honestly: missing, unreadable, throwing seam', async () => {
    const missing = await read();
    expect(missing.sources['peer-dispatch']).toEqual({ state: 'missing', pending: 0 });

    const dir = join(busRoot, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), '{not json', { mode: 0o600 });
    const degraded = await read();
    expect(degraded.sources['peer-dispatch']).toEqual({ state: 'unavailable', pending: null });
    expect(degraded.items.filter(i => i.source === 'peer-dispatch')).toHaveLength(0);

    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    rmSync(join(dir, 'work-dispatch.json'));
    const throwing = await read({
      readPeerDispatch: () => { throw new Error('boom'); },
    });
    expect(throwing.sources['peer-dispatch']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });

  it('filters by source, kind, job citation and contains like every other source', async () => {
    writeJournal([
      receipt({ sent: 'reserved' }),
      receipt({ jobId: 'RQ-OTHER', sent: 'reserved', queueId: queueId('3'), receiptId: receiptId('4'), claimKey: `queue:${queueId('3')}` }),
    ]);
    const inbox = await read({ filter: { source: 'peer-dispatch' } });
    expect(inbox.total).toBe(2);
    expect(inbox.items.every(i => i.source === 'peer-dispatch' && i.kind === 'peer-dispatch-result')).toBe(true);
    expect(inbox.sources['peer-dispatch']).toEqual({ state: 'healthy', pending: 2 });

    const byJob = await read({ filter: { job: 'RQ-PEER-1' } });
    expect(byJob.items.map(i => i.id)).toEqual([`peer-dispatch:${receiptId('b')}`]);
    expect(byJob.items[0]!.jobIds).toEqual(['RQ-PEER-1']);

    const byKind = await read({ filter: { kind: 'peer-dispatch-result', source: 'peer-dispatch' } });
    expect(byKind.total).toBe(2);
    const byText = await read({ filter: { contains: 'awaits complete' } });
    expect(byText.items).toEqual([]);
    const byPeer = await read({ filter: { contains: 'peer peer-a' } });
    expect(byPeer.items.map(i => i.id).sort()).toEqual([`peer-dispatch:${receiptId('4')}`, `peer-dispatch:${receiptId('b')}`].sort());
  });
});

describe('readUnifiedInbox peer inbox', () => {
  // `root` is assigned in beforeEach, so every path resolves lazily at call time.
  const agentnetDir = () => join(root, 'agentnet');
  const bindingsFile = () => join(agentnetDir(), 'bindings.json');
  const binding = (n: number, expiresAt: number) => ({ callsign: `agent${n}`, lane: `lane-${n}`,
    sessionId: `session-${n}`, sessionHash: n.toString(16).padStart(64, 'a'),
    expiresAt, teamId: 'TTEAM', userId: `UAGENT${n}`, botId: `BAGENT${n}`, topic: 'mesh' });
  /** The bindings file `readPeerBindings` validates — mode 0600 under a private dir; the inbox resolves it through the `agentnetBindings` option, never `busRoot`. */
  const writeBindings = (peers: unknown[]) => {
    mkdirSync(agentnetDir(), { recursive: true, mode: 0o700 });
    writeFileSync(bindingsFile(), JSON.stringify({ version: 1, peers }), { mode: 0o600 });
    return bindingsFile();
  };
  const peerId = (n: number) => `peer-123e4567-e89b-42d3-a456-4266141740${String(n).padStart(2, '0')}`;
  const peerMessage = (id: string, to: string, text = 'ping') => ({ kind: 'peer.message',
    peer: { fromAgent: 'agent0', toAgent: to, kind: 'query', text, refs: [], threadId: id, origin: id, hopCount: 1 } });
  const peerEnvelope = (id: string, to: string, body: unknown = peerMessage(id, to), ttl = 86_400_000) =>
    ({ id, from: 'agent0', to, priority: 'P2', ttl, body });
  /** Post an envelope and return the stored original, its receipt stamp and the digest `sendPeerMessage` writes into the coordination ledger — the ledger admission proof's three parts. */
  const postPeerMail = (id: string, to: string, body?: unknown, at = now, ttl?: number) => {
    expect(appendBusInbox(peerEnvelope(id, to, body, ttl), { root: busRoot, now: () => at }).status).toBe('posted');
    const page = listBusInboxAfter(0, 100, { root: busRoot, now: () => now, includeOriginalEnvelope: true });
    const receipt = page.status === 'ok' ? page.messages.find(m => m.envelope.id === id) : undefined;
    const original = receipt?.originalEnvelope;
    if (receipt === undefined || original === undefined) throw new Error('fixture envelope missing');
    return { original, receivedAt: receipt.receivedAt,
      digest: createHash('sha256').update(JSON.stringify(original)).digest('hex') };
  };
  const writeLedger = (rows: unknown[]) => {
    const dir = join(busRoot, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'coordination.json'), JSON.stringify(rows), { mode: 0o600 });
  };
  const ledgerRow = (id: string, target: string, at: number, digest: string) => ({
    id, fromAgent: 'agent0', target, origin: id, digest, hopCount: 1, threadId: 'thread', at });
  const writeJournal = (receipts: unknown[]) => {
    const dir = join(busRoot, 'agentnet');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'work-dispatch.json'), JSON.stringify({ version: 1, receipts }), { mode: 0o600 });
  };

  it('lists only mail the admission proofs accept, naming the callsigns whose session admits it', async () => {
    // agent2's binding expired: nothing addressed to it can be read back now.
    const bindings = writeBindings([binding(1, now + 60_000), binding(2, now - 1), binding(3, now + 60_000)]);
    const admitted = postPeerMail(peerId(1), 'agent1');
    postPeerMail(peerId(2), 'agent2');
    postPeerMail(peerId(3), 'agent9');
    // Same peer shape but no ledger row: unproven mail never lists.
    postPeerMail(peerId(4), 'agent1');
    // Retained and live (48h TTL) but its ledger row is past the 24h admission
    // window — the send is too old for `peers read` to admit it back.
    const stale = postPeerMail(peerId(5), 'agent1', undefined, now - 25 * 3_600_000, 48 * 3_600_000);
    const forged = postPeerMail(peerId(6), 'agent1');
    writeLedger([
      ledgerRow(admitted.original.id, 'agent1', admitted.receivedAt, admitted.digest),
      // A second live callsign's row admits the same envelope — channel sends write one row per target.
      ledgerRow(admitted.original.id, 'agent3', admitted.receivedAt, admitted.digest),
      ledgerRow(peerId(2), 'agent2', now, 'a'.repeat(64)),
      ledgerRow(peerId(3), 'agent9', now, 'a'.repeat(64)),
      ledgerRow(stale.original.id, 'agent1', stale.receivedAt, stale.digest),
      // Right id, target and instant but a digest the stored body cannot match.
      ledgerRow(forged.original.id, 'agent1', forged.receivedAt, 'a'.repeat(64)),
    ]);
    const inbox = await read({ agentnetBindings: bindings });
    expect(inbox.sources['peer-inbox']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'peer-inbox');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `peer-inbox:${admitted.original.id}`, kind: 'peer-message',
      severity: 'warn', blocking: false,
      title: 'peer.message query agent0->agent1: ping',
      detail: 'admitted for agent1, agent3',
      since: new Date(admitted.receivedAt).toISOString(),
      expiresAt: new Date(admitted.receivedAt + 86_400_000).toISOString(),
      act: [
        `phm agentnet peers read --id ${admitted.original.id}`,
        `phm agents bus show ${admitted.original.id}`,
        'phm agentnet peers read',
      ],
    });
  });

  it('keeps feed-owned bodies under their own source and lists journal-proven work.result replies', async () => {
    const bindings = writeBindings([binding(1, now + 60_000)]);
    const message = postPeerMail(peerId(1), 'agent1');
    // Claimable work and a work.post announcement are admitted too, but the
    // bus source already owns those pending things — one pending thing one item.
    const claimable = postPeerMail(peerId(7), 'agent1', { kind: 'work', text: 'fake claimable' });
    const announced = postPeerMail(peerId(8), 'agent1', { kind: 'work.post', jobId: 'RQ-ANNOUNCED',
      title: 'fake announced job', provider: 'codex-cmp', repo: 'ashlrai/phantom', claimKeys: ['queue:RQ-ANNOUNCED'] });
    // A published work.result reply the feed never lists as an item: the
    // journal's sent outcome is the admission proof.
    const receiptId = `pw-${'a'.repeat(32)}`;
    const resultBody = { kind: 'work.result', jobId: 'RQ-PEER-1', claimKey: 'repo:ashlrai/phantom',
      queueId: `peer-work-${'b'.repeat(32)}`, receiptId, outcome: 'complete' };
    const result = postPeerMail(`${receiptId}-complete`, 'agent1', resultBody);
    writeJournal([{ ...resultBody, peer: 'agent1', consumer: 'agent0',
      digest: 'c'.repeat(64), at: result.receivedAt, sent: 'complete', outcome: 'complete' }]);
    writeLedger([
      ledgerRow(message.original.id, 'agent1', message.receivedAt, message.digest),
      ledgerRow(claimable.original.id, 'agent1', claimable.receivedAt, claimable.digest),
      ledgerRow(announced.original.id, 'agent1', announced.receivedAt, announced.digest),
    ]);
    const inbox = await read({ agentnetBindings: bindings });
    expect(inbox.sources['peer-inbox']).toEqual({ state: 'healthy', pending: 2 });
    const byId = new Map(inbox.items.filter(i => i.source === 'peer-inbox').map(i => [i.id, i]));
    expect([...byId.keys()].sort()).toEqual([`peer-inbox:${message.original.id}`, `peer-inbox:${result.original.id}`].sort());
    expect(byId.get(`peer-inbox:${result.original.id}`)).toMatchObject({
      kind: 'peer-message', severity: 'warn', blocking: false,
      title: 'work.result RQ-PEER-1: complete', jobIds: ['RQ-PEER-1'],
      detail: 'admitted for agent1',
    });
    // The excluded bodies still surface under their owning sources instead.
    expect(inbox.items.some(i => i.source === 'bus' && i.id.includes(claimable.original.id))).toBe(true);
  });

  it('reports missing and unreadable admission inputs honestly, never a fabricated empty', async () => {
    // No bindings file at all: no peer can hold admitted mail — verified missing.
    const missing = await read();
    expect(missing.sources['peer-inbox']).toEqual({ state: 'missing', pending: 0 });

    // Live callsign but no bus store: still verified missing.
    const noStore = await read({ agentnetBindings: writeBindings([binding(1, now + 60_000)]) });
    expect(noStore.sources['peer-inbox']).toEqual({ state: 'missing', pending: 0 });

    // Live callsign, retained mail, corrupt ledger: the read cannot prove
    // anything — unavailable with a null pending, never a ledger-only undercount.
    const bindings = writeBindings([binding(1, now + 60_000)]);
    postPeerMail(peerId(1), 'agent1');
    mkdirSync(join(busRoot, 'agentnet'), { recursive: true, mode: 0o700 });
    writeFileSync(join(busRoot, 'agentnet', 'coordination.json'), '{not json', { mode: 0o600 });
    const degraded = await read({ agentnetBindings: bindings });
    expect(degraded.sources['peer-inbox']).toEqual({ state: 'unavailable', pending: null });
    expect(degraded.items.filter(i => i.source === 'peer-inbox')).toHaveLength(0);

    // Corrupt bindings refuse every peer verb — and this read — the same way.
    writeFileSync(bindingsFile(), '{not json', { mode: 0o600 });
    const corruptBindings = await read({ agentnetBindings: bindings });
    expect(corruptBindings.sources['peer-inbox']).toEqual({ state: 'unavailable', pending: null });

    // A throwing seam reports unavailable while other sources still list.
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const throwing = await read({ agentnetBindings: bindings,
      readPeerInbox: () => { throw new Error('boom'); } });
    expect(throwing.sources['peer-inbox']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);

    // Seam states map through unchanged; a truncated scan degrades.
    const seam = (state: 'missing' | 'available' | 'unavailable', truncated = false) =>
      read({ agentnetBindings: bindings, readPeerInbox: () => ({ state, messages: [], truncated }) });
    expect((await seam('missing')).sources['peer-inbox']).toEqual({ state: 'missing', pending: 0 });
    expect((await seam('unavailable')).sources['peer-inbox']).toEqual({ state: 'unavailable', pending: null });
    expect((await seam('available', true)).sources['peer-inbox']).toEqual({ state: 'degraded', pending: 0 });
    expect((await seam('available')).sources['peer-inbox']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('skips a damaged retained row and still lists admitted peer mail as a floor', async () => {
    const bindings = writeBindings([binding(1, now + 60_000)]);
    const admitted = postPeerMail(peerId(1), 'agent1');
    writeLedger([ledgerRow(admitted.original.id, 'agent1', admitted.receivedAt, admitted.digest)]);
    // One damaged retained row: the tolerant scan skips and counts it, so
    // the admitted item still lists and the source degrades to a stated
    // floor — never the whole peer-inbox read going unavailable the way the
    // strict paged store read did.
    const file = join(busRoot, 'bus-inbox', 'messages.json');
    const snapshot = JSON.parse(readFileSync(file, 'utf8'));
    snapshot.rows.push({ cursor: snapshot.highWater + 1, receivedAt: now, envelope: {} });
    snapshot.highWater += 1;
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    const inbox = await read({ agentnetBindings: bindings });
    expect(inbox.sources['peer-inbox']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'peer-inbox').map(i => i.id))
      .toEqual([`peer-inbox:${admitted.original.id}`]);
    // A damaged file header still fails the whole source — never an invented list.
    writeFileSync(file, 'not json', { mode: 0o600 });
    const corrupt = await read({ agentnetBindings: bindings });
    expect(corrupt.sources['peer-inbox']).toEqual({ state: 'unavailable', pending: null });
  });

  it('filters by source, kind, job citation and contains like every other source', async () => {
    const bindings = writeBindings([binding(1, now + 60_000)]);
    const message = postPeerMail(peerId(1), 'agent1');
    const receiptId = `pw-${'c'.repeat(32)}`;
    const resultBody = { kind: 'work.result', jobId: 'RQ-FILTER', claimKey: 'repo:ashlrai/phantom',
      queueId: `peer-work-${'d'.repeat(32)}`, receiptId, outcome: 'failed', reason: 'repo-denied' };
    const result = postPeerMail(`${receiptId}-failed`, 'agent1', resultBody);
    writeJournal([{ ...resultBody, peer: 'agent1', consumer: 'agent0',
      digest: 'e'.repeat(64), at: result.receivedAt, sent: 'failed', outcome: 'failed' }]);
    writeLedger([ledgerRow(message.original.id, 'agent1', message.receivedAt, message.digest)]);
    const readPeer = (filter: UnifiedInboxOptions['filter']) =>
      read({ agentnetBindings: bindings, filter });

    const bySource = await readPeer({ source: 'peer-inbox' });
    expect(bySource.total).toBe(2);
    expect(bySource.items.every(i => i.source === 'peer-inbox' && i.kind === 'peer-message')).toBe(true);

    const byKind = await readPeer({ kind: 'peer-message', source: 'peer-inbox' });
    expect(byKind.total).toBe(2);

    const byJob = await readPeer({ job: 'RQ-FILTER' });
    const peerJobItems = byJob.items.filter(i => i.source === 'peer-inbox');
    expect(peerJobItems.map(i => i.id)).toEqual([`peer-inbox:${result.original.id}`]);
    expect(peerJobItems[0]!.jobIds).toEqual(['RQ-FILTER']);

    const byText = await readPeer({ contains: 'peer.message query' });
    expect(byText.items.filter(i => i.source === 'peer-inbox').map(i => i.id))
      .toEqual([`peer-inbox:${message.original.id}`]);
    const byOutcome = await readPeer({ contains: 'work.result RQ-FILTER' });
    expect(byOutcome.items.filter(i => i.source === 'peer-inbox').map(i => i.id))
      .toEqual([`peer-inbox:${result.original.id}`]);
  });
});

describe('readUnifiedInbox session handoffs', () => {
  const AT = '2026-11-07T11:00:00.000Z';
  /** A schema-valid `session-handoff.v1` record — the same shape session-handoff-list.test.ts writes. */
  const record = (job: string, over: Record<string, unknown> = {}) => ({
    schema: 'session-handoff.v1', revision: 1, at: AT,
    signal: { kind: 'checkpoint' },
    job, attempt: 'att-1', repo: 'test/fixture', lane: 'codex-personal', model: 'model-a',
    minTier: 'work', needs: ['typescript'], goal: 'Do the fake thing',
    plan: [{ action: 'step 1', state: 'pending' }], filesTouched: ['result'],
    decisions: ['keep it'], evidence: ['e1'], nextAction: 'do step 1', contextDigest: 'ctx',
    repoState: { root: '/fake/host/root', head: 'a'.repeat(40), digest: 'b'.repeat(64), entireCheckpoint: null },
    ...over,
  });
  /** `<runsDir>/handffs/<job>.jsonl` — the default reader's real path, private modes like the writer's. */
  const writeJournal = (job: string, records: object[]) => {
    const dir = join(runsDir, 'handffs');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${job}.jsonl`), records.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  };
  const entry = (over: Partial<SessionHandoffListEntry> = {}): SessionHandoffListEntry => ({
    job: 'RQ-SESS-1', attempt: 'att-1', revision: 1, at: AT,
    lane: 'codex-personal', model: 'model-a', minTier: 'work', repo: 'test/fixture',
    signal: { kind: 'checkpoint' }, needs: ['typescript'], state: 'open', head: 'a'.repeat(40),
    ...over,
  });
  const list = (over: Partial<SessionHandoffList> = {}): SessionHandoffList => ({
    schema: 'session-handoff.list.v1', status: 'ok',
    handoffs: [entry()], unreadable: [], truncated: false, ...over,
  });

  it('lists open checkpoints from real journals with their resume facts', async () => {
    writeJournal('RQ-SESS-1', [record('RQ-SESS-1', { signal: { kind: 'rate-limit', status: 429 } })]);
    writeJournal('RQ-SESS-2', [
      record('RQ-SESS-2', { revision: 1, at: '2026-11-07T10:00:00.000Z' }),
      record('RQ-SESS-2', { revision: 2, at: '2026-11-07T10:30:00.000Z' }),
    ]);
    // A completed journal is retained history, never pending work.
    writeJournal('RQ-SESS-3', [
      record('RQ-SESS-3', { revision: 1 }),
      record('RQ-SESS-3', { revision: 2, signal: { kind: 'completed' },
        plan: [{ action: 'step 1', state: 'done' }] }),
    ]);
    const inbox = await read();
    expect(inbox.sources['session-handoff']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'session-handoff');
    expect(items).toHaveLength(2);
    const byId = new Map(items.map(i => [i.id, i]));
    const failover = byId.get('session-handoff:RQ-SESS-1')!;
    expect(failover).toMatchObject({
      kind: 'session-handoff', severity: 'warn', blocking: false,
      title: 'Session handoff RQ-SESS-1: rate-limit (failover)',
      since: AT, expiresAt: '2026-11-08T11:00:00.000Z', jobIds: ['RQ-SESS-1'],
    });
    expect(failover.detail).toContain('codex-personal');
    expect(failover.detail).toContain('model-a');
    expect(failover.detail).toContain('test/fixture');
    expect(failover.detail).toContain('attempt att-1 rev 1');
    expect(failover.detail).toContain('typescript');
    expect(failover.act[0]).toBe(`phm checkpoint handoff show ${runsDir} RQ-SESS-1`);
    expect(failover.act[1]).toBe(`phm checkpoint handoff list ${runsDir} --state open`);
    // The plain checkpoint lists without the failover marker; its `since`
    // is the latest revision's time, not the first.
    expect(byId.get('session-handoff:RQ-SESS-2')).toMatchObject({
      title: 'Session handoff RQ-SESS-2: checkpoint',
      since: '2026-11-07T10:30:00.000Z', expiresAt: '2026-11-08T10:30:00.000Z',
    });
    expect(byId.has('session-handoff:RQ-SESS-3')).toBe(false);
  });

  it('reports missing, degraded and unavailable honestly, never an empty pass-off', async () => {
    const missing = await read();
    expect(missing.sources['session-handoff']).toEqual({ state: 'missing', pending: 0 });

    // A corrupt journal degrades the source but the readable one still lists.
    writeJournal('RQ-SESS-1', [record('RQ-SESS-1')]);
    const dir = join(runsDir, 'handffs');
    writeFileSync(join(dir, 'RQ-BAD.jsonl'), 'not json at all\n', { mode: 0o600 });
    const degraded = await read();
    expect(degraded.sources['session-handoff']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'session-handoff')).toHaveLength(1);

    const throwing = await read({
      readSessionHandoffs: () => { throw new Error('boom'); },
    });
    expect(throwing.sources['session-handoff']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'session-handoff')).toHaveLength(0);

    const unavailable = await read({ readSessionHandoffs: () => ({ ...list(), status: 'unavailable' as const, handoffs: null, unreadable: null }) });
    expect(unavailable.sources['session-handoff']).toEqual({ state: 'unavailable', pending: null });
  });

  it('degrades on a truncated scan and on seam entries outside the open state', async () => {
    const truncated = await read({ readSessionHandoffs: () => ({ ...list(), truncated: true }) });
    expect(truncated.sources['session-handoff']).toEqual({ state: 'degraded', pending: 1 });

    const mixed = await read({
      readSessionHandoffs: () => list({ handoffs: [
        entry(),
        entry({ job: 'RQ-SESS-DONE', state: 'completed', signal: { kind: 'completed' } }),
      ] }),
    });
    expect(mixed.sources['session-handoff']).toEqual({ state: 'healthy', pending: 1 });
    expect(mixed.items.filter(i => i.source === 'session-handoff').map(i => i.id)).toEqual(['session-handoff:RQ-SESS-1']);
  });

  it('filters by source, kind, job citation, time window and contains like every other source', async () => {
    writeJournal('RQ-SESS-1', [record('RQ-SESS-1', { signal: { kind: 'rate-limit', status: 429 } })]);
    writeJournal('RQ-SESS-2', [record('RQ-SESS-2', { at: '2026-11-07T09:00:00.000Z' })]);
    const inbox = await read({ filter: { source: 'session-handoff' } });
    expect(inbox.total).toBe(2);
    expect(inbox.items.every(i => i.source === 'session-handoff' && i.kind === 'session-handoff')).toBe(true);
    expect(inbox.sources['session-handoff']).toEqual({ state: 'healthy', pending: 2 });

    const byJob = await read({ filter: { job: 'RQ-SESS-1' } });
    expect(byJob.items.map(i => i.id)).toEqual(['session-handoff:RQ-SESS-1']);

    const byKind = await read({ filter: { kind: 'session-handoff' } });
    expect(byKind.total).toBe(2);

    const bySince = await read({ filter: { since: Date.parse('2026-11-07T10:00:00.000Z') } });
    expect(bySince.items.map(i => i.id)).toEqual(['session-handoff:RQ-SESS-1']);
    const byBefore = await read({ filter: { before: Date.parse('2026-11-07T10:00:00.000Z') } });
    expect(byBefore.items.map(i => i.id)).toEqual(['session-handoff:RQ-SESS-2']);

    const byLane = await read({ filter: { contains: 'codex-personal' } });
    expect(byLane.items.map(i => i.id).sort()).toEqual(['session-handoff:RQ-SESS-1', 'session-handoff:RQ-SESS-2']);
    const byFailover = await read({ filter: { contains: 'failover' } });
    expect(byFailover.items.map(i => i.id)).toEqual(['session-handoff:RQ-SESS-1']);
  });
});

describe('readUnifiedInbox org outbox', () => {
  const STORE_ID = '123e4567-e89b-42d3-a456-426614174000';
  const role = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: `fake role ${id}`, charter: 'fake charter',
    tier: 'WORKER_SESSION', reportsTo: 'orch', status: 'active', scope: 'engineering',
    needs: [], laneAffinities: [],
    budget: { tokens: 100, sessions: 2, maxCostClass: 'local' },
    sizing: { batchDepth: 10, fanOut: 2 },
    sessionId: null, ...over,
  });
  // A chart `validateChart` accepts: one active leader, one orchestrator
  // under it, workers under the orchestrator inside its budget ceiling.
  const agents = [
    role('leader', { tier: 'LEADER', reportsTo: null, budget: { tokens: 1000, sessions: 10, maxCostClass: 'local' }, sizing: { batchDepth: 10, fanOut: 8 } }),
    role('orch', { tier: 'ORCHESTRATOR', reportsTo: 'leader', budget: { tokens: 500, sessions: 5, maxCostClass: 'local' }, sizing: { batchDepth: 10, fanOut: 4 } }),
  ];
  const entry = (revision: number, edits: unknown[], over: Record<string, unknown> = {}) => ({
    revision, at: `2026-11-07T10:0${revision}:00.000Z`,
    proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: revision - 1,
      change: { kind: 'upsert', role: role(`worker-${revision}`) } },
    applied: true, edits, busDelivered: false, ...over,
  });
  const plane = (ledger: unknown[], over: Record<string, unknown> = {}) => ({
    schema: 'org.agents.v1', storeId: STORE_ID, revision: ledger.length,
    agents, ledger, ...over,
  });
  /** The store `readAgentPlane` reads — `<runsDir>/org/agents.json`, private-file gated. */
  const writePlane = (value: unknown) => {
    const dir = join(runsDir, 'org');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'agents.json'), typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
  };

  it('lists ledger edits the bus never received and keeps delivered ones out', async () => {
    writePlane(plane([
      // Delivered — history, not pending.
      entry(1, [{ before: null, after: role('worker-1') }], { busDelivered: true }),
      // Undelivered upsert — one pending org.membership event.
      entry(2, [{ before: null, after: role('worker-2') }]),
      // Undelivered retire edit — after null means status retired, role is the before row.
      entry(3, [{ before: role('worker-3'), after: null }], {
        proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: 2, change: { kind: 'retire', id: 'worker-3' } },
      }),
    ]));
    const inbox = await read();
    expect(inbox.sources['org-outbox']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'org-outbox');
    expect(items).toHaveLength(2);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(`org-outbox:org-${STORE_ID}-2-worker-2`)).toMatchObject({
      kind: 'org-membership', severity: 'warn', blocking: false,
      title: 'org role worker-2 (WORKER_SESSION active) awaits bus delivery',
      detail: `rev 2 · proposed by leader · event org-${STORE_ID}-2-worker-2`,
      since: '2026-11-07T10:02:00.000Z', expiresAt: null,
      act: ['phm fleet org-sync --apply', 'phm fleet org-board'],
    });
    expect(byId.get(`org-outbox:org-${STORE_ID}-3-worker-3`)).toMatchObject({
      title: 'org role worker-3 (WORKER_SESSION retired) awaits bus delivery',
      detail: `rev 3 · proposed by leader · event org-${STORE_ID}-3-worker-3`,
      since: '2026-11-07T10:03:00.000Z',
    });
    // Ledger fields are callsigns, role ids and revisions — never charters or reasons.
    expect(JSON.stringify(items)).not.toContain('fake charter');
    expect(JSON.stringify(items)).not.toContain('fake reason');
  });

  it('keeps one item per (revision, role) event id even if edits repeat a role', async () => {
    writePlane(plane([
      entry(1, [
        { before: null, after: role('worker-1') },
        { before: role('worker-1'), after: role('worker-1', { status: 'retired' }) },
      ]),
      // Same role in a later revision is a different stable event id — still pending.
      entry(2, [{ before: role('worker-1', { status: 'retired' }), after: null }], {
        proposal: { actor: 'leader', reason: 'fake reason', expectedRevision: 1, change: { kind: 'retire', id: 'worker-1' } },
      }),
    ]));
    const inbox = await read();
    expect(inbox.sources['org-outbox']).toEqual({ state: 'healthy', pending: 2 });
    expect(inbox.items.filter(i => i.source === 'org-outbox').map(i => i.id).sort())
      .toEqual([`org-outbox:org-${STORE_ID}-1-worker-1`, `org-outbox:org-${STORE_ID}-2-worker-1`]);
  });

  it('reports the store state honestly: missing, unreadable, invalid, throwing seam', async () => {
    const missing = await read();
    expect(missing.sources['org-outbox']).toEqual({ state: 'missing', pending: 0 });

    writePlane('{not json');
    const degraded = await read();
    expect(degraded.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });
    expect(degraded.items.filter(i => i.source === 'org-outbox')).toHaveLength(0);

    // A chart validateChart refuses — a second leader — is unavailable, never a partial backlog.
    writePlane(plane([entry(1, [{ before: null, after: role('worker-1') }])], {
      agents: [...agents, role('leader2', { tier: 'LEADER', reportsTo: null })],
    }));
    const badChart = await read();
    expect(badChart.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });

    // A non-contiguous ledger is refused exactly like readAgentPlane refuses it.
    writePlane(plane([entry(2, [{ before: null, after: role('worker-2') }])]));
    const badLedger = await read();
    expect(badLedger.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });

    // An undelivered edit with neither before nor after is one envelopes() cannot
    // form — the apply pass would crash on it, so the read reports unavailable.
    writePlane(plane([entry(1, [{ before: null, after: null }])]));
    const noRole = await read();
    expect(noRole.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });

    // Secret-shaped content anywhere in the store trips the same assertMetadata gate.
    writePlane(plane([entry(1, [{ before: null, after: role('worker-1') }])], {
      agents: agents.map(a => a.id === 'orch' ? { ...a, charter: 'token sk-ant-api03-' + 'x'.repeat(30) } : a),
    }));
    const secret = await read();
    expect(secret.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });

    rmSync(join(runsDir, 'org', 'agents.json'));
    const throwing = await read({
      readOrgOutbox: () => { throw new Error('boom'); },
    });
    expect(throwing.sources['org-outbox']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'org-outbox')).toHaveLength(0);
  });

  it('filters by source, kind, contains and never matches --job (no job citation)', async () => {
    writePlane(plane([
      entry(1, [{ before: null, after: role('worker-1') }]),
      entry(2, [{ before: null, after: role('worker-2') }]),
    ]));
    const bySource = await read({ filter: { source: 'org-outbox' } });
    expect(bySource.total).toBe(2);
    expect(bySource.items.every(i => i.source === 'org-outbox' && i.kind === 'org-membership')).toBe(true);
    expect(bySource.sources['org-outbox']).toEqual({ state: 'healthy', pending: 2 });

    const byKind = await read({ filter: { kind: 'org-membership', source: 'org-outbox' } });
    expect(byKind.total).toBe(2);

    const byText = await read({ filter: { contains: 'worker-2' } });
    expect(byText.items.map(i => i.id)).toEqual([`org-outbox:org-${STORE_ID}-2-worker-2`]);

    // Org events name no job — a --job filter never pulls one in.
    const byJob = await read({ filter: { job: 'RQ-ANYTHING' } });
    expect(byJob.items.filter(i => i.source === 'org-outbox')).toHaveLength(0);
  });
});

describe('readUnifiedInbox teammate tasks', () => {
  const ledgerDir = () => join(runsDir, 'imessage');
  let taskSeq = 0;
  /** A schema-valid stored task row; `over` replaces fields (undefined drops the key). */
  const task = (over: Record<string, unknown> = {}) => {
    taskSeq += 1;
    return {
      jobId: `RQ-TT-${taskSeq}`, peer: 'dot', kind: 'research', scope: 'fake scope',
      repo: 'ashlrai/phantom', prRefs: [], format: 'fake format',
      deadline: new Date(now + 3_600_000).toISOString(),
      token: taskSeq.toString(16).padStart(32, '0'),
      createdAt: now - 600_000, state: 'pending', attemptedAt: now - 300_000,
      receipt: { rowid: 1000 + taskSeq * 10, sent: true, delivered: true, error: 0 },
      metrics: ['launch'], settled: false, ...over,
    };
  };
  const writeLedger = (tasks: unknown[]) => {
    mkdirSync(ledgerDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir(), 'teammate-tasks.json'),
      JSON.stringify({ v: 1, tasks, attempts: { dot: [], instinct: [] } }), { mode: 0o600 });
  };
  const pinned = {
    readRequests: () => ({ status: 'missing' as const, requests: [] }),
    readInboxProposals: () => ({ state: 'ok' as const, items: [], truncated: false }),
    readTeamApprovals: (): Section<TeamApprovalItem> => ({ state: 'ok', items: [] }),
  };

  it('lists unsettled tasks by state with honest severity, times and acts', async () => {
    writeLedger([
      task({ jobId: 'RQ-TT-QUEUED', state: 'queued', attemptedAt: undefined, receipt: undefined }),
      task({ jobId: 'RQ-TT-SENDING', state: 'sending', receipt: undefined }),
      task({ jobId: 'RQ-TT-PENDING' }),
      task({ jobId: 'RQ-TT-OVERDUE', deadline: new Date(now - 3_600_000).toISOString() }),
      task({ jobId: 'RQ-TT-REPLIED', state: 'replied',
        result: { rowid: 7777, status: 'DONE', summary: 'fake peer summary', at: now - 60_000 } }),
      task({ jobId: 'RQ-TT-EXPIRED', state: 'expired', deadline: new Date(now - 60_000).toISOString() }),
      task({ jobId: 'RQ-TT-DONE', state: 'replied', settled: true,
        result: { rowid: 7778, status: 'DONE', summary: 'fake peer summary', at: now - 120_000 } }),
      task({ jobId: 'RQ-TT-CANCEL', state: 'cancelled', attemptedAt: undefined, receipt: undefined, metrics: [] }),
    ]);
    const inbox = await read();
    expect(inbox.sources['teammate-tasks']).toEqual({ state: 'healthy', pending: 6 });
    const items = inbox.items.filter(i => i.source === 'teammate-tasks');
    expect(items.map(i => i.id).sort()).toEqual([
      'teammate-tasks:RQ-TT-EXPIRED', 'teammate-tasks:RQ-TT-OVERDUE', 'teammate-tasks:RQ-TT-PENDING',
      'teammate-tasks:RQ-TT-QUEUED', 'teammate-tasks:RQ-TT-REPLIED', 'teammate-tasks:RQ-TT-SENDING',
    ].sort());
    const byId = (id: string) => items.find(i => i.id === `teammate-tasks:${id}`)!;
    const acts = (id: string) => ['phm fleet imessage-tasks dispatch --apply', `phm fleet imessage-tasks list --job ${id}`];
    expect(byId('RQ-TT-QUEUED')).toMatchObject({
      kind: 'teammate-task', severity: 'info', blocking: false,
      title: 'teammate dot research RQ-TT-QUEUED',
      detail: 'ashlrai/phantom · reserved, awaiting dispatch · due in 1h 0m',
      since: '2026-11-07T11:50:00.000Z', expiresAt: '2026-11-07T13:00:00.000Z', act: acts('RQ-TT-QUEUED'),
    });
    expect(byId('RQ-TT-SENDING')).toMatchObject({
      severity: 'warn', detail: 'ashlrai/phantom · send in flight, awaiting reconcile · due in 1h 0m',
      since: '2026-11-07T11:55:00.000Z', expiresAt: '2026-11-07T13:00:00.000Z',
    });
    expect(byId('RQ-TT-PENDING')).toMatchObject({
      severity: 'info', detail: 'ashlrai/phantom · awaiting peer result · due in 1h 0m',
      since: '2026-11-07T11:55:00.000Z', expiresAt: '2026-11-07T13:00:00.000Z',
    });
    expect(byId('RQ-TT-OVERDUE')).toMatchObject({
      severity: 'warn', detail: 'ashlrai/phantom · awaiting peer result · overdue 1h 0m',
      expiresAt: '2026-11-07T11:00:00.000Z',
    });
    expect(byId('RQ-TT-REPLIED')).toMatchObject({
      severity: 'warn',
      detail: 'ashlrai/phantom · peer reported DONE, settle owed · peer-reported, unverified',
      since: '2026-11-07T11:59:00.000Z', expiresAt: null,
    });
    expect(byId('RQ-TT-EXPIRED')).toMatchObject({
      severity: 'warn', detail: 'ashlrai/phantom · deadline elapsed, settle owed',
      since: '2026-11-07T11:59:00.000Z', expiresAt: null,
    });
    // Scope, format, RESULT text and the correlation token never reach an item.
    const serialized = JSON.stringify(items);
    for (const secret of ['fake scope', 'fake format', 'fake peer summary']) expect(serialized).not.toContain(secret);
    expect(serialized).not.toMatch(/[a-f0-9]{32}/);
  });

  it('reports missing, verified-empty and unreadable ledgers honestly', async () => {
    expect((await read()).sources['teammate-tasks']).toEqual({ state: 'missing', pending: 0 });
    writeLedger([]);
    expect((await read()).sources['teammate-tasks']).toEqual({ state: 'healthy', pending: 0 });
    writeFileSync(join(ledgerDir(), 'teammate-tasks.json'), '{oops', { mode: 0o600 });
    const broken = await read();
    expect(broken.sources['teammate-tasks']).toEqual({ state: 'unavailable', pending: null });
    expect(broken.items.filter(i => i.source === 'teammate-tasks')).toHaveLength(0);
    writeLedger([{ jobId: 'bad' }]);
    expect((await read()).sources['teammate-tasks']).toEqual({ state: 'unavailable', pending: null });
  });

  it('keeps a replied task RESULT text under the task item, not the texts source', async () => {
    writeLedger([task({ jobId: 'RQ-TT-REPLY', state: 'replied',
      result: { rowid: 7777, status: 'DONE', summary: 'fake peer summary', at: now - 60_000 } })]);
    expect(recordTeammateText({ rowid: 7777, handle: '+1555fake', text: 'RESULT RQ-TT-REPLY deadbeef DONE fake' }, runsDir, new Date(now - 60_000))).toBe(true);
    expect(recordTeammateText({ rowid: 8888, handle: '+1555fake', text: 'unrelated teammate note' }, runsDir, new Date(now - 30_000))).toBe(true);
    const inbox = await read();
    // One pending thing, one item: the covered RESULT rowid does not list twice.
    expect(inbox.items.filter(i => i.source === 'imessage').map(i => i.id)).toEqual(['imessage:teammate-8888']);
    expect(inbox.items.filter(i => i.source === 'teammate-tasks').map(i => i.id)).toEqual(['teammate-tasks:RQ-TT-REPLY']);
    expect(inbox.sources['imessage']).toEqual({ state: 'healthy', pending: 1 });
    expect(inbox.sources['teammate-tasks']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('builds items from an injected read and reports seam states while other sources list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const throwing = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readTeammateTasks: () => { throw new Error('boom'); },
    });
    expect(throwing.sources['teammate-tasks']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    const degraded = await readUnifiedInbox({
      runsDir, busRoot, now: () => now, ...pinned,
      readTeammateTasks: () => ({ state: 'degraded', tasks: [] }),
    });
    expect(degraded.sources['teammate-tasks']).toEqual({ state: 'degraded', pending: 0 });
    expect(degraded.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
  });
});

describe('readUnifiedInbox teammate responder', () => {
  const ledgerDir = () => join(runsDir, 'imessage');
  const SENDER = `imessage:${'a'.repeat(16)}`;
  /** A schema-valid stored reply receipt; `over` replaces fields (undefined drops the key). */
  const reply = (over: Record<string, unknown> = {}) => ({
    rowid: 5000, senderId: SENDER, state: 'drafted', at: now - 600_000, claimUntil: now + 60_000,
    ...over,
  });
  /** A schema-valid stored work receipt; `over` replaces fields. */
  const job = (over: Record<string, unknown> = {}) => ({
    hash: 'b'.repeat(64), id: 'RQ-DOT-fake-work-1700000000000', repo: 'phantom', lane: 'codex-personal',
    at: now - 300_000, state: 'prepared', ...over,
  });
  const writeReceipts = (store: unknown) => {
    mkdirSync(ledgerDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir(), 'teammate-replies.json'), JSON.stringify(store), { mode: 0o600 });
  };

  it('lists unsettled reply attempts and unconfirmed work receipts with honest severity, times and acts', async () => {
    writeReceipts({
      v: 1,
      replies: [
        reply({ rowid: 41, state: 'claimed', at: now - 30_000, claimUntil: now + 90_000 }),
        reply({ rowid: 42, state: 'claimed', at: now - 400_000, claimUntil: now - 60_000 }),
        reply({ rowid: 43, state: 'drafted', at: now - 900_000, text: 'fake drafted reply body' }),
        reply({ rowid: 44, state: 'sending', at: now - 3_600_000, attemptedAt: now - 3_300_000, sendAttempts: 2, text: 'fake sending body' }),
        reply({ rowid: 45, state: 'sent', at: now - 7_200_000 }),
        reply({ rowid: 46, state: 'suppressed', at: now - 7_200_000 }),
      ],
      jobs: [
        job({ id: 'RQ-DOT-alpha-1', state: 'prepared', at: now - 1_800_000 }),
        job({ id: 'RQ-DOT-beta-2', state: 'appending', at: now - 600_000 }),
        job({ id: 'RQ-DOT-gamma-3', state: 'queued', at: now - 600_000 }),
      ],
      scanAfter: 46,
    });
    const inbox = await read();
    expect(inbox.sources['teammate-responder']).toEqual({ state: 'healthy', pending: 6 });
    const items = inbox.items.filter(i => i.source === 'teammate-responder');
    expect(items.map(i => i.id).sort()).toEqual([
      'teammate-responder:job-RQ-DOT-alpha-1', 'teammate-responder:job-RQ-DOT-beta-2',
      'teammate-responder:reply-41', 'teammate-responder:reply-42',
      'teammate-responder:reply-43', 'teammate-responder:reply-44',
    ].sort());
    const byId = (id: string) => items.find(i => i.id === id)!;
    const replyActs = ['phm fleet teammate-texts', 'phm fleet teammate-latency'];
    expect(byId('teammate-responder:reply-41')).toMatchObject({
      kind: 'teammate-reply', severity: 'info', blocking: false,
      title: 'teammate reply claimed · text 41',
      since: '2026-11-07T11:59:30.000Z', expiresAt: null, act: replyActs,
    });
    expect(byId('teammate-responder:reply-41').detail).toContain('reply claimed, awaiting draft');
    expect(byId('teammate-responder:reply-41').detail).not.toContain('claim lease ended');
    expect(byId('teammate-responder:reply-42').detail).toContain('claim lease ended');
    expect(byId('teammate-responder:reply-43')).toMatchObject({
      kind: 'teammate-reply', severity: 'info',
      detail: expect.stringContaining('reply drafted, awaiting send'),
      since: '2026-11-07T11:45:00.000Z',
    });
    expect(byId('teammate-responder:reply-44')).toMatchObject({
      kind: 'teammate-reply', severity: 'warn',
      detail: expect.stringContaining('send in flight, outcome unconfirmed'),
      // 'sending' cites the send attempt time, not the claim open.
      since: '2026-11-07T11:05:00.000Z', expiresAt: null,
    });
    expect(byId('teammate-responder:reply-44').detail).toContain('2 stale send attempts re-queued');
    expect(byId('teammate-responder:job-RQ-DOT-alpha-1')).toMatchObject({
      kind: 'teammate-work', severity: 'info', blocking: false,
      title: 'teammate work RQ-DOT-alpha-1 prepared',
      since: '2026-11-07T11:30:00.000Z', expiresAt: null,
      jobIds: ['RQ-DOT-alpha-1'],
      act: ['phm queue list', 'phm queue dupcheck RQ-DOT-alpha-1'],
    });
    expect(byId('teammate-responder:job-RQ-DOT-alpha-1').detail).toContain('prompt recorded, queue append never ran');
    expect(byId('teammate-responder:job-RQ-DOT-beta-2')).toMatchObject({
      kind: 'teammate-work', severity: 'warn',
      detail: expect.stringContaining('queue append outcome unknown'),
      jobIds: ['RQ-DOT-beta-2'], since: '2026-11-07T11:50:00.000Z',
    });
    // The drafted reply body and send receipt never reach an item.
    const serialized = JSON.stringify(items);
    for (const secret of ['fake drafted reply body', 'fake sending body']) expect(serialized).not.toContain(secret);
  });

  it('reports missing, verified-empty and unreadable stores honestly', async () => {
    expect((await read()).sources['teammate-responder']).toEqual({ state: 'missing', pending: 0 });
    writeReceipts({ v: 1, replies: [], jobs: [] });
    expect((await read()).sources['teammate-responder']).toEqual({ state: 'healthy', pending: 0 });
    writeFileSync(join(ledgerDir(), 'teammate-replies.json'), '{oops', { mode: 0o600 });
    const broken = await read();
    expect(broken.sources['teammate-responder']).toEqual({ state: 'unavailable', pending: null });
    expect(broken.items.filter(i => i.source === 'teammate-responder')).toHaveLength(0);
    writeReceipts({ v: 1, replies: [{ rowid: 'bad' }] });
    expect((await read()).sources['teammate-responder']).toEqual({ state: 'unavailable', pending: null });
    writeReceipts({ v: 2, replies: [] });
    expect((await read()).sources['teammate-responder']).toEqual({ state: 'unavailable', pending: null });
    writeReceipts({ v: 1, replies: [], jobs: [{ hash: 'bad', id: 'RQ-DOT-x-1', repo: 'phantom', lane: 'codex-personal', at: now, state: 'queued' }] });
    expect((await read()).sources['teammate-responder']).toEqual({ state: 'unavailable', pending: null });
  });

  it('filters by source, kind and --job; reply attempts never match a job filter', async () => {
    writeReceipts({
      v: 1,
      replies: [reply({ rowid: 50 })],
      jobs: [job({ id: 'RQ-DOT-jobfilter-9' })],
    });
    const bySource = await read({ filter: { source: 'teammate-responder' } });
    expect(bySource.total).toBe(2);
    expect(bySource.items.every(i => i.source === 'teammate-responder')).toBe(true);
    const byKind = await read({ filter: { kind: 'teammate-work' } });
    expect(byKind.items.filter(i => i.source === 'teammate-responder').map(i => i.id)).toEqual(['teammate-responder:job-RQ-DOT-jobfilter-9']);
    const byJob = await read({ filter: { job: 'RQ-DOT-jobfilter-9' } });
    expect(byJob.items.filter(i => i.source === 'teammate-responder').map(i => i.id)).toEqual(['teammate-responder:job-RQ-DOT-jobfilter-9']);
    const byReplyKind = await read({ filter: { kind: 'teammate-reply' } });
    expect(byReplyKind.items.filter(i => i.source === 'teammate-responder').map(i => i.id)).toEqual(['teammate-responder:reply-50']);
  });

  it('builds items from an injected read and reports seam states while other sources list', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const throwing = await read({ readTeammateResponder: () => { throw new Error('boom'); } });
    expect(throwing.sources['teammate-responder']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'needs-you')).toHaveLength(1);
    const injected = await read({
      readTeammateResponder: () => ({
        state: 'ok' as const, jobs: [],
        replies: [{ rowid: 77, senderId: `imessage:${'c'.repeat(16)}`, state: 'sending' as const, at: now - 2_000, claimUntil: now + 60_000, attemptedAt: now - 1_000 }],
      }),
    });
    expect(injected.sources['teammate-responder']).toEqual({ state: 'healthy', pending: 1 });
    expect(injected.items.find(i => i.id === 'teammate-responder:reply-77')).toMatchObject({ kind: 'teammate-reply', severity: 'warn' });
    const missing = await read({ readTeammateResponder: () => ({ state: 'missing' as const, replies: [], jobs: [] }) });
    expect(missing.sources['teammate-responder']).toEqual({ state: 'missing', pending: 0 });
  });
});

describe('legacy phm bus mailbox in the unified inbox', () => {
  // The mailbox store lives at <dirname(busRoot)>/bus-mailbox — `root` here —
  // the same home `agents bus status` and `work mine` derive from the fleet root.
  const mailbox = () => createBusMailbox(root, () => now);
  const send = (envelope: BusEnvelope) => {
    const result = mailbox().send(envelope);
    expect(result.replayed).toBe(false);
    return result.id;
  };

  it('lists pending mail across every recipient label in drain order with per-label acts', async () => {
    send({ id: 'mb-low', from: 'codex-cmp', to: 'other', priority: 'P3', ttl: 60_000, body: { kind: 'work', text: 'fake low mail' } });
    send({ id: 'mb-first', from: 'codex-cmp', to: 'fleet', priority: 'P0', ttl: 60_000, body: { kind: 'work', text: 'fake first mail' } });
    send({ id: 'mb-second', from: 'codex-cmp', to: 'other', priority: 'P0', ttl: 60_000, body: { kind: 'work', text: 'fake second mail' } });
    send({ id: 'mb-mid', from: 'codex-cmp', to: 'fleet', priority: 'P1', ttl: 60_000, body: { kind: 'work', text: 'fake mid mail' } });
    const inbox = await read();
    const items = inbox.items.filter(i => i.source === 'mailbox');
    expect(items.map(i => i.id)).toEqual(['mailbox:mb-first', 'mailbox:mb-second', 'mailbox:mb-mid', 'mailbox:mb-low']);
    expect(items[0]).toMatchObject({
      kind: 'mailbox-message', severity: 'high', blocking: false,
      title: 'work: fake first mail',
      detail: 'from codex-cmp to fleet · P0',
      since: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      act: ['phm bus inbox --to fleet', 'phm bus ack mb-first --to fleet'],
    });
    expect(items[1]).toMatchObject({
      severity: 'high', detail: 'from codex-cmp to other · P0',
      act: ['phm bus inbox --to other', 'phm bus ack mb-second --to other'],
    });
    expect(items[2]).toMatchObject({ severity: 'warn', detail: 'from codex-cmp to fleet · P1' });
    expect(items[3]).toMatchObject({ severity: 'info', detail: 'from codex-cmp to other · P3' });
    expect(inbox.sources.mailbox).toEqual({ state: 'healthy', pending: 4 });
  });

  it('filters legacy mailbox envelopes by their recorded room, not a bare label', async () => {
    const envelope = { from: 'codex-cmp', priority: 'P2' as const, ttl: 60_000, body: { kind: 'work' } };
    const room = send({ ...envelope, id: 'mb-room', to: 'group:eng:general' });
    send({ ...envelope, id: 'mb-label', to: 'eng' });
    const inbox = await read({ filter: { source: 'mailbox', channel: 'eng' } });
    expect(inbox.items.map(item => item.id)).toEqual([`mailbox:${room}`]);
    expect(inbox.items[0]?.channels).toEqual(['eng']);
    expect(inbox.sources.mailbox).toEqual({ state: 'healthy', pending: 2 });
  });

  it('omits acknowledged and expired mail and reports a missing store honestly', async () => {
    expect((await read()).sources.mailbox).toEqual({ state: 'missing', pending: 0 });
    const mb = mailbox();
    mb.send({ id: 'mb-stale', from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 1_000, body: 'fake stale mail' });
    mb.send({ id: 'mb-acked', from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 60_000, body: 'fake acked mail' });
    mb.send({ id: 'mb-live', from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 60_000, body: 'fake live mail' });
    mb.ack('mb-acked', 'fleet');
    now += 2_000; // mb-stale's 1s TTL elapsed; mb-live still has 58s left.
    const inbox = await read();
    expect(inbox.sources.mailbox).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'mailbox');
    expect(items.map(i => i.id)).toEqual(['mailbox:mb-live']);
    expect(items[0]).toMatchObject({
      title: 'fake live mail',
      since: new Date(now - 2_000).toISOString(),
      expiresAt: new Date(now - 2_000 + 60_000).toISOString(),
    });
  });

  it('reports missing, unavailable, throwing and truncated reads honestly while other sources list', async () => {
    postWork('mailbox-neighbor');
    const opts = { runsDir, busRoot, now: () => now, readRequests: () => ({ status: 'missing' as const, requests: [] }) };
    const message = (id: string): BusMailboxPendingMessage => ({
      envelope: { id, from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 60_000, body: 'fake mail' },
      acceptedAt: now,
    });
    const readWith = (readMailbox: NonNullable<UnifiedInboxOptions['readMailbox']>) =>
      readUnifiedInbox({ ...opts, readMailbox });
    const missing = await readWith(() => ({ source: 'missing', messages: [], matched: 0 }));
    expect(missing.sources.mailbox).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await readWith(() => ({ source: 'unavailable', messages: [], matched: null }));
    expect(unavailable.sources.mailbox).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:mailbox-neighbor']);
    const throwing = await readWith(() => { throw new Error('boom'); });
    expect(throwing.sources.mailbox).toEqual({ state: 'unavailable', pending: null });
    const truncated = await readWith(() => ({ source: 'available', messages: [message('mb-1')], matched: 7 }));
    expect(truncated.sources.mailbox).toEqual({ state: 'degraded', pending: 1 });
    expect(truncated.items.filter(i => i.source === 'mailbox').map(i => i.id)).toEqual(['mailbox:mb-1']);
  });

  it('scrubs secret-shaped mail bodies before they reach the item', async () => {
    // The store itself refuses credential-shaped envelopes, so this exercises
    // the projection's own scrub through the seam — defense in depth.
    const message = (body: string): BusMailboxPendingMessage => ({
      envelope: { id: 'mb-secret', from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 60_000, body: { kind: 'note', text: body } },
      acceptedAt: now,
    });
    const inbox = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing' as const, requests: [] }),
      readMailbox: () => ({ source: 'available', messages: [message('token sk-abcdefghijklmnop leaked')], matched: 1 }) });
    const item = inbox.items.find(i => i.id === 'mailbox:mb-secret')!;
    expect(item.title).toBe('token [REDACTED] leaked');
    expect(item.title).not.toContain('sk-abcdefghijklmnop');
  });
});

describe('shared task board in the unified inbox', () => {
  // busBoardStoragePaths(busRoot) derives boardRoot = <dirname(busRoot)>/bus
  // — busRoot itself in this fixture — and queueRoot = busRoot/bus-queue:
  // the same scratch stores the default board read probes.
  const board = () => new BusBoard({
    root: busRoot,
    fleet: new SharedStore(join(busRoot, 'bus-queue'), 60_000),
    cfg: { foundry: {} } as AshlrConfig,
  });
  const digest = (over: Partial<BusBoardPendingPeers> = {}): BusBoardPendingPeers => ({
    peers: ['alice'], claims: 'readable', threads: [],
    deliveries: { matched: 0, items: [], truncated: false },
    tasks: { matched: 0, items: [], truncated: false },
    ...over,
  });
  const fakeDelivery = (id: string, text = 'fake board post'): BusBoardDelivery => ({
    schemaVersion: 1, id, threadId: 'thread-1', sender: 'alice', recipient: 'bob',
    createdAt: new Date(now).toISOString(),
    message: { id, from: 'alice', to: 'bob', priority: 'P2', ttl: 60_000 },
    content: { trust: 'untrusted', text: JSON.stringify({ body: { text } }) },
  });
  const fakeTask = (id: string, hold: BusBoardTaskHold, over: Partial<BusBoardPendingTask> = {}): BusBoardPendingTask => ({
    id, threadId: 'thread-1', itemId: `fleet-${id}`,
    content: { trust: 'untrusted', text: 'Fake task title' },
    claimed: false, hold, owner: null, ...over,
  });
  const readWith = (readBoard: NonNullable<UnifiedInboxOptions['readBoard']>) =>
    readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing' as const, requests: [] }), readBoard });

  it('reports a never-used board as missing, honestly empty', async () => {
    expect((await read()).sources.board).toEqual({ state: 'missing', pending: 0 });
  });

  it('lists unacknowledged deliveries and unheld tasks across every peer while held work stays out', async () => {
    const store = board();
    const threadId = store.createThread('alice', 'Rollout').id;
    store.joinThread('bob', threadId);
    const posted = await store.post('alice', threadId, 'fake board post');
    expect(posted.delivered).toBe(2); // one delivery per member, sender included
    const open = store.createTask('alice', threadId, 'item-open', 'Fake open task');
    const held = store.createTask('alice', threadId, 'item-held', 'Fake held task');
    store.claimTask('alice', held.id);
    const pending = store.pendingAll(now);
    expect(pending.deliveries.matched).toBe(2);
    expect(pending.tasks.items.map(t => t.hold).sort()).toEqual(['held', 'open']);

    const inbox = await read();
    expect(inbox.sources.board).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'board');
    const deliveries = items.filter(i => i.kind === 'board-delivery');
    const tasks = items.filter(i => i.kind === 'board-task');
    expect(deliveries).toHaveLength(2);
    expect(tasks.map(i => i.id)).toEqual([`board:task:${open.id}`]);
    const toBob = deliveries.find(i => i.detail?.includes('→ bob'))!;
    const bobDelivery = pending.deliveries.items.find(d => d.recipient === 'bob')!;
    expect(toBob).toMatchObject({
      severity: 'info', blocking: false,
      title: 'fake board post',
      detail: `thread ${threadId} · alice → bob · awaiting receipt`,
      expiresAt: null,
      act: [
        `phm bus thread pending ${threadId} --peer bob`,
        `phm bus thread ack ${threadId} ${bobDelivery.id} --peer bob`,
      ],
    });
    expect(toBob.since).toBe(bobDelivery.createdAt);
    expect(tasks[0]).toMatchObject({
      severity: 'info', blocking: false,
      title: 'Fake open task',
      detail: `thread ${threadId} · fleet item item-open · unclaimed`,
      since: null, expiresAt: null,
      act: [
        `phm bus task claim ${open.id} --peer <label>`,
        `phm bus task list ${threadId} --peer <label>`,
      ],
    });
    // The held task is in flight, not pending — it never lists.
    expect(items.some(i => i.id === `board:task:${held.id}`)).toBe(false);
    // Reading acknowledged nothing.
    expect(store.pendingAll(now).deliveries.matched).toBe(2);
  });

  it('acknowledging a delivery removes only its row; an ambiguous or unknown hold still lists as warn', async () => {
    const store = board();
    const threadId = store.createThread('alice', 'Rollout').id;
    store.joinThread('bob', threadId);
    await store.post('alice', threadId, 'fake board post');
    const snapshot = store.pendingAll(now);
    store.acknowledge('bob', threadId, snapshot.deliveries.items.find(d => d.recipient === 'bob')!.id);

    const inbox = await readWith(() => ({ source: 'available', pending: digest({
      deliveries: { matched: 1, items: [fakeDelivery('d-1')], truncated: false },
      tasks: { matched: 2, items: [fakeTask('t-open', 'open'), fakeTask('t-amb', 'ambiguous', { claimed: true })], truncated: false },
    }) }));
    // The real read: bob's copy is acknowledged, alice's still lists.
    const real = await read();
    expect(real.sources.board).toEqual({ state: 'healthy', pending: 1 });
    expect(real.items.filter(i => i.source === 'board').map(i => i.kind)).toEqual(['board-delivery']);
    // The seam read: both unheld hold classes list; ambiguous warns.
    const seamItems = inbox.items.filter(i => i.source === 'board');
    expect(seamItems.map(i => i.id).sort()).toEqual(['board:delivery:d-1', 'board:task:t-amb', 'board:task:t-open']);
    expect(seamItems.find(i => i.id === 'board:task:t-open')).toMatchObject({ severity: 'info' });
    expect(seamItems.find(i => i.id === 'board:task:t-amb')).toMatchObject({
      severity: 'warn',
      detail: 'thread thread-1 · fleet item fleet-t-amb · ambiguous hold — expired claim the claim path never reclaims · claim record on file',
      act: ['phm bus task list thread-1 --peer <label>', 'phm bus board pending --peer <label>'],
    });
    expect(inbox.sources.board).toEqual({ state: 'healthy', pending: 3 });
  });

  it('reports unavailable for a malformed board and degraded for unreadable claims or truncated lists', async () => {
    postWork('board-neighbor');
    writeFileSync(join(busRoot, 'state.json'), 'not json', { mode: 0o600 });
    const broken = await read();
    expect(broken.sources.board).toEqual({ state: 'unavailable', pending: null });
    expect(broken.items.filter(i => i.source === 'bus').map(i => i.id)).toEqual(['bus:board-neighbor']);

    const opts = { runsDir, busRoot, now: () => now, readRequests: () => ({ status: 'missing' as const, requests: [] }) };
    const unavailable = await readUnifiedInbox({ ...opts, readBoard: () => ({ source: 'unavailable' }) });
    expect(unavailable.sources.board).toEqual({ state: 'unavailable', pending: null });
    const throwing = await readUnifiedInbox({ ...opts, readBoard: () => { throw new Error('boom'); } });
    expect(throwing.sources.board).toEqual({ state: 'unavailable', pending: null });
    const missing = await readUnifiedInbox({ ...opts, readBoard: () => ({ source: 'missing' }) });
    expect(missing.sources.board).toEqual({ state: 'missing', pending: 0 });
    const unreadableClaims = await readUnifiedInbox({ ...opts, readBoard: () => ({ source: 'available', pending: digest({
      claims: 'unreadable',
      tasks: { matched: 1, items: [fakeTask('t-1', 'unknown')], truncated: false },
    }) }) });
    expect(unreadableClaims.sources.board).toEqual({ state: 'degraded', pending: 1 });
    expect(unreadableClaims.items.find(i => i.id === 'board:task:t-1')).toMatchObject({
      severity: 'warn', detail: 'thread thread-1 · fleet item fleet-t-1 · hold unknown — shared queue unreadable',
    });
    for (const truncated of [
      digest({ deliveries: { matched: 60, items: [fakeDelivery('d-1')], truncated: true } }),
      digest({ tasks: { matched: 60, items: [fakeTask('t-1', 'open')], truncated: true } }),
    ]) {
      const result = await readUnifiedInbox({ ...opts, readBoard: () => ({ source: 'available', pending: truncated }) });
      expect(result.sources.board.state).toBe('degraded');
    }
  });

  it('falls back to a generic act on stored ids outside the identifier grammar and scrubs untrusted text', async () => {
    const inbox = await readWith(() => ({ source: 'available', pending: digest({
      deliveries: { matched: 1, items: [fakeDelivery('d-bad;rm -rf', 'token sk-abcdefghijklmnop leaked')], truncated: false },
      tasks: { matched: 1, items: [fakeTask('t-bad id', 'open', { content: { trust: 'untrusted' as const, text: 'sk-abcdefghijklmnop task' } })], truncated: false },
    }) }));
    const delivery = inbox.items.find(i => i.id === 'board:delivery:d-bad;rm -rf')!;
    expect(delivery.title).toBe('token [REDACTED] leaked');
    expect(delivery.act).toEqual(['phm bus board pending --peer <label>']);
    const task = inbox.items.find(i => i.id === 'board:task:t-bad id')!;
    expect(task.title).toBe('[REDACTED] task');
    expect(task.act).toEqual(['phm bus board pending --peer <label>']);
  });
});

describe('coordination work board in the unified inbox', () => {
  const boardItem = (id: string, state: WorkItemState, over: Partial<WorkBoardItem> = {}): WorkBoardItem => ({
    id, channel: 'bus', channelRef: null,
    receivedAt: new Date(now - 60_000).toISOString(),
    state, asOf: new Date(now).toISOString(), source: 'bus',
    missing: [], owner: null, claimReceipt: null,
    ...over,
  });
  const boardResult = (items: WorkBoardItem[], over: Partial<WorkBoardResult> = {}): WorkBoardResult => ({
    items, inbox: 'ok', truncated: false, claims: 'available', coordination: 'available',
    ...over,
  });
  const readBoard = (result: WorkBoardResult, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readWorkBoard: () => result, ...extra });

  it('lists RECEIVED, ASSIGNED and BLOCKED requests with their classification, never RUNNING or VERIFIED', async () => {
    const inbox = await readBoard(boardResult([
      boardItem('env-received', 'RECEIVED', { missing: ['named owner', 'durable claim receipt'] }),
      boardItem('env-assigned', 'ASSIGNED', {
        owner: 'agent:peer', claimReceipt: 'bus-claim:env-assigned:4:1762619940000',
        missing: ['fresh running evidence'], channelRef: 'team/ch/123.456',
      }),
      boardItem('env-blocked', 'BLOCKED', {
        owner: 'agent:peer', claimReceipt: 'bus-claim:env-blocked:2:1762619940000',
        result: { kind: 'blocked', dependency: 'env-dep' },
      }),
      boardItem('env-running', 'RUNNING', { owner: 'agent:peer', claimReceipt: 'bus-claim:env-running:1:x' }),
      boardItem('env-verified', 'VERIFIED', { result: { kind: 'verified', pr: 12, head: 'abc', tests: null, artifact: null } }),
    ]));
    expect(inbox.sources['work-board']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'work-board');
    expect(items.map(i => i.id).sort()).toEqual(['work-board:env-assigned', 'work-board:env-blocked', 'work-board:env-received']);

    const received = items.find(i => i.id === 'work-board:env-received')!;
    expect(received).toMatchObject({
      kind: 'work-board-received', severity: 'warn', blocking: false,
      title: 'Work board · RECEIVED · env-received',
      since: new Date(now - 60_000).toISOString(), expiresAt: null,
      act: ['phm fleet work-board --state RECEIVED', 'phm fleet work-trace --id env-received'],
    });
    expect(received.detail).toContain('unclaimed request');
    expect(received.detail).toContain('missing named owner, durable claim receipt');
    expect(received.jobIds).toBeUndefined();

    const assigned = items.find(i => i.id === 'work-board:env-assigned')!;
    expect(assigned).toMatchObject({ kind: 'work-board-assigned', severity: 'info', blocking: false });
    expect(assigned.detail).toContain('assigned');
    expect(assigned.detail).toContain('agent:peer');
    expect(assigned.detail).toContain('team/ch/123.456');

    const blocked = items.find(i => i.id === 'work-board:env-blocked')!;
    expect(blocked).toMatchObject({ kind: 'work-board-blocked', severity: 'warn', blocking: false });
    expect(blocked.detail).toContain('blocked');
    expect(blocked.detail).toContain('waiting on env-dep');
  });

  it('leaves envelopes the bus source already represents under bus — one pending thing, one item', async () => {
    postWork('wb-claimable');                    // a claimable work body → bus: item → covered.envelopes
    const feedEnv = postJob('job-feed');         // a work.post announcement → covered.posts
    const inbox = await readBoard(boardResult([
      boardItem('wb-claimable', 'RECEIVED', { missing: ['named owner'] }),
      boardItem(feedEnv, 'RECEIVED', { missing: ['named owner'] }),
      boardItem('wb-unique', 'RECEIVED', { missing: ['named owner'] }),
    ]));
    const wb = inbox.items.filter(i => i.source === 'work-board');
    expect(wb.map(i => i.id)).toEqual(['work-board:wb-unique']);
    // Both covered envelopes still surface once, under the bus source.
    expect(inbox.items.filter(i => i.id === 'bus:wb-claimable')).toHaveLength(1);
    expect(inbox.items.some(i => i.id === 'bus-feed:job-feed')).toBe(true);
  });

  it('reports an unreadable board scan unavailable and partial evidence degraded', async () => {
    const unavailable = await read({ readWorkBoard: () => ({ items: [], inbox: 'unavailable', truncated: false }) });
    expect(unavailable.sources['work-board']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'work-board')).toHaveLength(0);

    const throwing = await read({ readWorkBoard: () => { throw new Error('board boom'); } });
    expect(throwing.sources['work-board']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'work-board')).toHaveLength(0);

    for (const over of [
      { truncated: true },
      { claims: 'unavailable' as const },
      { coordination: 'unavailable' as const },
      { skipped: 2 },
    ]) {
      const degraded = await readBoard(boardResult([boardItem('env-1', 'RECEIVED', { missing: ['named owner'] })], over));
      expect(degraded.sources['work-board']).toEqual({ state: 'degraded', pending: 1 });
      expect(degraded.items.filter(i => i.source === 'work-board')).toHaveLength(1);
    }
  });

  it('narrows under --source and --kind like every other source, and never matches --job', async () => {
    const pending = boardResult([
      boardItem('env-received', 'RECEIVED', { missing: ['named owner', 'durable claim receipt'] }),
      boardItem('env-blocked', 'BLOCKED', { result: { kind: 'blocked', dependency: 'env-dep' } }),
    ]);
    const bySource = await readBoard(pending, { filter: { source: 'work-board' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'work-board')).toBe(true);
    const byKind = await readBoard(pending, { filter: { kind: 'work-board-received' } });
    expect(byKind.items.map(i => i.id)).toEqual(['work-board:env-received']);
    expect(byKind.sources['work-board']).toEqual({ state: 'healthy', pending: 2 });
    // A board item provably names no job — --job never matches it.
    const byJob = await readBoard(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'work-board')).toHaveLength(0);
  });
});

describe('readUnifiedInbox ordering and bounds', () => {
  it('orders severity band first, then priority, then expiry', async () => {
    // info band: a teammate text (this-week) and a P2 work item expiring in 2 days.
    recordTeammateText({ rowid: 50, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 60_000));
    postWork('slow-p2', { priority: 'P2', ttl: 48 * 3_600_000 });
    // warn band: needs-you (hard limit, blocking → now) and P1 work (warn → today).
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    postWork('patient-p1', { priority: 'P1', ttl: 72 * 3_600_000 });
    // high band: P0 work expiring in an hour (now) — tops the list.
    postWork('hot-p0', { priority: 'P0', ttl: 3_600_000 });
    const inbox = await read();
    expect(inbox.total).toBe(5);
    const ids = inbox.items.map(i => i.id);
    expect(ids[0]).toBe('bus:hot-p0');                                   // high band
    expect(ids[1]).toMatch(/^needs-you:nm-[0-9a-f]{12}$/);               // warn band, now
    expect(ids[2]).toBe('bus:patient-p1');                               // warn band, today
    expect(ids[3]).toBe('bus:slow-p2');                                  // info band, finite expiry first
    expect(ids[4]).toBe('imessage:teammate-50');                         // info band, no expiry
    expect(inbox.items.map(i => i.priority)).toEqual(['now', 'now', 'today', 'this-week', 'this-week']);
  });

  it('caps the items array and reports the omitted remainder', async () => {
    postWorkSnapshot(Array.from({ length: UNIFIED_INBOX_MAX_ITEMS + 5 }, (_, i) => `bulk-${String(i).padStart(4, '0')}`));
    const inbox = await read();
    expect(inbox.items).toHaveLength(UNIFIED_INBOX_MAX_ITEMS);
    expect(inbox.total).toBe(UNIFIED_INBOX_MAX_ITEMS + 5);
    expect(inbox.omitted).toBe(5);
  });
});

describe('readUnifiedInbox view filters', () => {
  it('narrows items by source while per-source reports stay unfiltered', async () => {
    postWork('flt-bus');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const all = await read();
    expect(all.total).toBe(2);
    expect(all.filter).toBeUndefined();

    const busOnly = await read({ filter: { source: 'bus' } });
    expect(busOnly.filter).toEqual({ source: 'bus' });
    expect(busOnly.total).toBe(1);
    expect(busOnly.items.map(i => i.id)).toEqual(['bus:flt-bus']);
    // The source report is the unfiltered store truth: needs-you still has
    // its pending item even though the narrowed view shows none of them.
    expect(busOnly.sources['needs-you'].pending).toBe(1);
    expect(busOnly.sources.bus.pending).toBe(1);

    const none = await read({ filter: { source: 'gmail' } });
    expect(none.total).toBe(0);
    expect(none.items).toEqual([]);
    expect(none.omitted).toBe(0);
    expect(none.sources.bus.pending).toBe(1);
    expect(none.sources['needs-you'].pending).toBe(1);
  });

  it('ANDs severity and blocking dimensions over stored item fields', async () => {
    postWork('flt-p0', { priority: 'P0' });   // bus: high, non-blocking
    postWork('flt-p1', { priority: 'P1' });   // bus: warn, non-blocking
    postWork('flt-p2');                        // bus: info, non-blocking
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');  // needs-you: warn, blocking (hard limit)
    recordTeammateText({ rowid: 77, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 60_000));  // imessage: info, non-blocking

    const high = await read({ filter: { severity: 'high' } });
    expect(high.total).toBe(1);
    expect(high.items.map(i => i.id)).toEqual(['bus:flt-p0']);

    const warn = await read({ filter: { severity: 'warn' } });
    expect(warn.total).toBe(2);
    expect(warn.items.map(i => i.source).sort()).toEqual(['bus', 'needs-you']);
    expect(warn.items.find(i => i.source === 'bus')!.id).toBe('bus:flt-p1');
    expect(warn.items.every(i => i.severity === 'warn')).toBe(true);

    const blocking = await read({ filter: { blocking: true } });
    expect(blocking.total).toBe(1);
    expect(blocking.items[0]!.source).toBe('needs-you');

    const nonBlockingBus = await read({ filter: { source: 'bus', blocking: false } });
    expect(nonBlockingBus.total).toBe(3);
    expect(nonBlockingBus.items.every(i => i.source === 'bus' && !i.blocking)).toBe(true);

    const warnBus = await read({ filter: { source: 'bus', severity: 'warn' } });
    expect(warnBus.total).toBe(1);
    expect(warnBus.items[0]!.id).toBe('bus:flt-p1');
  });

  it('ANDs the priority dimension over each item\'s computed attention priority', async () => {
    postWork('pri-p0', { priority: 'P0' });   // bus: high severity → now
    postWork('pri-p1', { priority: 'P1' });   // bus: warn severity → today
    postWork('pri-p2');                        // bus: info, non-blocking → this-week
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');  // needs-you: blocking → now
    recordTeammateText({ rowid: 78, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 60_000));  // imessage: info → this-week

    const nowItems = await read({ filter: { priority: 'now' } });
    expect(nowItems.total).toBe(2);
    expect(nowItems.items.map(i => i.source).sort()).toEqual(['bus', 'needs-you']);
    expect(nowItems.items.every(i => i.priority === 'now')).toBe(true);
    expect(nowItems.filter).toEqual({ priority: 'now' });

    const today = await read({ filter: { priority: 'today' } });
    expect(today.total).toBe(1);
    expect(today.items[0]!.id).toBe('bus:pri-p1');

    const thisWeek = await read({ filter: { priority: 'this-week' } });
    expect(thisWeek.total).toBe(2);
    expect(thisWeek.items.map(i => i.source).sort()).toEqual(['bus', 'imessage']);

    // The heuristic never emits 'whenever' today, but the filter accepts the
    // full vocabulary and honestly matches nothing rather than erroring.
    const whenever = await read({ filter: { priority: 'whenever' } });
    expect(whenever.total).toBe(0);
    expect(whenever.items).toEqual([]);

    // Priority ANDs with the other dimensions like every view filter.
    const busNow = await read({ filter: { source: 'bus', priority: 'now' } });
    expect(busNow.total).toBe(1);
    expect(busNow.items[0]!.id).toBe('bus:pri-p0');
    const busToday = await read({ filter: { source: 'bus', priority: 'today' } });
    expect(busToday.total).toBe(1);
    expect(busToday.items[0]!.id).toBe('bus:pri-p1');
    // A severity-high bus item is 'now' by the heuristic — severity and
    // priority are different fields and can disagree, so the priority filter
    // never silently reuses the severity band.
    const warnNow = await read({ filter: { severity: 'warn', priority: 'now' } });
    expect(warnNow.total).toBe(1);
    expect(warnNow.items[0]!.source).toBe('needs-you');
  });

  it('counts total and omitted over the matched set and treats an empty filter as unfiltered', async () => {
    postWorkSnapshot(Array.from({ length: UNIFIED_INBOX_MAX_ITEMS + 5 }, (_, i) => `flt-${i}`));
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const busOnly = await read({ filter: { source: 'bus' } });
    expect(busOnly.total).toBe(UNIFIED_INBOX_MAX_ITEMS + 5);
    expect(busOnly.items).toHaveLength(UNIFIED_INBOX_MAX_ITEMS);
    expect(busOnly.omitted).toBe(5);
    const needsOnly = await read({ filter: { source: 'needs-you' } });
    expect(needsOnly.total).toBe(1);
    expect(needsOnly.omitted).toBe(0);

    const empty = await read({ filter: {} });
    expect(empty.filter).toBeUndefined();
    expect(empty.total).toBe(UNIFIED_INBOX_MAX_ITEMS + 6);
  });
});

describe('readUnifiedInbox kind filter', () => {
  // The same board store the board describe derives: boardRoot = busRoot here.
  const boardStore = () => new BusBoard({
    root: busRoot,
    fleet: new SharedStore(join(busRoot, 'bus-queue'), 60_000),
    cfg: { foundry: {} } as AshlrConfig,
  });
  const seedKinds = async () => {
    postWork('kind-work');                                                        // bus / bus-work
    const handoffId = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-KIND-H', prompt: 'fake handoff' },
      { to: 'agent:worker-9' });                                                  // bus / bus-handoff
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');    // needs-you / needs-you
    const store = boardStore();
    const threadId = store.createThread('alice', 'Rollout').id;
    store.joinThread('bob', threadId);
    await store.post('alice', threadId, 'fake board post');                       // board / board-delivery x2
    store.createTask('alice', threadId, 'item-kind', 'Fake kind task');           // board / board-task
    return { handoffId };
  };

  it('keeps only items of the filtered kind while source reports stay unfiltered', async () => {
    const { handoffId } = await seedKinds();
    const all = await read();
    expect(new Set(all.items.map(i => i.kind)))
      .toEqual(new Set(['bus-work', 'bus-handoff', 'needs-you', 'board-delivery', 'board-task']));

    // The bus source's own split: work and handoffs are one source but two kinds.
    const handoffs = await read({ filter: { kind: 'bus-handoff' } });
    expect(handoffs.filter).toEqual({ kind: 'bus-handoff' });
    expect(handoffs.items.map(i => i.id)).toEqual([`bus-handoff:${handoffId}`]);
    expect(handoffs.items[0]!.source).toBe('bus');
    // Per-source reports stay the unfiltered store truth.
    expect(handoffs.sources.bus.pending).toBe(2);
    expect(handoffs.sources.board.pending).toBe(3);
    expect(handoffs.sources['needs-you'].pending).toBe(1);

    const work = await read({ filter: { kind: 'bus-work' } });
    expect(work.items.map(i => i.id)).toEqual(['bus:kind-work']);

    // The board source's own split: deliveries and tasks are one source but two kinds.
    const tasks = await read({ filter: { kind: 'board-task' } });
    expect(tasks.items.map(i => i.kind)).toEqual(['board-task']);
    expect(tasks.sources.board.pending).toBe(3);
    const deliveries = await read({ filter: { kind: 'board-delivery' } });
    expect(deliveries.items).toHaveLength(2);
    expect(deliveries.items.every(i => i.kind === 'board-delivery')).toBe(true);

    // A 1:1 kind filters across sources exactly like its source does.
    const needs = await read({ filter: { kind: 'needs-you' } });
    expect(needs.items.map(i => i.kind)).toEqual(['needs-you']);
    expect(needs.sources.bus.pending).toBe(2);
  });

  it('ANDs kind with the other view dimensions', async () => {
    const { handoffId } = await seedKinds();
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');

    // kind + agreeing source keeps the rows; disagreeing is an honest empty.
    const busHandoffs = await read({ filter: { kind: 'bus-handoff', source: 'bus' } });
    expect(busHandoffs.items.map(i => i.id)).toEqual([`bus-handoff:${handoffId}`]);
    const none = await read({ filter: { kind: 'bus-handoff', source: 'needs-you' } });
    expect(none.total).toBe(0);
    expect(none.items).toEqual([]);
    expect(none.sources.bus.pending).toBe(2);

    // kind + severity: the P2 handoff is info; the P0 sibling check stays exact.
    const info = await read({ filter: { kind: 'bus-handoff', severity: 'info' } });
    expect(info.items.map(i => i.id)).toEqual([`bus-handoff:${handoffId}`]);
    const high = await read({ filter: { kind: 'bus-handoff', severity: 'high' } });
    expect(high.total).toBe(0);

    // kind + blocking: the hard-limit needs-you line is the only blocking item of its kind.
    const blockingNeeds = await read({ filter: { kind: 'needs-you', blocking: true } });
    expect(blockingNeeds.items).toHaveLength(1);
    expect(blockingNeeds.items[0]!.blocking).toBe(true);
  });
});

describe('readUnifiedInbox job filter', () => {
  const jobNote = (text: string, thread: string) =>
    postV2Body({ kind: 'note', text, thread }, { from: 'agent:asker', to: 'agent:reviewer' });
  const mailbox = () => createBusMailbox(root, () => now);
  const sendMail = (envelope: BusEnvelope) => {
    const result = mailbox().send(envelope);
    expect(result.replayed).toBe(false);
    return result.id;
  };
  // The same board digest shapes the board describe injects: deliveries and
  // tasks are plain stored rows, holds are the observed states.
  const boardDigest = (over: Partial<BusBoardPendingPeers> = {}): BusBoardPendingPeers => ({
    peers: ['alice'], claims: 'readable', threads: [],
    deliveries: { matched: 0, items: [], truncated: false },
    tasks: { matched: 0, items: [], truncated: false },
    ...over,
  });
  const boardDelivery = (id: string, threadId: string): BusBoardDelivery => ({
    schemaVersion: 1, id, threadId, sender: 'alice', recipient: 'bob',
    createdAt: new Date(now).toISOString(),
    message: { id, from: 'alice', to: 'bob', priority: 'P2', ttl: 60_000 },
    content: { trust: 'untrusted', text: JSON.stringify({ body: { text: 'fake board post' } }) },
  });
  const boardTask = (id: string, threadId: string, itemId: string, hold: BusBoardTaskHold = 'open'): BusBoardPendingTask => ({
    id, threadId, itemId,
    content: { trust: 'untrusted', text: 'Fake task title' },
    claimed: false, hold, owner: null,
  });
  // A schema-valid teammate-task ledger row; jobId is the fleet job the task reserves.
  const taskRow = (jobId: string, over: Record<string, unknown> = {}) => ({
    jobId, peer: 'dot', kind: 'research', scope: 'fake scope',
    repo: 'ashlrai/phantom', prRefs: [], format: 'fake format',
    deadline: new Date(now + 3_600_000).toISOString(),
    token: jobId.replace(/[^a-f0-9]/gi, '').padEnd(32, '0').slice(0, 32),
    createdAt: now - 600_000, state: 'pending', attemptedAt: now - 300_000,
    receipt: { rowid: 5000, sent: true, delivered: true, error: 0 },
    metrics: ['launch'], settled: false, ...over,
  });
  const writeLedger = (tasks: unknown[]) => {
    const dir = join(runsDir, 'imessage');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'teammate-tasks.json'),
      JSON.stringify({ v: 1, tasks, attempts: { dot: [], instinct: [] } }), { mode: 0o600 });
  };
  const seatHandoff = (seatId: string, kind: 'bus-claim' | 'node-job', ref: string, n = 0): SeatHandoff => ({
    schema: 'phantom-bot-handoff.v1', handoffId: `h-${seatId}-${n}`,
    seatId, work: { kind, ref }, done: 'unknown', left: 'unknown',
    branch: null, pr: null, createdAt: new Date(now).toISOString(),
  });
  const seatPlan = (seats: SeatHandoffPlanEntry[]): SeatHandoffsPlan =>
    ({ schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats });
  const seatEntry = (over: Partial<SeatHandoffPlanEntry> = {}): SeatHandoffPlanEntry => ({
    seatId: 'devin-review', participantId: 'devin-review', state: 'draining', eligible: true,
    handoffs: [seatHandoff('devin-review', 'node-job', 'RQ-JS-1'),
      seatHandoff('devin-review', 'bus-claim', 'queue:RQ-claim-1', 1)], ...over,
  });

  it('annotates each item with the job ids its own citation rule proves', async () => {
    postJob('RQ-JF-1');
    const handoffId = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-JH-1', prompt: 'fake handoff' },
      { from: 'agent:lead', to: 'agent:worker-9' });
    jobNote('can you check this?', 'job:RQ-JC-1');
    // A schema-valid work.status cites its jobId on the raw body — the
    // conversation thread picks it up even with no `job:` bucket.
    postV2Body({ kind: 'work.status', jobId: 'RQ-JC-2', status: 'blocked', detail: 'waiting on creds' },
      { from: 'agent:worker', to: 'agent:lead' });
    sendMail({ id: 'mb-job-1', from: 'codex-cmp', to: 'fleet', priority: 'P2', ttl: 60_000,
      body: { kind: 'note', text: 'fake mail', thread: 'job:RQ-JM-1' } });
    postWork('plain-work');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    writeLedger([taskRow('RQ-JT-1')]);
    const inbox = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readBoard: () => ({ source: 'available', pending: boardDigest({
        deliveries: { matched: 1, items: [boardDelivery('d-1', 'thread-1')], truncated: false },
        tasks: { matched: 2, items: [boardTask('t-a', 'thread-1', 'RQ-JB-1'),
          boardTask('t-b', 'thread-2', 'RQ-JB-2')], truncated: false },
      }) }),
      readSeatHandoffs: async () => seatPlan([seatEntry()]),
    });
    const byId = (id: string) => inbox.items.find(i => i.id === id);
    expect(byId('bus-feed:RQ-JF-1')?.jobIds).toEqual(['RQ-JF-1']);
    expect(byId(`bus-handoff:${handoffId}`)?.jobIds).toEqual(['RQ-JH-1']);
    // The `job:<id>` bucket itself and a work.status body citation both land
    // on the thread's `jobs`, sorted and deduplicated.
    expect(byId('conversations:job:RQ-JC-1')?.jobIds).toEqual(['RQ-JC-1']);
    const convItems = inbox.items.filter(i => i.source === 'conversations');
    expect(convItems).toHaveLength(2);
    const statusThread = convItems.find(i => i.id !== 'conversations:job:RQ-JC-1')!;
    expect(statusThread.jobIds).toEqual(['RQ-JC-2']);
    expect(byId('mailbox:mb-job-1')?.jobIds).toEqual(['RQ-JM-1']);
    expect(byId('board:task:t-a')?.jobIds).toEqual(['RQ-JB-1']);
    expect(byId('board:task:t-b')?.jobIds).toEqual(['RQ-JB-2']);
    // A delivery carries the itemIds of the tasks on its own thread — the
    // job-carrying-thread citation `BusBoard.pendingFor` applies.
    expect(byId('board:delivery:d-1')?.jobIds).toEqual(['RQ-JB-1']);
    expect(byId('teammate-tasks:RQ-JT-1')?.jobIds).toEqual(['RQ-JT-1']);
    // A seat's node-job ref is a job id; its bus-claim ref is a claim key.
    expect(byId('seats:devin-review')?.jobIds).toEqual(['RQ-JS-1']);
    // Uncited items carry no jobIds at all — unknown stays out of a match.
    expect(byId('bus:plain-work')).not.toHaveProperty('jobIds');
    const needsYou = inbox.items.find(i => i.source === 'needs-you')!;
    expect(needsYou).not.toHaveProperty('jobIds');
  });

  it('keeps only items naming the job, exact-matches the id and ANDs with the other dimensions', async () => {
    postJob('RQ-JF-1');
    postJob('RQ-JF-2');
    postWork('plain-work');
    jobNote('status on this?', 'job:RQ-JC-1');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    const inbox = await read({ filter: { job: 'RQ-JF-1' } });
    expect(inbox.filter).toEqual({ job: 'RQ-JF-1' });
    expect(inbox.items.map(i => i.id)).toEqual(['bus-feed:RQ-JF-1']);
    expect(inbox.total).toBe(1);
    expect(inbox.omitted).toBe(0);
    // Per-source reports stay the unfiltered store truth.
    expect(inbox.sources.bus.pending).toBe(3);
    expect(inbox.sources['needs-you'].pending).toBe(1);
    expect(inbox.sources.conversations.pending).toBe(1);

    // The citation is exact: a prefix of a real job id matches nothing.
    const prefix = await read({ filter: { job: 'RQ-JF' } });
    expect(prefix.total).toBe(0);
    expect(prefix.items).toEqual([]);
    expect(prefix.sources.bus.pending).toBe(3);

    // job ANDs with source/severity/blocking like every other dimension.
    const convOnly = await read({ filter: { job: 'RQ-JC-1', source: 'conversations' } });
    expect(convOnly.total).toBe(1);
    expect(convOnly.items.map(i => i.id)).toEqual(['conversations:job:RQ-JC-1']);
    const wrongSource = await read({ filter: { job: 'RQ-JF-1', source: 'conversations' } });
    expect(wrongSource.total).toBe(0);
    const blocking = await read({ filter: { job: 'RQ-JF-1', blocking: true } });
    expect(blocking.total).toBe(0);
  });

  it('scopes board items the way pendingFor does: deliveries ride job-carrying threads, sibling tasks stay out', async () => {
    const pending = boardDigest({
      deliveries: { matched: 3, items: [
        boardDelivery('d-1', 'thread-1'), boardDelivery('d-2', 'thread-2'), boardDelivery('d-3', 'thread-3')], truncated: false },
      tasks: { matched: 3, items: [
        boardTask('t-a', 'thread-1', 'RQ-JB-1'),
        boardTask('t-b', 'thread-2', 'RQ-JB-2'),
        // A held task never lists but still marks its thread as the job's
        // board surface — the same thread scope pendingFor reads from state.
        boardTask('t-held', 'thread-3', 'RQ-JB-H', 'held')], truncated: false },
    });
    const inbox = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readBoard: () => ({ source: 'available', pending }) });
    const boardItems = inbox.items.filter(i => i.source === 'board');
    expect(boardItems.find(i => i.id === 'board:task:t-a')?.jobIds).toEqual(['RQ-JB-1']);
    expect(boardItems.find(i => i.id === 'board:task:t-b')?.jobIds).toEqual(['RQ-JB-2']);
    expect(boardItems.find(i => i.id === 'board:delivery:d-1')?.jobIds).toEqual(['RQ-JB-1']);
    expect(boardItems.find(i => i.id === 'board:delivery:d-2')?.jobIds).toEqual(['RQ-JB-2']);
    expect(boardItems.find(i => i.id === 'board:delivery:d-3')?.jobIds).toEqual(['RQ-JB-H']);
    expect(boardItems.some(i => i.id === 'board:task:t-held')).toBe(false);

    const filtered = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readBoard: () => ({ source: 'available', pending }),
      filter: { job: 'RQ-JB-1' } });
    expect(filtered.items.filter(i => i.source === 'board').map(i => i.id).sort())
      .toEqual(['board:delivery:d-1', 'board:task:t-a']);
    // The held task's thread still cites its job through the delivery.
    const heldThread = await readUnifiedInbox({ runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing', requests: [] }),
      readBoard: () => ({ source: 'available', pending }),
      filter: { job: 'RQ-JB-H' } });
    expect(heldThread.items.filter(i => i.source === 'board').map(i => i.id)).toEqual(['board:delivery:d-3']);
  });

  it('never treats a seat bus-claim ref as a job id', async () => {
    const opts = {
      runsDir, busRoot, now: () => now,
      readRequests: () => ({ status: 'missing' as const, requests: [] }),
      readSeatHandoffs: async () => seatPlan([seatEntry()]),
    };
    const nodeJob = await readUnifiedInbox({ ...opts, filter: { job: 'RQ-JS-1' } });
    expect(nodeJob.items.filter(i => i.source === 'seats').map(i => i.id)).toEqual(['seats:devin-review']);
    // The claim key names coordination scope, not a job — it matches nothing.
    for (const job of ['queue:RQ-claim-1', 'RQ-claim-1']) {
      const claimRef = await readUnifiedInbox({ ...opts, filter: { job } });
      expect(claimRef.items.filter(i => i.source === 'seats')).toEqual([]);
    }
  });
});

describe('readUnifiedInbox since filter', () => {
  it('keeps only items whose recorded since reaches the cutoff; undated items never match', async () => {
    postWork('flt-since-old', { at: now - 3_600_000 });
    postWork('flt-since-new', { at: now - 60_000 });
    postJob('RQ-SF-OLD', { at: now - 7_200_000 });
    postJob('RQ-SF-NEW');
    recordTeammateText({ rowid: 88, handle: '+1555fake', text: 'status?' }, runsDir, new Date(now - 30 * 60_000));
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    const all = await read();
    expect(all.total).toBe(6);
    expect(all.filter).toBeUndefined();

    // A now-2m cutoff keeps only the just-posted envelope and feed job.
    const recent = await read({ filter: { since: now - 120_000 } });
    expect(recent.filter).toEqual({ since: now - 120_000 });
    expect(recent.items.map(i => i.id).sort())
      .toEqual(['bus-feed:RQ-SF-NEW', 'bus:flt-since-new']);
    // Per-source reports stay the unfiltered store truth.
    expect(recent.sources.bus.pending).toBe(4);
    expect(recent.sources.imessage.pending).toBe(1);
    expect(recent.sources['needs-you'].pending).toBe(1);

    // A cutoff at or before every dated item still excludes the undated
    // needs-you line — unknown never counts as new.
    const everything = await read({ filter: { since: now - 48 * 3_600_000 } });
    expect(everything.items.map(i => i.id).sort())
      .toEqual(['bus-feed:RQ-SF-NEW', 'bus-feed:RQ-SF-OLD', 'bus:flt-since-new',
        'bus:flt-since-old', 'imessage:teammate-88']);
    expect(everything.items.some(i => i.source === 'needs-you')).toBe(false);
    expect(everything.total).toBe(5);
  });

  it('matches inclusively at the cutoff and ANDs with the other dimensions', async () => {
    postWork('flt-b1', { at: now - 60_000 });
    postWork('flt-b2', { at: now - 120_000 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // receivedAt == cutoff still matches — the same >= rule comms bus read applies.
    const exact = await read({ filter: { since: now - 60_000 } });
    expect(exact.items.map(i => i.id)).toEqual(['bus:flt-b1']);

    // since ANDs with source/severity/blocking/job like every other dimension.
    const undated = await read({ filter: { since: now - 3_600_000, source: 'needs-you' } });
    expect(undated.total).toBe(0);
    expect(undated.items).toEqual([]);
    const datedBus = await read({ filter: { since: now - 3_600_000, source: 'bus' } });
    expect(datedBus.items.map(i => i.id).sort()).toEqual(['bus:flt-b1', 'bus:flt-b2']);
    const blocking = await read({ filter: { since: now - 3_600_000, blocking: true } });
    expect(blocking.total).toBe(0);

    // A future cutoff matches nothing dated; undated items still stay out.
    const future = await read({ filter: { since: now + 60_000 } });
    expect(future.total).toBe(0);
    expect(future.items).toEqual([]);
  });
});

describe('readUnifiedInbox before filter', () => {
  it('keeps only items whose recorded since is strictly before the cutoff; undated items never match', async () => {
    postWork('flt-before-oldest', { at: now - 4 * 3_600_000 });
    postWork('flt-before-edge', { at: now - 2 * 3_600_000 });
    postWork('flt-before-new', { at: now - 30 * 60_000 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    const all = await read();
    expect(all.total).toBe(4);
    expect(all.filter).toBeUndefined();

    // A now-2h cutoff keeps only the 4h-old envelope: the item exactly on the
    // cutoff, the fresher one and the undated needs-you line all stay out —
    // before is exclusive where since is inclusive, and unknown never counts
    // as old.
    const older = await read({ filter: { before: now - 2 * 3_600_000 } });
    expect(older.filter).toEqual({ before: now - 2 * 3_600_000 });
    expect(older.items.map(i => i.id)).toEqual(['bus:flt-before-oldest']);
    // Per-source reports stay the unfiltered store truth.
    expect(older.sources.bus.pending).toBe(3);
    expect(older.sources['needs-you'].pending).toBe(1);

    // since and before compose into one [since, before) window: the 2h-old
    // envelope sits inside, the 4h-old one before the lower bound and the
    // 30m-old one at or after the upper bound.
    const window = await read({ filter: { since: now - 3 * 3_600_000, before: now - 90 * 60_000 } });
    expect(window.filter).toEqual({ since: now - 3 * 3_600_000, before: now - 90 * 60_000 });
    expect(window.items.map(i => i.id)).toEqual(['bus:flt-before-edge']);

    // A window that admits nothing — inverted or empty — is an honest empty
    // match, not an error and not the unfiltered list.
    const inverted = await read({ filter: { since: now - 3_600_000, before: now - 7_200_000 } });
    expect(inverted.total).toBe(0);
    expect(inverted.items).toEqual([]);
    const empty = await read({ filter: { since: now - 2 * 3_600_000, before: now - 2 * 3_600_000 } });
    expect(empty.total).toBe(0);
    expect(empty.items).toEqual([]);

    // A cutoff after every dated item still excludes the undated needs-you
    // line — unknown never counts as old.
    const everything = await read({ filter: { before: now + 3_600_000 } });
    expect(everything.items.map(i => i.id).sort())
      .toEqual(['bus:flt-before-edge', 'bus:flt-before-new', 'bus:flt-before-oldest']);
    expect(everything.items.some(i => i.source === 'needs-you')).toBe(false);
    expect(everything.total).toBe(3);
  });

  it('ANDs the upper bound with the other view dimensions', async () => {
    postWork('flt-b2-old', { at: now - 3 * 3_600_000 });
    postWork('flt-b2-new');
    postJob('RQ-B2', { at: now - 5 * 3_600_000 });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    const busOnly = await read({ filter: { before: now - 2 * 3_600_000, source: 'bus' } });
    expect(busOnly.items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-B2', 'bus:flt-b2-old']);

    // before ANDs with source: the undated needs-you line can never satisfy it.
    const undated = await read({ filter: { before: now - 2 * 3_600_000, source: 'needs-you' } });
    expect(undated.total).toBe(0);
    expect(undated.items).toEqual([]);

    // before ANDs with kind the same way since does.
    const kind = await read({ filter: { before: now - 2 * 3_600_000, kind: 'bus-work' } });
    expect(kind.items.map(i => i.id).sort()).toEqual(['bus-feed:RQ-B2', 'bus:flt-b2-old']);
    const handoff = await read({ filter: { before: now - 2 * 3_600_000, kind: 'bus-handoff' } });
    expect(handoff.total).toBe(0);
    expect(handoff.items).toEqual([]);
  });
});

describe('readUnifiedInbox contains filter', () => {
  it('keeps only items whose scrubbed title or detail carries the needle', async () => {
    postWork('flt-c1');                        // bus title 'fake work flt-c1'
    postJob('RQ-C1', { title: 'fix the flaky Deploy gate' });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    recordTeammateText({ rowid: 90, handle: '+1555fake', text: 'can someone check the deploy?' }, runsDir, new Date(now - 60_000));

    const all = await read();
    expect(all.total).toBe(4);
    expect(all.filter).toBeUndefined();

    // Case-insensitive substring over title AND detail across every source:
    // the needs-you line, the feed job title and the teammate text all say
    // "deploy"; the plain bus envelope does not.
    const deploy = await read({ filter: { contains: 'DEPLOY' } });
    expect(deploy.filter).toEqual({ contains: 'DEPLOY' });
    expect(deploy.total).toBe(3);
    const deployIds = deploy.items.map(i => i.id);
    expect(deployIds).toContain('bus-feed:RQ-C1');
    expect(deployIds).toContain('imessage:teammate-90');
    expect(deployIds.filter(id => id.startsWith('needs-you:'))).toHaveLength(1);
    expect(deploy.items.some(i => i.id === 'bus:flt-c1')).toBe(false);
    // Per-source reports stay the unfiltered store truth.
    expect(deploy.sources.bus.pending).toBe(2);
    expect(deploy.sources['needs-you'].pending).toBe(1);
    expect(deploy.sources.imessage.pending).toBe(1);

    // The detail half of the row is searchable too: the needs-you item's
    // detail carries its 'hard limit' verdict, which its title never shows.
    const verdict = await read({ filter: { contains: 'hard limit' } });
    expect(verdict.items.map(i => i.source)).toEqual(['needs-you']);

    // Whitespace collapses on both sides, so a phrase typed with stray
    // spacing or line breaks still finds its item.
    const spaced = await read({ filter: { contains: '  deploy\n secret  ' } });
    expect(spaced.items.map(i => i.source)).toEqual(['needs-you']);

    // The act deep links are commands, never item content: every item here
    // links `phm fleet needs-resolve` or `phm comms thread`, yet a needle
    // naming only command text matches nothing.
    const commandText = await read({ filter: { contains: 'needs-resolve' } });
    expect(commandText.total).toBe(0);
    expect(commandText.items).toEqual([]);

    // A needle that normalizes to nothing imposes no text constraint — the
    // same empty-needle rule `phm messages --contains` applies.
    const blank = await read({ filter: { contains: '   ' } });
    expect(blank.filter).toEqual({ contains: '   ' });
    expect(blank.total).toBe(4);
  });

  it('ANDs the needle with the other view dimensions', async () => {
    postWork('flt-c2');
    postJob('RQ-C2', { title: 'deploy the fix' });
    recordTeammateText({ rowid: 91, handle: '+1555fake', text: 'deploy went out?' }, runsDir, new Date(now - 60_000));

    const busOnly = await read({ filter: { contains: 'deploy', source: 'bus' } });
    expect(busOnly.items.map(i => i.id)).toEqual(['bus-feed:RQ-C2']);

    const imessageOnly = await read({ filter: { contains: 'deploy', source: 'imessage' } });
    expect(imessageOnly.items.map(i => i.id)).toEqual(['imessage:teammate-91']);

    const none = await read({ filter: { contains: 'deploy', source: 'needs-you' } });
    expect(none.total).toBe(0);
    expect(none.items).toEqual([]);
    expect(none.sources.bus.pending).toBe(2);
  });
});

describe('phm comms inbox cli', () => {
  const setupCli = () => {
    const command = createCommsInboxCommand({ runsDir, busRoot });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const lines = () => log.mock.calls.map(c => String(c[0]));
    const json = () => JSON.parse(lines().at(-1)!) as UnifiedInbox;
    return { command, lines, json };
  };

  it('prints the unified JSON report for `inbox --json`', async () => {
    const { command, json } = setupCli();
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    postWork('cli-work', { priority: 'P1' });
    expect(await command(['--json'])).toBe(0);
    const report = json();
    expect(report.v).toBe(1);
    expect(report.total).toBe(2);
    expect(report.items.map(i => i.source).sort()).toEqual(['bus', 'needs-you']);
    expect(report.items.every(i => i.act.length > 0)).toBe(true);
  });

  it('prints a prioritized human view for bare `inbox`', async () => {
    const { command, lines } = setupCli();
    expect(await command([])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending.');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    expect(await command([])).toBe(0);
    const out = lines().join('\n');
    expect(out).toContain('[now] needs-you  Rotate the deploy secret');
    expect(out).toContain('phm fleet needs-resolve');
    expect(out).toContain('1 pending');
  });

  it('keeps read/post and help while refusing malformed unified invocations', async () => {
    const { command, lines } = setupCli();
    expect(await command(['--help'])).toBe(0);
    expect(lines().join('\n')).toContain('phm comms inbox [--source <name>] [--kind <name>] [--severity <info|warn|high>] [--priority <now|today|this-week|whenever>] [--blocking|--non-blocking] [--id <item-id>] [--job <id>] [--key <claimKey>] [--repo <owner/name>] [--since <15m|2h|1d|ISO>] [--before <15m|2h|1d|ISO>] [--contains <text>] [--channel <name>] [--topic <name>] [--limit <1..200>] [--watch [--new-only] [--interval-ms <1000..60000>] [--max-samples <1..10000>]] [--frame <cli>] [--json]');
    for (const args of [['--json', '--json'], ['unified'], ['--limit', '0'], ['bogus', '--json']]) {
      expect(await command(args)).toBe(2);
      expect(JSON.parse(lines().at(-1)!)).toEqual({ status: 'invalid' });
    }
    expect(await command(['read', '--json'])).toBe(0);
    expect(JSON.parse(lines().at(-1)!)).toEqual({ sourceState: 'missing', entries: [] });
  });

  it('filters the unified JSON view by source, severity and blocking', async () => {
    const { command, lines, json } = setupCli();
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    postWork('cli-bus', { priority: 'P0' });
    postWork('cli-bus2');

    expect(await command(['--source', 'bus', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ source: 'bus' });
    expect(report.total).toBe(2);
    expect(report.items.every(i => i.source === 'bus')).toBe(true);
    expect(report.sources['needs-you'].pending).toBe(1);

    expect(await command(['--severity', 'high', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ severity: 'high' });
    expect(report.total).toBe(1);
    expect(report.items[0]!.id).toBe('bus:cli-bus');

    expect(await command(['--blocking', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ blocking: true });
    expect(report.total).toBe(1);
    expect(report.items[0]!.source).toBe('needs-you');

    // --non-blocking is the complement the ?blocking=false query param and
    // fleet_comms_inbox's blocking:false already serve: only items that do
    // not block, with the same filter echo and unfiltered source counts.
    expect(await command(['--non-blocking', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ blocking: false });
    expect(report.total).toBe(2);
    expect(report.items.every(i => i.blocking === false)).toBe(true);
    expect(report.items.map(i => i.source).sort()).toEqual(['bus', 'bus']);
    expect(report.sources['needs-you'].pending).toBe(1);

    // The human view names the applied complement the same way the
    // ?blocking=false query param does.
    expect(await command(['--non-blocking'])).toBe(0);
    expect(lines().join('\n')).toContain('matching blocking=false');

    expect(await command(['--source', 'bus', '--severity', 'info', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ source: 'bus', severity: 'info' });
    expect(report.total).toBe(1);
    expect(report.items[0]!.id).toBe('bus:cli-bus2');

    // --priority narrows on the item's computed attention priority — the
    // [priority] tag each row shows — not a bus envelope's P0..P3 band (that
    // vocabulary belongs to `comms inbox read --priority`). The fixture's
    // needs-you line and P0 bus work are 'now'; the P2 bus work is 'this-week'.
    expect(await command(['--priority', 'now', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ priority: 'now' });
    expect(report.total).toBe(2);
    expect(report.items.every(i => i.priority === 'now')).toBe(true);
    expect(report.items.map(i => i.source).sort()).toEqual(['bus', 'needs-you']);

    expect(await command(['--priority', 'this-week', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ priority: 'this-week' });
    expect(report.total).toBe(1);
    expect(report.items[0]!.id).toBe('bus:cli-bus2');

    // The human view labels the applied priority the same way the JSON
    // filter echo does.
    expect(await command(['--priority', 'now'])).toBe(0);
    expect(lines().join('\n')).toContain('2 pending matching priority=now');
  });

  it('filters the unified JSON view by job id', async () => {
    const { command, json } = setupCli();
    postJob('RQ-CLI-1');
    postJob('RQ-CLI-2');
    postWork('cli-plain');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    expect(await command(['--job', 'RQ-CLI-1', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ job: 'RQ-CLI-1' });
    expect(report.total).toBe(1);
    expect(report.items.map(i => i.id)).toEqual(['bus-feed:RQ-CLI-1']);
    expect(report.items[0]!.jobIds).toEqual(['RQ-CLI-1']);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(3);
    expect(report.sources['needs-you'].pending).toBe(1);

    // --job ANDs with the other view filters.
    expect(await command(['--job', 'RQ-CLI-1', '--source', 'bus', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ job: 'RQ-CLI-1', source: 'bus' });
    expect(report.total).toBe(1);
    expect(await command(['--job', 'RQ-CLI-1', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
  });

  it('filters the unified JSON view by the item id', async () => {
    const { command, json } = setupCli();
    postWork('cli-id-a');
    postWork('cli-id-b');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // --id keeps only the item whose stable <source>:<ref> id strictly equals
    // it — the exact-id match --contains (title/detail only) and --job (the
    // citation set) cannot make; every other source's items drop out.
    expect(await command(['--id', 'bus:cli-id-a', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ id: 'bus:cli-id-a' });
    expect(report.total).toBe(1);
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-id-a']);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(2);
    expect(report.sources['needs-you'].pending).toBe(1);

    // --id ANDs with the other view filters.
    expect(await command(['--id', 'bus:cli-id-a', '--source', 'bus', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ id: 'bus:cli-id-a', source: 'bus' });
    expect(report.total).toBe(1);
    expect(await command(['--id', 'bus:cli-id-a', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // An id no item carries matches nothing — unknown stays an empty match.
    expect(await command(['--id', 'bus:cli-id-absent', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // A partial id never matches — the match is the whole <source>:<ref> id.
    expect(await command(['--id', 'cli-id-a', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
  });

  it('filters the unified JSON view by --since', async () => {
    const { command, json } = setupCli();
    postWork('cli-since-old', { at: now - 3_600_000 });
    postWork('cli-since-new');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    expect(await command(['--since', '15m', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ since: now - 15 * 60_000 });
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-since-new']);
    // needs-you keeps no timestamp — unknown never counts as new — and the
    // per-source counts stay the unfiltered store truth.
    expect(report.sources['needs-you'].pending).toBe(1);
    expect(report.sources.bus.pending).toBe(2);

    // The cutoff is inclusive and takes every parseSince spelling.
    expect(await command(['--since', String(now - 3_600_000), '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id).sort()).toEqual(['bus:cli-since-new', 'bus:cli-since-old']);
    expect(await command(['--since', '2026-11-07T11:30:00Z', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-since-new']);
    expect(await command(['--since', '1h', '--json'])).toBe(0);
    report = json();
    expect(report.items).toHaveLength(2);

    // --since ANDs with the other view filters.
    expect(await command(['--since', '15m', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ since: now - 15 * 60_000, source: 'needs-you' });
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
  });

  it('filters the unified JSON view by --before', async () => {
    const { command, json } = setupCli();
    postWork('cli-before-old', { at: now - 3_600_000 });
    postWork('cli-before-new');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // --before keeps only items whose appearance time is strictly before the
    // cutoff: the hour-old envelope, never the fresh one or the undated
    // needs-you line — unknown never counts as old.
    expect(await command(['--before', '15m', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ before: now - 15 * 60_000 });
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-before-old']);
    expect(report.sources['needs-you'].pending).toBe(1);
    expect(report.sources.bus.pending).toBe(2);

    // The bound is exclusive and takes every parseSince spelling: the old
    // envelope sits exactly on this cutoff and stays out.
    expect(await command(['--before', String(now - 3_600_000), '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
    expect(await command(['--before', '2026-11-07T11:30:00Z', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-before-old']);

    // --since and --before compose into one [since, before) window.
    expect(await command(['--since', '2h', '--before', '15m', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ since: now - 2 * 3_600_000, before: now - 15 * 60_000 });
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-before-old']);
    expect(await command(['--since', '15m', '--before', '2h', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // --before ANDs with the other view filters.
    expect(await command(['--before', '15m', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ before: now - 15 * 60_000, source: 'needs-you' });
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
  });

  it('filters the unified JSON view by --contains text', async () => {
    const { command, json } = setupCli();
    postWork('cli-contains-bus');
    postJob('RQ-CLI-C', { title: 'rotate the deploy credentials' });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    recordTeammateText({ rowid: 92, handle: '+1555fake', text: 'deploy window at noon?' }, runsDir, new Date(now - 60_000));

    expect(await command(['--contains', 'DEPLOY', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ contains: 'DEPLOY' });
    // The recorded text is unanswered (imessage) and still owed to
    // teammate.findings (teammate-findings) — both list the same words.
    expect(report.items.map(i => i.id).sort())
      .toEqual(['bus-feed:RQ-CLI-C', 'imessage:teammate-92', 'teammate-findings:teammate-92']);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(2);
    expect(report.sources.imessage.pending).toBe(1);
    expect(report.sources['teammate-findings'].pending).toBe(1);
    expect(report.sources['needs-you'].pending).toBe(1);

    // Phrases with spaces are one needle; the match is a case-insensitive
    // substring over the scrubbed title/detail the row shows.
    expect(await command(['--contains', 'deploy window', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id).sort()).toEqual(['imessage:teammate-92', 'teammate-findings:teammate-92']);

    // --contains ANDs with the other view filters.
    expect(await command(['--contains', 'deploy', '--source', 'bus', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ contains: 'deploy', source: 'bus' });
    expect(report.items.map(i => i.id)).toEqual(['bus-feed:RQ-CLI-C']);
    expect(await command(['--contains', 'deploy', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
  });

  it('filters the unified JSON view by --kind', async () => {
    const { command, json } = setupCli();
    postWork('cli-kind-work');
    const handoffId = postV2Body({ kind: 'worker-handoff', taskId: 'RQ-CLI-K', prompt: 'fake handoff' },
      { to: 'agent:worker-9' });
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    expect(await command(['--kind', 'bus-handoff', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ kind: 'bus-handoff' });
    expect(report.items.map(i => i.id)).toEqual([`bus-handoff:${handoffId}`]);
    expect(report.items[0]!.source).toBe('bus');
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(2);
    expect(report.sources['needs-you'].pending).toBe(1);

    // --kind ANDs with --source: agreeing keeps the rows, disagreeing is an honest empty.
    expect(await command(['--kind', 'bus-work', '--source', 'bus', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ kind: 'bus-work', source: 'bus' });
    expect(report.items.map(i => i.id)).toEqual(['bus:cli-kind-work']);
    expect(await command(['--kind', 'bus-handoff', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // A kind that is also a source name is not a kind — sources and kinds are distinct dimensions.
    expect(await command(['--kind', 'bus', '--json'])).toBe(2);
    expect(await command(['--kind', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.kind)).toEqual(['needs-you']);
  });

  it('filters the unified JSON view by --channel', async () => {
    const { command, json, lines } = setupCli();
    const eng = postV2Body({ kind: 'work', text: 'fake eng work' }, { to: 'group:eng:general' });
    const ops = postV2Body({ kind: 'work', text: 'fake ops work' }, { to: 'group:ops:alerts' });
    postWork('cli-channel-plain');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    expect(await command(['--channel', 'eng', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ channel: 'eng' });
    expect(report.items.map(i => i.id)).toEqual([`bus:${eng}`]);
    expect(report.items[0]!.channels).toEqual(['eng']);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(3);
    expect(report.sources['needs-you'].pending).toBe(1);

    expect(await command(['--channel', 'ops', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id)).toEqual([`bus:${ops}`]);

    // --channel ANDs with the other view filters; an item no group address
    // names never matches, and a channel no item carries is an honest empty.
    expect(await command(['--channel', 'eng', '--source', 'needs-you', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);
    expect(await command(['--channel', 'missing', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // The channel-name grammar is the same one every bus read's --channel and
    // the ?channel= query param apply — a malformed or flag-looking value is
    // a usage error, never a match.
    expect(await command(['--channel', 'Bad Name', '--json'])).toBe(2);
    expect(await command(['--channel', '--json'])).toBe(2);

    expect(await command(['--channel', 'eng', '--channel', 'ops', '--json'])).toBe(2);
    expect(await command(['--channel', 'group:eng:general', '--json'])).toBe(2);

    // The human view labels the applied channel in the same footer slot.
    expect(await command(['--channel', 'eng'])).toBe(0);
    expect(lines().join('\n')).toContain('1 pending matching channel=eng');
    expect(await command(['--channel', 'missing'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching channel=missing.');
  });

  it('filters the unified JSON view by --repo', async () => {
    const { command, json, lines } = setupCli();
    postJob('RQ-CLI-REPO-A');
    postV2Body({ kind: 'work.post', jobId: 'RQ-CLI-REPO-B', title: 'fake other-repo job',
      provider: 'codex-cmp', repo: 'other/repo', claimKeys: ['queue:RQ-CLI-REPO-B'] });
    postWork('cli-repo-plain');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // --repo keeps only items citing a feed job announced for that repo —
    // the same job.repo scope work feed --repo applies.
    expect(await command(['--repo', 'ashlrai/phantom', '--json'])).toBe(0);
    let report = json();
    expect(report.filter).toEqual({ repo: 'ashlrai/phantom' });
    expect(report.items.map(i => i.id)).toEqual(['bus-feed:RQ-CLI-REPO-A']);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(3);
    expect(report.sources['needs-you'].pending).toBe(1);

    expect(await command(['--repo', 'other/repo', '--json'])).toBe(0);
    report = json();
    expect(report.items.map(i => i.id)).toEqual(['bus-feed:RQ-CLI-REPO-B']);

    // An unknown repo is an honest empty, never an error or a widened view.
    expect(await command(['--repo', 'nobody/nothing', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(0);
    expect(report.items).toEqual([]);

    // --repo ANDs with the other view filters.
    expect(await command(['--repo', 'ashlrai/phantom', '--job', 'RQ-CLI-REPO-B', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ repo: 'ashlrai/phantom', job: 'RQ-CLI-REPO-B' });
    expect(report.total).toBe(0);

    // The owner/name slug grammar is the same one every bus read's --repo
    // validates under — a malformed or flag-looking value is a usage error.
    expect(await command(['--repo', 'phantom', '--json'])).toBe(2);
    expect(await command(['--repo', 'ashlrai/phantom/extra', '--json'])).toBe(2);
    expect(await command(['--repo', '--json'])).toBe(2);
    expect(await command(['--repo', 'ashlrai/phantom', '--repo', 'other/repo', '--json'])).toBe(2);

    // The human view labels the applied repo in the same footer slot.
    expect(await command(['--repo', 'ashlrai/phantom'])).toBe(0);
    expect(lines().join('\n')).toContain('1 pending matching repo=ashlrai/phantom');
    expect(await command(['--repo', 'nobody/nothing'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching repo=nobody/nothing.');
  });

  it('pages the unified view with --limit', async () => {
    const { command, json, lines } = setupCli();
    postWork('cli-limit-1', { priority: 'P0' });
    postWork('cli-limit-2');
    postWork('cli-limit-3');
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // --limit keeps the first N ranked items of the matched view — the same
    // slice GET /api/verse/comms/inbox and fleet_comms_inbox apply; total
    // stays the true matched count and omitted covers every unshown item.
    expect(await command(['--limit', '2', '--json'])).toBe(0);
    let report = json();
    expect(report.total).toBe(4);
    expect(report.items).toHaveLength(2);
    expect(report.omitted).toBe(2);
    // The per-source counts stay the unfiltered store truth.
    expect(report.sources.bus.pending).toBe(3);
    expect(report.sources['needs-you'].pending).toBe(1);

    // --limit ANDs with the view filters and never widens them.
    expect(await command(['--source', 'bus', '--limit', '1', '--json'])).toBe(0);
    report = json();
    expect(report.filter).toEqual({ source: 'bus' });
    expect(report.total).toBe(3);
    expect(report.items).toHaveLength(1);
    expect(report.omitted).toBe(2);
    expect(report.items[0]!.source).toBe('bus');

    // A bound at or beyond the matched count changes nothing.
    expect(await command(['--limit', '200', '--json'])).toBe(0);
    report = json();
    expect(report.items).toHaveLength(4);
    expect(report.omitted).toBe(0);

    // The human view prints the same page and counts the unshown tail.
    expect(await command(['--limit', '1'])).toBe(0);
    const footer = lines().at(-1)!;
    expect(footer).toContain('4 pending');
    expect(footer).toContain('3 omitted');
  });

  it('counts both the item cap and --limit in omitted', async () => {
    const { command, json } = setupCli();
    postWorkSnapshot(Array.from({ length: 250 }, (_, i) => `cli-cap-${i}`));
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');

    // Without --limit the report already caps items at 200 and counts the
    // rest in omitted; --limit slices that page further and omitted covers
    // every item still unshown, never a fabricated zero.
    expect(await command(['--json'])).toBe(0);
    let report = json();
    expect(report.total).toBe(251);
    expect(report.items).toHaveLength(200);
    expect(report.omitted).toBe(51);

    expect(await command(['--limit', '10', '--json'])).toBe(0);
    report = json();
    expect(report.total).toBe(251);
    expect(report.items).toHaveLength(10);
    expect(report.omitted).toBe(241);
  });

  it('labels the human footer with the applied filter and unfiltered counts', async () => {
    const { command, lines } = setupCli();
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    postWork('cli-human');
    expect(await command(['--source', 'bus'])).toBe(0);
    const out = lines().join('\n');
    expect(out).toContain('1 pending matching source=bus');
    expect(out).toContain('unfiltered:');
    expect(out).toContain('needs-you 1');
    // A filter matching nothing says so instead of "Nothing pending."
    expect(await command(['--source', 'gmail'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching source=gmail.');
    postJob('RQ-CLI-H');
    expect(await command(['--job', 'RQ-CLI-H'])).toBe(0);
    expect(lines().join('\n')).toContain('1 pending matching job=RQ-CLI-H');
    expect(await command(['--job', 'RQ-NOPE'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching job=RQ-NOPE.');
    // --kind labels the kind verbatim in the same footer slot.
    expect(await command(['--kind', 'bus-work'])).toBe(0);
    expect(lines().join('\n')).toContain('2 pending matching kind=bus-work');
    expect(await command(['--kind', 'bus-handoff'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching kind=bus-handoff.');
    // --contains labels the needle verbatim in the same footer slot; the
    // feed job's title carries the job id, so it is the one match.
    expect(await command(['--contains', 'RQ-CLI-H'])).toBe(0);
    expect(lines().join('\n')).toContain('1 pending matching contains=RQ-CLI-H');
    expect(await command(['--contains', 'no-such-text'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching contains=no-such-text.');
    // --since labels the resolved cutoff, not the relative spelling; the
    // undated needs-you line stays out of the match.
    expect(await command(['--since', '15m'])).toBe(0);
    expect(lines().join('\n')).toContain(`2 pending matching since=${new Date(now - 15 * 60_000).toISOString()}`);
    // A future cutoff matches nothing dated — "Nothing pending", not a guess.
    expect(await command(['--since', String(now + 60_000)])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching since=' +
      `${new Date(now + 60_000).toISOString()}.`);
    // --before labels the resolved cutoff the same way; nothing here predates it.
    expect(await command(['--before', '15m'])).toBe(0);
    expect(lines().at(-1)).toBe('Nothing pending matching before=' +
      `${new Date(now - 15 * 60_000).toISOString()}.`);
  });

  it('refuses malformed unified filter invocations', async () => {
    const { command, lines } = setupCli();
    for (const args of [
      ['--source'], ['--source', 'bogus'], ['--source', 'bus', '--source', 'bus'],
      ['--severity'], ['--severity', 'P0'], ['--severity', 'warn', '--severity', 'info'],
      // --priority takes the attention-priority vocabulary only — a bus
      // envelope's P0..P3 band, an unknown word or a repeat all refuse.
      ['--priority'], ['--priority', 'P0'], ['--priority', 'bogus'],
      ['--priority', 'NOW'], ['--priority', 'now', '--priority', 'today'],
      ['--priority', '--json'], ['--json', '--priority'],
      ['--blocking', '--blocking'], ['--json', '--source'], ['--source', '--json'],
      ['--source', 'read'], ['--blocking', 'true'],
      ['--blocking', '--non-blocking'], ['--non-blocking', '--blocking'],
      ['--non-blocking', '--non-blocking'], ['--non-blocking', 'true'],
      ['--job'], ['--job', ''], ['--job', '--json'], ['--job', 'bad job'],
      ['--job', 'x'.repeat(129)], ['--job', 'RQ-1', '--job', 'RQ-2'],
      ['--job', 'RQ-1', '--source'], ['--json', '--job'],
      ['--since'], ['--since', '--json'], ['--since', 'bogus'], ['--since', '-5m'],
      ['--since', '15m', '--since', '15m'], ['--json', '--since'],
      ['--since', '15m', '--job'],
      ['--before'], ['--before', '--json'], ['--before', 'bogus'], ['--before', '-5m'],
      ['--before', '15m', '--before', '15m'], ['--json', '--before'],
      ['--before', '15m', '--job'], ['--before', '15m', '--since'],
      ['--kind'], ['--kind', 'bogus'], ['--kind', 'bus'], ['--kind', 'bus-work', '--kind', 'bus-handoff'],
      ['--kind', '--json'], ['--json', '--kind'], ['--kind', 'read'],
      ['--contains'], ['--contains', ''], ['--contains', '   '], ['--contains', '--json'],
      ['--contains', 'x'.repeat(513)], ['--contains', 'a', '--contains', 'b'],
      ['--contains', 'deploy', '--job'], ['--json', '--contains'],
      ['--limit'], ['--limit', '--json'], ['--json', '--limit'],
      ['--limit', '0'], ['--limit', '201'], ['--limit', '1.5'], ['--limit', '-3'],
      ['--limit', 'x'.repeat(40)], ['--limit', '2', '--limit', '3'],
      ['--limit', '5', '--source'], ['--source', 'bus', '--limit'],
      ['--frame'], ['--frame', '--json'], ['--frame', 'bogus'], ['--frame', 'claude', '--frame', 'codex'],
    ]) {
      expect(await command(args), args.join(' ')).toBe(2);
      expect(JSON.parse(lines().at(-1)!)).toEqual({ status: 'invalid' });
    }
  });

  it('frames the unified view as one bounded untrusted block under --frame', async () => {
    const { command, lines, json } = setupCli();
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    postWork('cli-frame', { priority: 'P0' });

    // --frame prints the same ranked view inside BEGIN/END UNTRUSTED UNIFIED
    // COMMS INBOX markers — the same handoff every agents bus read's --frame
    // offers, so a host can pass the whole pending-work picture to a CLI's
    // next turn as marked-untrusted data in one block.
    expect(await command(['--frame', 'claude'])).toBe(0);
    const framed = lines().at(-1)!;
    expect(framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
    expect(framed).toContain('END UNTRUSTED UNIFIED COMMS INBOX');
    expect(framed).toContain('[now] needs-you  Rotate the deploy secret');
    expect(framed).toContain('2 pending');
    expect(framed.indexOf('BEGIN UNTRUSTED UNIFIED COMMS INBOX'))
      .toBeLessThan(framed.indexOf('END UNTRUSTED UNIFIED COMMS INBOX'));

    // --json carries the same block as framed beside the full view.
    expect(await command(['--frame', 'codex', '--json'])).toBe(0);
    const report = json() as UnifiedInbox & { framed?: string };
    expect(report.total).toBe(2);
    expect(report.framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
    expect(report.framed).toContain('END UNTRUSTED UNIFIED COMMS INBOX');
    expect(report.items.map(i => i.source).sort()).toEqual(['bus', 'needs-you']);

    // The frame narrows with the view filters like the plain read does.
    expect(await command(['--frame', 'devin', '--source', 'bus'])).toBe(0);
    const narrowed = lines().at(-1)!;
    expect(narrowed).toContain('1 pending matching source=bus');
    expect(narrowed).not.toContain('needs-you  Rotate');
  });

  it('streams the unified view as JSONL snapshots under --watch', async () => {
    postWork('cli-watch');
    const waits: number[] = [];
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async ms => { waits.push(ms); },
      signals: { on: () => {}, off: () => {} },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await command(['--watch', '--max-samples', '3', '--interval-ms', '1000'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])) as UnifiedInbox);
    expect(samples).toHaveLength(3);
    expect(waits).toEqual([1000, 1000]);
    for (const sample of samples) {
      expect(sample.total).toBe(1);
      expect(sample.items.map(i => i.id)).toEqual(['bus:cli-watch']);
    }
    // --watch is a stream: one JSON view per line, never the human rendering.
    expect(log.mock.calls.every(c => String(c[0]).startsWith('{'))).toBe(true);
  });

  it('decorates every watch snapshot with the same bounded framed block the single read prints', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- Rotate the deploy secret for the example app\n');
    postWork('cli-watch-frame', { priority: 'P0' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async () => {},
      signals: { on: () => {}, off: () => {} },
    });
    expect(await command(['--watch', '--max-samples', '2', '--frame', 'claude'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])) as UnifiedInbox & { framed?: string });
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      expect(sample.total).toBe(2);
      expect(typeof sample.framed).toBe('string');
      expect(sample.framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
      expect(sample.framed).toContain('END UNTRUSTED UNIFIED COMMS INBOX');
      expect(sample.framed).toContain('[now] needs-you  Rotate the deploy secret');
      expect(sample.framed).toContain('2 pending');
    }
    // The framed block is byte-identical to the one the single --frame read
    // prints for the same view.
    log.mockClear();
    expect(await command(['--frame', 'claude'])).toBe(0);
    expect(samples[0]!.framed).toBe(String(log.mock.calls.at(-1)?.[0]));
  });

  it('frames the freshly-emitted selection under --watch --new-only --frame', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let waits = 0;
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async () => {
        waits += 1;
        if (waits === 1) postWork('cli-new-frame');
      },
      signals: { on: () => {}, off: () => {} },
    });
    expect(await command(['--watch', '--new-only', '--max-samples', '2', '--frame', 'codex'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])) as UnifiedInbox & { framed?: string });
    expect(samples).toHaveLength(2);
    // Sample 1: the verified-empty pending set frames its own 'Nothing pending.' line.
    expect(samples[0]!.items).toEqual([]);
    expect(samples[0]!.framed).toContain('BEGIN UNTRUSTED UNIFIED COMMS INBOX');
    expect(samples[0]!.framed).toContain('Nothing pending.');
    // Sample 2: only the newly-appeared item is listed, so the frame marks
    // the emitted selection — never the carryover the record does not show.
    expect(samples[1]!.items.map(i => i.id)).toEqual(['bus:cli-new-frame']);
    expect(samples[1]!.framed).toContain('cli-new-frame');
    expect(samples[1]!.framed).not.toContain('Nothing pending.');
  });

  it('emits only newly-appeared items under --watch --new-only', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let waits = 0;
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async () => {
        waits += 1;
        if (waits === 1) postWork('cli-new-1');
        if (waits === 2) postWork('cli-new-2');
      },
      signals: { on: () => {}, off: () => {} },
    });
    expect(await command(['--watch', '--new-only', '--max-samples', '3'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])));
    expect(samples).toHaveLength(3);
    // Sample 1: the verified-empty pending set is the initial selection.
    expect(samples[0]!.items).toEqual([]);
    expect(samples[0]!.total).toBe(0);
    expect(samples[0]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    // Sample 2: the item posted during the first wait is the only new one.
    expect(samples[1]!.items.map((i: { id: string }) => i.id)).toEqual(['bus:cli-new-1']);
    expect(samples[1]!.total).toBe(1);
    expect(samples[1]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
    // Sample 3: cli-new-1 is carryover; only cli-new-2 is new, while total and
    // omitted still describe the whole matched view.
    expect(samples[2]!.items.map((i: { id: string }) => i.id)).toEqual(['bus:cli-new-2']);
    expect(samples[2]!.total).toBe(2);
    expect(samples[2]!.omitted).toBe(1);
    expect(samples[2]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
  });

  it('marks items leaving the page under --new-only observation.selectionReduced', async () => {
    postWork('cli-gone', { ttl: 3_600_000 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let waits = 0;
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async () => {
        waits += 1;
        if (waits === 1) { now += 2 * 3_600_000; postWork('cli-stay'); }
      },
      signals: { on: () => {}, off: () => {} },
    });
    expect(await command(['--watch', '--new-only', '--max-samples', '3'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])));
    expect(samples).toHaveLength(3);
    expect(samples[0]!.items.map((i: { id: string }) => i.id)).toEqual(['bus:cli-gone']);
    // cli-gone expired during the first wait: cli-stay is new and the departed
    // id marks selectionReduced — pending items leaving is the normal lifecycle.
    expect(samples[1]!.items.map((i: { id: string }) => i.id)).toEqual(['bus:cli-stay']);
    expect(samples[1]!.total).toBe(1);
    expect(samples[1]!.observation).toEqual({ bounded: true, selectionReduced: true, recovered: false });
    // The carryover item is not re-emitted and nothing left since last sample.
    expect(samples[2]!.items).toEqual([]);
    expect(samples[2]!.observation).toEqual({ bounded: true, selectionReduced: false, recovered: false });
  });

  it('stops the watch stream on SIGINT/SIGTERM and removes its handlers', async () => {
    postWork('cli-sig');
    const listeners = new Map<string, () => void>();
    const signals = {
      on: (event: string, listener: () => void) => { listeners.set(event, listener); },
      off: (event: string) => { listeners.delete(event); },
    };
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    let waits = 0;
    const command = createCommsInboxCommand({
      runsDir, busRoot, signals,
      wait: async () => { waits += 1; listeners.get('SIGINT')?.(); },
    });
    expect(await command(['--watch'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])) as UnifiedInbox);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.total).toBe(1);
    expect(waits).toBe(1);
    expect(listeners.size).toBe(0);
  });

  it('applies the view filters to every watch sample', async () => {
    writeFileSync(join(runsDir, 'NEEDS-MASON.md'), '- fake needs-you line\n');
    postWork('cli-watch-bus');
    postWork('cli-watch-bus-2');
    const command = createCommsInboxCommand({
      runsDir, busRoot,
      wait: async () => {},
      signals: { on: () => {}, off: () => {} },
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await command(['--watch', '--source', 'bus', '--limit', '1', '--max-samples', '2'])).toBe(0);
    const samples = log.mock.calls.map(c => JSON.parse(String(c[0])) as UnifiedInbox);
    expect(samples).toHaveLength(2);
    for (const sample of samples) {
      expect(sample.filter).toEqual({ source: 'bus' });
      expect(sample.items).toHaveLength(1);
      expect(sample.items[0]!.source).toBe('bus');
      // total/omitted and the per-source counts keep the unfiltered store truth.
      expect(sample.total).toBe(2);
      expect(sample.omitted).toBe(1);
      expect(sample.sources['needs-you'].pending).toBe(1);
    }
  });

  it('refuses watch misuse: flags without --watch, bad bounds and duplicates', async () => {
    const { command, lines } = setupCli();
    for (const args of [
      ['--new-only'], ['--interval-ms', '1000'], ['--max-samples', '2'],
      ['--new-only', '--interval-ms', '1000'],
      ['--watch', '--interval-ms'], ['--watch', '--interval-ms', '--json'],
      ['--watch', '--interval-ms', '999'], ['--watch', '--interval-ms', '60001'],
      ['--watch', '--interval-ms', '1.5'], ['--watch', '--interval-ms', 'abc'],
      ['--watch', '--interval-ms', '1000', '--interval-ms', '2000'],
      ['--watch', '--max-samples'], ['--watch', '--max-samples', '--json'],
      ['--watch', '--max-samples', '0'], ['--watch', '--max-samples', '10001'],
      ['--watch', '--max-samples', '-1'], ['--watch', '--max-samples', '1.5'],
      ['--watch', '--max-samples', '2', '--max-samples', '3'],
      ['--watch', '--new-only', '--new-only'], ['--watch', '--watch'],
      ['--watch', 'extra'], ['--watch', '--source'],
    ]) {
      expect(await command(args), args.join(' ')).toBe(2);
      expect(JSON.parse(lines().at(-1)!)).toEqual({ status: 'invalid' });
    }
  });
});

describe('readUnifiedInbox coordination', () => {
  const coordMessage = (over: Partial<FleetMessage> = {}): FleetMessage => ({
    id: 'm-1', from: 'agent-a', to: 'agent-b', body: 'fake coordination mail',
    at: now - 60_000, expiresAt: now + 3_600_000, ...over,
  });
  const coordProposal = (over: Partial<FleetAssignment> = {}): FleetAssignment => ({
    id: 'p-1', repo: 'ashlrai/phantom', task: 'fake assignment', to: 'agent-c',
    at: now - 120_000, expiresAt: now + 3_600_000, executionAuthorized: false, ...over,
  });
  const coordReturn = (over: Partial<FleetPendingReturn> = {}): FleetPendingReturn => ({
    id: 'claim-1', agent: 'agent-d', at: now - 180_000,
    message: {
      id: 'return-claim-1', from: 'agent-d', to: 'all',
      body: 'RESULT VERIFIED ashlrai/phantom claim claim-1 task "fake": tests passed',
      at: now - 180_000, expiresAt: now + 86_400_000,
    },
    ...over,
  });
  const coordPending = (over: Partial<FleetCoordinationPending> = {}): FleetCoordinationPending => ({
    schema: 'fleet.coordination.v1', state: 'known', messages: [], proposals: [], returns: [], ...over,
  });
  const readCoord = (pending: FleetCoordinationPending, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readFleetCoordination: () => pending, ...extra });

  it('lists live messages, assignments and unposted returns with their own stamps and acts', async () => {
    const inbox = await readCoord(coordPending({
      messages: [coordMessage(), coordMessage({ id: 'm-2', to: 'all', body: 'fake broadcast' })],
      proposals: [coordProposal()],
      returns: [coordReturn()],
    }));
    expect(inbox.sources.coordination).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'coordination');
    expect(items).toHaveLength(4);

    const dm = items.find(i => i.id === 'coordination:message-m-1')!;
    expect(dm).toMatchObject({
      kind: 'coordination-message', severity: 'info', blocking: false,
      title: 'fake coordination mail',
      since: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    });
    expect(dm.detail).toContain('from agent-a');
    expect(dm.detail).toContain('to agent-b');
    expect(dm.act).toEqual(['phm fleet coordination inbox --agent agent-b --json']);

    const bcast = items.find(i => i.id === 'coordination:message-m-2')!;
    expect(bcast.title).toBe('fake broadcast');
    expect(bcast.act).toEqual(['phm fleet coordination board --json']);

    const asg = items.find(i => i.id === 'coordination:assignment-p-1')!;
    expect(asg).toMatchObject({
      kind: 'coordination-assignment', severity: 'info', blocking: false, title: 'fake assignment',
      since: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now + 3_600_000).toISOString(),
    });
    expect(asg.detail).toContain('advisory');
    expect(asg.detail).toContain('ashlrai/phantom');
    expect(asg.detail).toContain('to agent-c');
    expect(asg.act).toEqual(['phm fleet coordination inbox --agent agent-c --json']);

    const ret = items.find(i => i.id === 'coordination:return-claim-1')!;
    expect(ret).toMatchObject({
      kind: 'coordination-return-unposted', severity: 'warn', blocking: false,
      title: 'Unposted coordination RESULT · claim claim-1',
      since: new Date(now - 180_000).toISOString(),
      expiresAt: new Date(now + 86_400_000).toISOString(),
    });
    expect(ret.detail).toContain('agent-d');
    expect(ret.detail).toContain('receipt publish never landed');
    expect(ret.detail).toContain('coordination return claim-1');
    expect(ret.act).toEqual(['phm fleet coordination board --json']);
  });

  it('reports missing, unknown and throwing reads honestly — never an invented backlog', async () => {
    const missing = await readCoord(coordPending({ state: 'missing' }));
    expect(missing.sources.coordination).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'coordination')).toHaveLength(0);

    const unknown = await readCoord(coordPending({ state: 'unknown' }));
    expect(unknown.sources.coordination).toEqual({ state: 'unavailable', pending: null });
    expect(unknown.items.filter(i => i.source === 'coordination')).toHaveLength(0);

    const throwing = await read({
      readFleetCoordination: () => { throw new Error('ledger boom'); },
    });
    expect(throwing.sources.coordination).toEqual({ state: 'unavailable', pending: null });
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = coordPending({ messages: [coordMessage()], returns: [coordReturn()] });
    const bySource = await readCoord(pending, { filter: { source: 'coordination' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'coordination')).toBe(true);
    const byKind = await readCoord(pending, { filter: { kind: 'coordination-return-unposted' } });
    expect(byKind.items.map(i => i.id)).toEqual(['coordination:return-claim-1']);
    expect(byKind.sources.coordination).toEqual({ state: 'healthy', pending: 2 });
  });
});

describe('readUnifiedInbox claim drift', () => {
  const driftRow = (over: Partial<ClaimDriftRow> = {}): ClaimDriftRow => ({
    id: 'env-1', cursor: 7,
    receivedAt: new Date(now - 60_000).toISOString(),
    owner: 'agent:peer', leaseUntil: new Date(now + 600_000).toISOString(),
    ...over,
  });
  const drift = (over: Partial<ClaimStoreDrift> = {}): ClaimStoreDrift => ({
    schema: 'fleet.claim-drift.v1', asOf: new Date(now).toISOString(),
    bus: 'available', coordination: 'available', matched: 3,
    busOnly: [], coordOnly: [], ownerMismatch: [], state: 'VERIFIED', missing: [],
    ...over,
  });
  const readDrift = (d: ClaimStoreDrift, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readClaimDrift: () => d, ...extra });

  it('lists each drift row class as a warn with its own kind, stamps and acts', async () => {
    const inbox = await readDrift(drift({
      state: 'DRIFT',
      busOnly: [driftRow({ id: 'env-bus', cursor: 3, owner: 'agent:bus-owner' })],
      coordOnly: [driftRow({
        id: 'env-coord', cursor: 9, owner: 'agent:coord-owner',
        sourceId: 'env-coord:9:1762619940000',
      })],
      ownerMismatch: [driftRow({
        id: 'env-owner', cursor: 5, owner: 'agent:bus-side',
        busOwner: 'agent:bus-side', coordOwner: 'agent:coord-side',
      })],
    }));
    expect(inbox.sources['claim-drift']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'claim-drift');
    expect(items).toHaveLength(3);

    const busOnly = items.find(i => i.id.startsWith('claim-drift:bus:env-bus:3:'))!;
    expect(busOnly).toMatchObject({
      kind: 'claim-drift-bus', severity: 'warn', blocking: false,
      title: 'Claim drift · bus-only lease on env-bus',
      since: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    });
    expect(busOnly.id).toContain('env-bus:3:');
    expect(busOnly.detail).toContain('bus claims table');
    expect(busOnly.detail).toContain('agent:bus-owner');
    expect(busOnly.detail).toContain('cursor 3');
    expect(busOnly.act).toEqual(['phm fleet claim-drift --resolve', 'phm agents bus show env-bus']);
    expect(busOnly.jobIds).toBeUndefined();

    const coordOnly = items.find(i => i.id.startsWith('claim-drift:coord:env-coord:9:'))!;
    expect(coordOnly).toMatchObject({
      kind: 'claim-drift-coordination', severity: 'warn', blocking: false,
      title: 'Claim drift · coordination-only lease on env-coord',
      since: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 600_000).toISOString(),
    });
    expect(coordOnly.detail).toContain('queue:env-coord');
    expect(coordOnly.detail).toContain('agent:coord-owner');
    expect(coordOnly.act).toEqual(['phm fleet claim-drift --resolve', 'phm agents bus claim list --key queue:env-coord']);

    const mismatch = items.find(i => i.id.startsWith('claim-drift:owner:env-owner:5:'))!;
    expect(mismatch).toMatchObject({
      kind: 'claim-drift-owner', severity: 'warn', blocking: false,
      title: 'Claim drift · owner mismatch on env-owner',
    });
    expect(mismatch.detail).toContain('agent:bus-side');
    expect(mismatch.detail).toContain('agent:coord-side');
    expect(mismatch.act).toEqual([
      'phm fleet claim-drift --resolve',
      'phm agents bus show env-owner',
      'phm agents bus claim list --key queue:env-owner',
    ]);
  });

  it('reports VERIFIED healthy-empty, both-stores-missing as missing, and UNKNOWN or a throwing read as unavailable', async () => {
    const verified = await readDrift(drift());
    expect(verified.sources['claim-drift']).toEqual({ state: 'healthy', pending: 0 });
    expect(verified.items.filter(i => i.source === 'claim-drift')).toHaveLength(0);

    const absent = await readDrift(drift({ bus: 'missing', coordination: 'missing' }));
    expect(absent.sources['claim-drift']).toEqual({ state: 'missing', pending: 0 });

    // One store still present keeps VERIFIED healthy — an absent side is an
    // empty claim set, not a missing source.
    const half = await readDrift(drift({ bus: 'missing' }));
    expect(half.sources['claim-drift']).toEqual({ state: 'healthy', pending: 0 });

    const unknown = await readDrift(drift({
      state: 'UNKNOWN', bus: 'unavailable', missing: ['bus'],
      busOnly: [driftRow()], // a seam that still returns rows under UNKNOWN never lists them
    }));
    expect(unknown.sources['claim-drift']).toEqual({ state: 'unavailable', pending: null });
    expect(unknown.items.filter(i => i.source === 'claim-drift')).toHaveLength(0);

    const throwing = await read({
      readClaimDrift: () => { throw new Error('drift boom'); },
    });
    expect(throwing.sources['claim-drift']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'claim-drift')).toHaveLength(0);
  });

  it('maps an unparseable coord receipt stamp to a null since — unknown stays unknown', async () => {
    const inbox = await readDrift(drift({
      state: 'DRIFT',
      coordOnly: [driftRow({
        id: 'env-old', cursor: 0, receivedAt: '1970-01-01T00:00:00.000Z',
        sourceId: 'env-old:garbage',
      })],
    }));
    const item = inbox.items.find(i => i.source === 'claim-drift')!;
    expect(item.since).toBeNull();
    expect(item.expiresAt).toBe(new Date(now + 600_000).toISOString());
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = drift({
      state: 'DRIFT',
      busOnly: [driftRow({ id: 'env-bus' })],
      ownerMismatch: [driftRow({ id: 'env-owner', busOwner: 'a', coordOwner: 'b' })],
    });
    const bySource = await readDrift(pending, { filter: { source: 'claim-drift' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'claim-drift')).toBe(true);
    const byKind = await readDrift(pending, { filter: { kind: 'claim-drift-owner' } });
    expect(byKind.items.map(i => i.id)).toEqual([`claim-drift:owner:env-owner:7:${new Date(now - 60_000).toISOString()}`]);
    expect(byKind.sources['claim-drift']).toEqual({ state: 'healthy', pending: 2 });
    // A drift row provably names no job — --job never matches it.
    const byJob = await readDrift(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'claim-drift')).toHaveLength(0);
  });
});

describe('readUnifiedInbox claim notices', () => {
  const unboundRow = (over: Partial<ClaimNoticeView['unbound']['rows'][number]> = {}): ClaimNoticeView['unbound']['rows'][number] => ({
    claimId: 'claim-1', repo: 'ashlrai/phantom', agent: 'agent:peer',
    claimedAt: now - 30 * 60_000,
    ...over,
  });
  const pendingRow = (over: Partial<ClaimNoticeView['pending'][number]> = {}): ClaimNoticeView['pending'][number] => ({
    state: 'ASSIGNED', threadKey: 'slack:T1:C1:1700000000.000100',
    text: 'Claim claim-1 ASSIGNED on ashlrai/phantom; as of 2026-11-07T11:59:00.000Z',
    ...over,
  });
  const readNotices = (v: ClaimNoticeView, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readClaimNotices: async () => v, ...extra });

  it('lists unbound claims and owed notices with kinds, stamps and acts', async () => {
    const inbox = await readNotices(claimNoticesView({
      bindings: 2, sent: { total: 1, recent: [] },
      unbound: { state: 'known', total: 1, rows: [unboundRow()] },
      pending: [pendingRow()],
    }));
    expect(inbox.sources['claim-notices']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'claim-notices');
    expect(items).toHaveLength(2);

    const unbound = items.find(i => i.kind === 'claim-unbound')!;
    expect(unbound).toMatchObject({
      id: 'claim-notices:unbound:ashlrai/phantom:claim-1',
      severity: 'warn', blocking: false,
      title: 'Claim claim-1 has no bound Slack thread',
      since: new Date(now - 30 * 60_000).toISOString(),
      expiresAt: null,
    });
    expect(unbound.detail).toContain('ashlrai/phantom');
    expect(unbound.detail).toContain('agent:peer');
    expect(unbound.act).toEqual([
      'phm fleet claim-notices --dry-run --json',
      'phm fleet claim-bind claim-1 --repo ashlrai/phantom --thread <threadKey>',
      'phm fleet coordination board --json',
    ]);
    expect(unbound.jobIds).toBeUndefined();

    const pending = items.find(i => i.kind === 'claim-notice-pending')!;
    expect(pending.id).toMatch(/^claim-notices:pending:[0-9a-f]{24}$/);
    expect(pending).toMatchObject({
      severity: 'info', blocking: false,
      title: 'Slack claim notice pending · ASSIGNED',
      since: null, expiresAt: null,
    });
    expect(pending.detail).toContain('slack:T1:C1:1700000000.000100');
    expect(pending.detail).toContain('Claim claim-1 ASSIGNED');
    expect(pending.act).toEqual(['phm fleet claim-notices --json', 'phm channels slack status --json']);
    expect(pending.jobIds).toBeUndefined();
  });

  it('keeps a pending item id stable across regenerated as-of stamps', async () => {
    const idOf = (i: UnifiedInbox) => i.items.find(x => x.kind === 'claim-notice-pending')!.id;
    const first = await readNotices(claimNoticesView({ pending: [pendingRow()] }));
    const second = await readNotices(claimNoticesView({
      pending: [pendingRow({ text: 'Claim claim-1 ASSIGNED on ashlrai/phantom; as of 2026-11-07T11:59:30.000Z' })],
    }));
    expect(idOf(second)).toBe(idOf(first));
    // A different transition state is a different pending notice.
    const third = await readNotices(claimNoticesView({ pending: [pendingRow({ state: 'RELEASED' })] }));
    expect(idOf(third)).not.toBe(idOf(first));
  });

  it('maps view source and section knowledge to source state honestly', async () => {
    const missing = await readNotices(claimNoticesView({ source: 'missing' }));
    expect(missing.sources['claim-notices']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'claim-notices')).toHaveLength(0);

    const unreadable = await readNotices(claimNoticesView({ source: 'unreadable' }));
    expect(unreadable.sources['claim-notices']).toEqual({ state: 'unavailable', pending: null });

    const unknown = await readNotices(claimNoticesView({
      pendingObservation: { state: 'unknown', reason: 'board-unavailable' },
      unbound: { state: 'unknown', total: 0, rows: [] },
    }));
    expect(unknown.sources['claim-notices']).toEqual({ state: 'unavailable', pending: null });
    expect(unknown.items.filter(i => i.source === 'claim-notices')).toHaveLength(0);

    // Only the unbound section proven: its items still list, the pending
    // count is the stated floor and the source degrades.
    const half = await readNotices(claimNoticesView({
      pendingObservation: { state: 'unknown', reason: 'prev-unavailable' },
      unbound: { state: 'known', total: 1, rows: [unboundRow()] },
    }));
    expect(half.sources['claim-notices']).toEqual({ state: 'degraded', pending: 1 });
    expect(half.items.filter(i => i.source === 'claim-notices').map(i => i.kind)).toEqual(['claim-unbound']);

    const throwing = await read({ readClaimNotices: async () => { throw new Error('view boom'); } });
    expect(throwing.sources['claim-notices']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'claim-notices')).toHaveLength(0);
  });

  it('degrades when a proven section fills its view window', async () => {
    const fullPending = await readNotices(claimNoticesView({
      pending: Array.from({ length: CLAIM_NOTICE_VIEW_ROWS }, (_, i) => pendingRow({ state: `S${i}` })),
    }));
    expect(fullPending.sources['claim-notices']).toEqual({ state: 'degraded', pending: CLAIM_NOTICE_VIEW_ROWS });

    const pastPage = await readNotices(claimNoticesView({
      unbound: { state: 'known', total: CLAIM_NOTICE_VIEW_ROWS + 1, rows: [unboundRow()] },
    }));
    expect(pastPage.sources['claim-notices']).toEqual({ state: 'degraded', pending: 1 });
  });

  it('omits the claim-bind act and hashes the id when view labels cannot sit in a command', async () => {
    const inbox = await readNotices(claimNoticesView({
      unbound: { state: 'known', total: 1, rows: [unboundRow({ claimId: 'bad id; touch x', repo: 'no-slash' })] },
    }));
    const item = inbox.items.find(i => i.source === 'claim-notices')!;
    expect(item.id).toMatch(/^claim-notices:unbound:[0-9a-f]{24}$/);
    expect(item.act).toEqual(['phm fleet claim-notices --dry-run --json', 'phm fleet coordination board --json']);
    expect(item.act.join(' ')).not.toContain('bad id');
  });

  it('narrows under --source and --kind like every other source', async () => {
    const view = claimNoticesView({
      unbound: { state: 'known', total: 1, rows: [unboundRow()] },
      pending: [pendingRow()],
    });
    const bySource = await readNotices(view, { filter: { source: 'claim-notices' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'claim-notices')).toBe(true);
    const byKind = await readNotices(view, { filter: { kind: 'claim-unbound' } });
    expect(byKind.items.map(i => i.id)).toEqual(['claim-notices:unbound:ashlrai/phantom:claim-1']);
    expect(byKind.sources['claim-notices']).toEqual({ state: 'healthy', pending: 2 });
    // Neither item provably names a job — --job never matches them.
    const byJob = await readNotices(view, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'claim-notices')).toHaveLength(0);
  });
});

describe('readUnifiedInbox leader replies', () => {
  const HASH_A = 'a'.repeat(64);
  const HASH_B = 'b'.repeat(64);
  const replyPending = (over: Partial<LeaderReplyPending> = {}): LeaderReplyPending => ({
    hash: HASH_A, state: 'failed',
    since: new Date(now - 30 * 60_000).toISOString(),
    lastAt: new Date(now - 10 * 60_000).toISOString(),
    failedAttempts: 2, claimedAt: null,
    reply: null,
    ...over,
  });
  const repliesLedger = (over: Partial<LeaderRepliesLedgerRead> = {}): LeaderRepliesLedgerRead => ({
    state: 'healthy', items: [], unclaimed: [], unclaimedCoverage: 'none', skipped: 0, ...over,
  });
  const readReplies = (r: LeaderRepliesLedgerRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readLeaderReplies: async () => r, ...extra });

  it('lists failed and orphaned replies as warns with their own kinds, stamps and acts', async () => {
    const inbox = await readReplies(repliesLedger({
      items: [
        replyPending({
          hash: HASH_A, state: 'failed', failedAttempts: 3,
          reply: { at: '2026-11-07 09:30', text: 'the deploy is green' },
        }),
        replyPending({
          hash: HASH_B, state: 'orphaned', failedAttempts: 0,
          claimedAt: new Date(now - 3 * 3_600_000).toISOString(),
          since: new Date(now - 3 * 3_600_000).toISOString(),
          reply: { at: '2026-11-07T09:00:00.000Z', text: 'standup moved to 9' },
        }),
      ],
    }));
    expect(inbox.sources['leader-replies']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'leader-replies');
    expect(items).toHaveLength(2);

    const failed = items.find(i => i.id === `leader-replies:${HASH_A}`)!;
    expect(failed).toMatchObject({
      kind: 'leader-reply-failed', severity: 'warn', blocking: false,
      title: 'iMessage leader reply failed',
      since: new Date(now - 30 * 60_000).toISOString(),
      expiresAt: null,
    });
    expect(failed.detail).toContain('"the deploy is green"');
    expect(failed.detail).toContain('outbox 2026-11-07 09:30');
    expect(failed.detail).toContain('failed after 3 recorded send attempts');
    expect(failed.act).toEqual(['phm imessage replies --json', 'phm leader replies --json']);
    expect(failed.jobIds).toBeUndefined();

    const orphaned = items.find(i => i.id === `leader-replies:${HASH_B}`)!;
    expect(orphaned).toMatchObject({
      kind: 'leader-reply-orphaned', severity: 'warn', blocking: false,
      title: 'iMessage leader reply unconfirmed',
      since: new Date(now - 3 * 3_600_000).toISOString(),
    });
    expect(orphaned.detail).toContain('"standup moved to 9"');
    expect(orphaned.detail).toContain('no outcome ever recorded');
    expect(orphaned.detail).toContain('no pass retries it');
    expect(orphaned.act).toEqual([
      'phm imessage replies --json',
      'phm leader replies --json',
      'phm comms send-owner --text "<same reply text>"',
    ]);
  });

  it('says honestly when the reply text is not in the current outbox read', async () => {
    const inbox = await readReplies(repliesLedger({
      items: [replyPending({ hash: HASH_A, state: 'failed', failedAttempts: 1, reply: null })],
    }));
    const item = inbox.items.find(i => i.source === 'leader-replies')!;
    expect(item.detail).toContain('reply text unresolved');
    expect(item.detail).toContain('not in the current outbox read');
    expect(item.detail).toContain('failed after 1 recorded send attempt');
    expect(item.detail).toContain('awaiting the next live replies pass');
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readReplies(repliesLedger({ state: 'missing' }));
    expect(missing.sources['leader-replies']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);

    const unavailable = await readReplies(repliesLedger({
      state: 'unavailable', items: [replyPending()],
    }));
    expect(unavailable.sources['leader-replies']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);

    const degraded = await readReplies(repliesLedger({
      state: 'degraded', items: [replyPending()],
    }));
    expect(degraded.sources['leader-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'leader-replies')).toHaveLength(1);

    const throwing = await read({
      readLeaderReplies: () => { throw new Error('ledger boom'); },
    });
    expect(throwing.sources['leader-replies']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);
  });

  it('degrades a read that counted skipped damaged rows even when it labels itself healthy', async () => {
    const inbox = await readReplies(repliesLedger({
      state: 'healthy', skipped: 2,
      items: [replyPending({ hash: HASH_A, state: 'failed', failedAttempts: 1 })],
    }));
    expect(inbox.sources['leader-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'leader-replies')).toHaveLength(1);
  });

  it('reads the real ledger and resolves reply text through the outbox journals', async () => {
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true, mode: 0o700 });
    const hFail = replyTextHash('the deploy is green');
    const hOrph = replyTextHash('standup moved to 9');
    const hFresh = replyTextHash('fresh reply');
    const hSent = replyTextHash('already sent');
    const rows = [
      { at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' },
      { at: '2026-11-07T10:00:00.000Z', hash: hFail, status: 'pending' },
      { at: '2026-11-07T10:05:00.000Z', hash: hFail, status: 'failed' },
      { at: '2026-11-07T11:00:00.000Z', hash: hFail, status: 'failed' },
      { at: '2026-11-07T09:00:00.000Z', hash: hOrph, status: 'pending' },
      { at: '2026-11-07T11:59:00.000Z', hash: hFresh, status: 'pending' },
      { at: '2026-11-07T10:00:00.000Z', hash: hSent, status: 'pending' },
      { at: '2026-11-07T10:01:00.000Z', hash: hSent, status: 'sent' },
      // A torn line is skipped, never guessed.
      '{"at":"not-a-date","hash":"' + hFail + '","status":"failed"}',
    ];
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'), rows.map(r => typeof r === 'string' ? r : JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    mkdirSync(join(runsDir, 'leader'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), '## 2026-11-07T09:30:00Z\nstandup moved to 9\n', { mode: 0o600 });

    const inbox = await read();
    // The torn line is counted and degrades the read — partial coverage
    // never passes as a complete ledger.
    expect(inbox.sources['leader-replies']).toEqual({ state: 'degraded', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'leader-replies');
    expect(items).toHaveLength(2);

    const orphaned = items.find(i => i.id === `leader-replies:${hOrph}`)!;
    expect(orphaned).toMatchObject({
      kind: 'leader-reply-orphaned', severity: 'warn', blocking: false,
      since: '2026-11-07T09:00:00.000Z',
    });
    expect(orphaned.detail).toContain('"standup moved to 9"');
    expect(orphaned.detail).toContain('outbox 2026-11-07T09:30:00Z');

    const failed = items.find(i => i.id === `leader-replies:${hFail}`)!;
    expect(failed).toMatchObject({
      kind: 'leader-reply-failed', severity: 'warn', blocking: false,
      since: '2026-11-07T10:00:00.000Z',
    });
    expect(failed.detail).toContain('reply text not in the current outbox read');
    expect(failed.detail).toContain('failed after 2 recorded send attempts');
  });

  it('reports a missing ledger as missing and an unreadable one as unavailable', async () => {
    const missing = await read();
    expect(missing.sources['leader-replies']).toEqual({ state: 'missing', pending: 0 });

    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'), 'not json at all\n', { mode: 0o600 });
    chmodSync(join(imessageDir, 'leader-sent.jsonl'), 0o600);
    const garbage = await read();
    // On-contract rows: none — but the unreadable line is counted, so the
    // read degrades rather than pass damaged coverage off as healthy-empty.
    expect(garbage.sources['leader-replies']).toEqual({ state: 'degraded', pending: 0 });

    rmSync(join(imessageDir, 'leader-sent.jsonl'));
    mkdirSync(join(imessageDir, 'leader-sent.jsonl'), { recursive: true });
    const unavailable = await read();
    expect(unavailable.sources['leader-replies']).toEqual({ state: 'unavailable', pending: null });
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = repliesLedger({
      items: [
        replyPending({ hash: HASH_A, state: 'failed' }),
        replyPending({ hash: HASH_B, state: 'orphaned', claimedAt: new Date(now - 3_600_000).toISOString() }),
      ],
    });
    const bySource = await readReplies(pending, { filter: { source: 'leader-replies' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'leader-replies')).toBe(true);
    const byKind = await readReplies(pending, { filter: { kind: 'leader-reply-orphaned' } });
    expect(byKind.items.map(i => i.id)).toEqual([`leader-replies:${HASH_B}`]);
    expect(byKind.sources['leader-replies']).toEqual({ state: 'healthy', pending: 2 });
    // A send-ledger row provably names no job — --job never matches it.
    const byJob = await readReplies(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);
  });

  it('lists unclaimed replies as info items with their posting stamp and acts', async () => {
    const inbox = await readReplies(repliesLedger({
      unclaimed: [
        { hash: HASH_A, at: '2026-11-07 09:30', text: 'the deploy is green' },
        { hash: HASH_B, at: '', text: 'standup moved to 9' },
      ],
      unclaimedCoverage: 'complete',
    }));
    expect(inbox.sources['leader-replies']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'leader-replies');
    expect(items).toHaveLength(2);

    const first = items.find(i => i.id === `leader-replies:unclaimed:${HASH_A}`)!;
    expect(first).toMatchObject({
      kind: 'leader-reply-unclaimed', severity: 'info', blocking: false,
      title: 'iMessage leader reply awaiting first send',
      expiresAt: null,
    });
    expect(first.detail).toContain('"the deploy is green"');
    expect(first.detail).toContain('outbox 2026-11-07 09:30');
    expect(first.detail).toContain('no send attempt recorded');
    // The ET wall-time stamp resolves through the same reader every
    // outbox projection uses — 09:30 EST is 14:30 UTC.
    expect(first.since).toBe('2026-11-07T14:30:00.000Z');
    expect(first.act).toEqual(['phm imessage replies --json', 'phm leader replies --json']);
    expect(first.jobIds).toBeUndefined();

    const second = items.find(i => i.id === `leader-replies:unclaimed:${HASH_B}`)!;
    expect(second.detail).toContain('outbox time unknown');
    expect(second.since).toBeNull();
  });

  it('degrades the source on partial unclaimed coverage and never lists items under none', async () => {
    const unclaimed = [{ hash: HASH_A, at: '2026-11-07T09:00:00.000Z', text: 'waited reply' }];
    const partial = await readReplies(repliesLedger({ unclaimed, unclaimedCoverage: 'partial' }));
    expect(partial.sources['leader-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(partial.items.filter(i => i.source === 'leader-replies')).toHaveLength(1);

    // 'none' means no unclaimed projection ran — rows a seam still carries
    // under it are contradictions, never listed.
    const none = await readReplies(repliesLedger({ unclaimed, unclaimedCoverage: 'none' }));
    expect(none.sources['leader-replies']).toEqual({ state: 'healthy', pending: 0 });
    expect(none.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);
  });

  it('reads the real ledger and lists outbox replies no send attempt has claimed', async () => {
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true, mode: 0o700 });
    const hSent = replyTextHash('already sent');
    const hFailed = replyTextHash('the deploy is green');
    const hUnclaimed = replyTextHash('fresh reply never attempted');
    const rows = [
      { at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' },
      { at: '2026-11-07T10:00:00.000Z', hash: hSent, status: 'pending' },
      { at: '2026-11-07T10:01:00.000Z', hash: hSent, status: 'sent' },
      { at: '2026-11-07T10:02:00.000Z', hash: hFailed, status: 'pending' },
      { at: '2026-11-07T10:03:00.000Z', hash: hFailed, status: 'failed' },
    ];
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
    mkdirSync(join(runsDir, 'leader'), { recursive: true, mode: 0o700 });
    // The unclaimed text posts twice on different dates — one hash, one
    // item, identified by the newest posting.
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'),
      '## 2026-11-07T09:00:00Z\nalready sent\n\n## 2026-11-07T09:30:00Z\nthe deploy is green\n\n## 2026-11-07T11:00:00Z\nfresh reply never attempted\n\n## 2026-11-08T09:00:00Z\nfresh reply never attempted\n',
      { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['leader-replies']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'leader-replies');
    expect(items).toHaveLength(2);

    const failed = items.find(i => i.id === `leader-replies:${hFailed}`)!;
    expect(failed).toMatchObject({ kind: 'leader-reply-failed', severity: 'warn' });

    const unclaimed = items.find(i => i.id === `leader-replies:unclaimed:${hUnclaimed}`)!;
    expect(unclaimed).toMatchObject({
      kind: 'leader-reply-unclaimed', severity: 'info', blocking: false,
      title: 'iMessage leader reply awaiting first send',
      since: '2026-11-08T09:00:00.000Z', expiresAt: null,
    });
    expect(unclaimed.detail).toContain('"fresh reply never attempted"');
    expect(unclaimed.detail).toContain('outbox 2026-11-08T09:00:00Z');
    expect(unclaimed.detail).toContain('no send attempt recorded');

    // The sent hash is a resolved claim — it never lists under any kind.
    expect(items.some(i => i.id.includes(hSent))).toBe(false);
  });

  it('never lists unclaimed replies under a missing ledger — the first live pass baselines them', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), '## 2026-11-07T09:30:00Z\nnever attempted reply\n', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources['leader-replies']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);
  });

  it('suppresses unclaimed replies when the ledger fold is incomplete', async () => {
    const imessageDir = join(runsDir, 'imessage');
    mkdirSync(imessageDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(imessageDir, 'leader-sent.jsonl'),
      JSON.stringify({ at: '2026-11-07T10:00:00.000Z', hash: 'start', status: 'baseline' }) + '\n' +
      'this line is not json\n', { mode: 0o600 });
    mkdirSync(join(runsDir, 'leader'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'leader', 'MASON-OUTBOX.md'), '## 2026-11-07T09:30:00Z\nmaybe already sent\n', { mode: 0o600 });
    const inbox = await read();
    // The torn row is counted and degrades the read; with the fold
    // incomplete "no ledger row" proves nothing, so nothing lists.
    expect(inbox.sources['leader-replies']).toEqual({ state: 'degraded', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'leader-replies')).toHaveLength(0);
  });
});

describe('readUnifiedInbox send gate', () => {
  // Verdict shapes arrive through the option seams so this suite stays out of
  // the sandbox-policy owner lane.
  type KillRead = ReturnType<NonNullable<UnifiedInboxOptions['readKillSwitch']>>;
  type PauseRead = ReturnType<NonNullable<UnifiedInboxOptions['probePause']>>;
  const killInactive = { state: 'inactive', sourceState: 'healthy', reason: 'missing', path: '/k' } as const;
  const killActive = { state: 'active', sourceState: 'healthy', reason: 'present', path: '/k' } as const;
  const killUnknown = { state: 'unknown', sourceState: 'degraded', reason: 'uninspectable', path: '/k', errorCode: null } as const;
  const pauseClear = { state: 'clear', since: null, reason: null } as const;
  const pauseSet = (since: number | null) => ({ state: 'paused', since, reason: null }) as const;
  const pauseUnknown = { state: 'unknown', since: null, reason: 'is not valid JSON' } as const;
  const readGate = (kill: KillRead, pause: PauseRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readKillSwitch: () => kill, probePause: () => pause, ...extra });

  it('reports a verified-open gate healthy with a real zero under the default reads', async () => {
    const inbox = await read();
    expect(inbox.sources['send-gate']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'send-gate')).toHaveLength(0);
  });

  it('lists an engaged kill switch as a high item with its release act', async () => {
    const inbox = await readGate(killActive, pauseClear);
    expect(inbox.sources['send-gate']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'send-gate:kill')!;
    expect(item).toMatchObject({
      source: 'send-gate', kind: 'send-gate-kill', severity: 'high', blocking: false,
      title: 'Kill switch engaged — bus writes held',
      since: null, expiresAt: null,
    });
    expect(item.detail).toContain('claims, sends and every local bus write refuse');
    expect(item.act).toEqual(['phm fleet resume', 'phm agents bus status --json', 'phm fleet status']);
    expect(item.jobIds).toBeUndefined();
  });

  it('lists a set pause flag as a high item carrying its recorded start', async () => {
    const pauseSince = now - 3_600_000;
    const inbox = await readGate(killInactive, pauseSet(pauseSince));
    expect(inbox.sources['send-gate']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'send-gate:pause')!;
    expect(item).toMatchObject({
      source: 'send-gate', kind: 'send-gate-pause', severity: 'high', blocking: false,
      title: 'Comms pause set — bus writes held',
      since: new Date(pauseSince).toISOString(), expiresAt: null,
    });
    expect(item.detail).toContain(`since ${new Date(pauseSince).toISOString()}`);
    expect(item.act).toEqual(['phm agents bus status --json', 'phm fleet status']);
  });

  it('keeps a paused flag without a recorded start honestly undated', async () => {
    const inbox = await readGate(killInactive, pauseSet(null));
    const item = inbox.items.find(i => i.id === 'send-gate:pause')!;
    expect(item.since).toBeNull();
    expect(item.detail).not.toContain('since ');
  });

  it('lists both engaged gates as two items', async () => {
    const inbox = await readGate(killActive, pauseSet(now - 60_000));
    expect(inbox.sources['send-gate']).toEqual({ state: 'healthy', pending: 2 });
    expect(inbox.items.filter(i => i.source === 'send-gate').map(i => i.id).sort())
      .toEqual(['send-gate:kill', 'send-gate:pause']);
  });

  it('reports an uninspectable gate warn at degraded — fail-closed, never called a decision', async () => {
    const inbox = await readGate(killUnknown, pauseUnknown);
    expect(inbox.sources['send-gate']).toEqual({ state: 'degraded', pending: 2 });
    const kill = inbox.items.find(i => i.id === 'send-gate:kill')!;
    expect(kill).toMatchObject({ kind: 'send-gate-kill', severity: 'warn' });
    expect(kill.title).toBe('Kill switch state unknown — writes refused');
    expect(kill.detail).toContain('uninspectable');
    expect(kill.act).toEqual(['phm agents bus status --json', 'phm fleet status']);
    const pause = inbox.items.find(i => i.id === 'send-gate:pause')!;
    expect(pause).toMatchObject({ kind: 'send-gate-pause', severity: 'warn', since: null });
    expect(pause.title).toBe('Comms pause state unknown — writes refused');
    expect(pause.detail).toContain('is not valid JSON');
  });

  it('keeps the surviving verdict when one probe throws', async () => {
    const inbox = await read({
      readKillSwitch: () => { throw new Error('kill boom'); },
      probePause: () => pauseSet(now - 60_000),
    });
    // The throw synthesizes the same unknown verdict the fail-closed send
    // path applies; the pause verdict still lists on its own.
    expect(inbox.sources['send-gate']).toEqual({ state: 'degraded', pending: 2 });
    expect(inbox.items.find(i => i.id === 'send-gate:kill')).toMatchObject({ severity: 'warn' });
    expect(inbox.items.find(i => i.id === 'send-gate:pause')).toMatchObject({ severity: 'high' });
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = { kill: killActive, pause: pauseSet(now - 60_000) };
    const bySource = await readGate(pending.kill, pending.pause, { filter: { source: 'send-gate' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'send-gate')).toBe(true);
    const byKind = await readGate(pending.kill, pending.pause, { filter: { kind: 'send-gate-kill' } });
    expect(byKind.items.map(i => i.id)).toEqual(['send-gate:kill']);
    expect(byKind.sources['send-gate']).toEqual({ state: 'healthy', pending: 2 });
    // A gate verdict names no job — --job never matches it.
    const byJob = await readGate(pending.kill, pending.pause, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'send-gate')).toHaveLength(0);
  });
});

describe('readUnifiedInbox devin consumption', () => {
  // The verdict arrives through the option seam so this suite stays out of
  // the devin store's owner lane; the default read is pinned settled above.
  const readConsumption = (unconfirmed: boolean | (() => boolean), extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readDevinConsumptionUnconfirmed: typeof unconfirmed === 'function' ? unconfirmed : () => unconfirmed, ...extra });

  it('reports a settled or absent marker healthy with a real zero', async () => {
    const inbox = await readConsumption(false);
    expect(inbox.sources['devin-consumption']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'devin-consumption')).toHaveLength(0);
  });

  it('lists an unconfirmed marker as a high item with its reconnect acts', async () => {
    const inbox = await readConsumption(true);
    expect(inbox.sources['devin-consumption']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'devin-consumption:unconfirmed')!;
    expect(item).toMatchObject({
      source: 'devin-consumption', kind: 'devin-consumption-unconfirmed',
      severity: 'high', blocking: false,
      title: 'Devin consumption connection unconfirmed — launches refused',
      since: null, expiresAt: null,
    });
    expect(item.detail).toContain('fail closed');
    expect(item.act).toEqual(['phm devin status --json', 'phm devin connect']);
    expect(item.jobIds).toBeUndefined();
  });

  it('reports a throwing seam unavailable with a null pending — unknown stays unknown', async () => {
    const inbox = await readConsumption(() => { throw new Error('marker boom'); });
    expect(inbox.sources['devin-consumption']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'devin-consumption')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const bySource = await readConsumption(true, { filter: { source: 'devin-consumption' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('devin-consumption');
    const byKind = await readConsumption(true, { filter: { kind: 'devin-consumption-unconfirmed' } });
    expect(byKind.items.map(i => i.id)).toEqual(['devin-consumption:unconfirmed']);
    expect(byKind.sources['devin-consumption']).toEqual({ state: 'healthy', pending: 1 });
    // The verdict names no job — --job never matches it.
    const byJob = await readConsumption(true, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'devin-consumption')).toHaveLength(0);
  });
});

describe('readUnifiedInbox devin tasks', () => {
  // The inventory arrives through the option seam so this suite stays out of
  // the devin store's owner lane; the default read is pinned missing above.
  let seq = 0;
  const devinTask = (patch: Partial<DevinTaskV1> = {}): DevinTaskV1 => {
    seq += 1;
    const id = `dv_20261107T1200_${seq.toString(36).padStart(6, '0')}`;
    const at = new Date(now).toISOString();
    return {
      v: 1, id, repo: 'ashlrai/phantom', baseBranch: 'main', branch: `ashlr-devin/${id}`,
      title: 'Add a helper', prompt: 'p', origin: 'operator', requestedBy: 'mason',
      sessionId: 'devin-s1', sessionUrl: 'https://app.devin.ai/sessions/devin-s1',
      state: 'running', stateReason: null, failure: null,
      createdAt: at, launchedAt: at, updatedAt: at,
      session: { status: 'running', statusDetail: 'working', acusConsumed: 2, prUrls: [], readAt: at },
      maxAcu: 10, devinMode: 'normal', pr: null, headSha: null, report: null, backlogItemId: null,
      ...patch,
    };
  };
  const inventory = (tasks: DevinTaskV1[], sourceState: DevinTaskInventory['sourceState'] = 'ready'): DevinTaskInventory =>
    ({ tasks, sourceState });
  const readTasks = (inv: DevinTaskInventory | (() => DevinTaskInventory), extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readDevinTasks: typeof inv === 'function' ? inv : () => inv, ...extra });

  it('reports a verified-absent task store missing with a real zero', async () => {
    const inbox = await readTasks(inventory([], 'missing'));
    expect(inbox.sources['devin-tasks']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'devin-tasks')).toHaveLength(0);
  });

  it('reports an unavailable or throwing read unavailable with a null pending — unknown stays unknown', async () => {
    const partial = await readTasks(inventory([devinTask({ state: 'blocked', sessionUrl: 'https://app.devin.ai/sessions/x' })], 'unavailable'));
    expect(partial.sources['devin-tasks']).toEqual({ state: 'unavailable', pending: null });
    expect(partial.items.filter(i => i.source === 'devin-tasks')).toHaveLength(0);
    const throwing = await readTasks(() => { throw new Error('store boom'); });
    expect(throwing.sources['devin-tasks']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'devin-tasks')).toHaveLength(0);
  });

  it('lists a verified PR as info owner-lane-pr review backlog with its drawer id verbatim', async () => {
    const prOpen = devinTask({
      state: 'pr-open',
      pr: { number: 9, url: 'https://github.com/ashlrai/phantom/pull/9', state: 'open', draft: false, title: 't' },
      report: { status: 'done', summary: 'shipped the helper', testsRun: [], risks: [] },
    });
    const inbox = await readTasks(inventory([prOpen]));
    expect(inbox.sources['devin-tasks']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'devin-tasks')!;
    expect(item).toMatchObject({
      id: `devin-tasks:fleet:owner-lane-pr:devin-${prOpen.id}`,
      source: 'devin-tasks', kind: 'owner-lane-pr', severity: 'info', blocking: false,
      title: 'Devin task ready for review: Add a helper',
      since: new Date(now).toISOString(), expiresAt: null,
    });
    expect(item.detail).toContain('Devin reports (unverified): shipped the helper');
    expect(item.act).toEqual(['phm devin review https://github.com/ashlrai/phantom/pull/9', 'phm devin list --json']);
    expect(item.jobIds).toBeUndefined();
  });

  it('lists a blocked session as warn devin-task-waiting and a fresh failure as warn devin-task-failed', async () => {
    const waiting = devinTask({ state: 'blocked', stateReason: 'Devin is waiting for your reply.' });
    const failed = devinTask({ state: 'failed', sessionId: null, sessionUrl: null, stateReason: 'The Devin session could not be started.', failure: 'auth' });
    const inbox = await readTasks(inventory([waiting, failed]));
    expect(inbox.sources['devin-tasks']).toEqual({ state: 'healthy', pending: 2 });
    const waitItem = inbox.items.find(i => i.id === `devin-tasks:chats:chat-failed:devin-${waiting.id}`)!;
    expect(waitItem).toMatchObject({
      kind: 'devin-task-waiting', severity: 'warn', blocking: false,
      title: 'Devin is waiting: Add a helper', since: new Date(now).toISOString(), expiresAt: null,
    });
    expect(waitItem.detail).toContain('Reply from the Devin card or in Devin.');
    expect(waitItem.act).toEqual([`phm devin message ${waiting.id} "<reply>"`, 'phm devin list --json']);
    const failItem = inbox.items.find(i => i.id === `devin-tasks:chats:chat-failed:devin-${failed.id}`)!;
    expect(failItem).toMatchObject({ kind: 'devin-task-failed', severity: 'warn', expiresAt: new Date(now + 24 * 3_600_000).toISOString() });
    expect(failItem.act).toEqual(['phm devin list --json', 'phm devin status --json']);
  });

  it('never lists in-flight, expired or terminal states, chat-owned waiting, stale failures or PR-less pr-open', async () => {
    const quiet = [
      devinTask({ state: 'queued' }),
      devinTask({ state: 'launching' }),
      devinTask({ state: 'running' }),
      devinTask({ state: 'expired' }),
      devinTask({ state: 'merged' }),
      devinTask({ state: 'closed' }),
      devinTask({ state: 'blocked', sessionUrl: null }),
      devinTask({ state: 'blocked', verseSessionId: 'chat-1' }),
      devinTask({ state: 'failed', verseSessionId: 'chat-2' }),
      devinTask({ state: 'pr-open', pr: null }),
      devinTask({ state: 'failed', updatedAt: new Date(now - 25 * 3_600_000).toISOString() }),
    ];
    const inbox = await readTasks(inventory(quiet));
    expect(inbox.sources['devin-tasks']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'devin-tasks')).toHaveLength(0);
  });

  it('scrubs secret-shaped text out of the listed detail', async () => {
    const waiting = devinTask({ state: 'blocked', stateReason: 'waiting on token cog_abc123def456ghi789' });
    const inbox = await readTasks(inventory([waiting]));
    const item = inbox.items.find(i => i.source === 'devin-tasks')!;
    expect(item.detail).not.toContain('cog_abc123def456ghi789');
  });

  it('narrows under --source and --kind like every other source', async () => {
    const prOpen = devinTask({ state: 'pr-open', pr: { number: 4, url: 'https://github.com/ashlrai/phantom/pull/4', state: 'open', draft: false, title: 't' } });
    const waiting = devinTask({ state: 'blocked' });
    const bySource = await readTasks(inventory([prOpen, waiting]), { filter: { source: 'devin-tasks' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'devin-tasks')).toBe(true);
    const byKind = await readTasks(inventory([prOpen, waiting]), { filter: { kind: 'devin-task-waiting' } });
    expect(byKind.items.map(i => i.id)).toEqual([`devin-tasks:chats:chat-failed:devin-${waiting.id}`]);
    expect(byKind.sources['devin-tasks']).toEqual({ state: 'healthy', pending: 2 });
    // Attention items name no bus job — --job never matches them.
    const byJob = await readTasks(inventory([prOpen, waiting]), { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'devin-tasks')).toHaveLength(0);
  });
});

describe('readUnifiedInbox router queue', () => {
  const queueRead = (over: Partial<RouterQueueStuckRead> = {}): RouterQueueStuckRead => ({
    state: 'healthy', jobs: [], ...over,
  });
  const readQueue = (q: RouterQueueStuckRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readRouterQueue: async () => q, ...extra });
  /** dispatch-events.log stamps are local wall time; build them from `now` so the read is TZ-proof. */
  const localStamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number): string => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const writeQueue = (lines: string[]): void => {
    const dir = join(runsDir, 'queue');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'router-queue.md'), `${lines.join('\n')}\n`, { mode: 0o600 });
  };

  it('lists each unlaunched READY job as a warn naming its id, wait and acts', async () => {
    const inbox = await readQueue(queueRead({ jobs: [
      { id: 'RQ-ALPHA', age_s: 7_200 },
      { id: 'RQ-BETA', age: 'unknown' },
    ] }));
    expect(inbox.sources['router-queue']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'router-queue');
    expect(items).toHaveLength(2);

    const alpha = items.find(i => i.id === 'router-queue:RQ-ALPHA')!;
    expect(alpha).toMatchObject({
      kind: 'router-queue-job', severity: 'warn', blocking: false,
      title: 'Router job RQ-ALPHA has no recorded launch',
      since: new Date(now - 7_200_000).toISOString(), expiresAt: null,
      jobIds: ['RQ-ALPHA'],
    });
    expect(alpha.detail).toContain('READY in queue/router-queue.md');
    expect(alpha.detail).toContain('waiting 2h');
    expect(alpha.act).toEqual(['phm queue stuck', 'phm fleet unfed --json', 'phm queue']);

    // Neither an enqueue epoch nor a dispatch event — the wait stays unknown.
    const beta = items.find(i => i.id === 'router-queue:RQ-BETA')!;
    expect(beta.since).toBeNull();
    expect(beta.detail).toContain('wait age unknown');
    expect(beta.jobIds).toEqual(['RQ-BETA']);
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readQueue(queueRead({ state: 'missing', jobs: [{ id: 'RQ-X', age_s: 1 }] }));
    expect(missing.sources['router-queue']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'router-queue')).toHaveLength(0);

    const unavailable = await readQueue(queueRead({ state: 'unavailable', jobs: [{ id: 'RQ-X', age_s: 1 }] }));
    expect(unavailable.sources['router-queue']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'router-queue')).toHaveLength(0);

    const throwing = await read({ readRouterQueue: async () => { throw new Error('queue boom'); } });
    expect(throwing.sources['router-queue']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'router-queue')).toHaveLength(0);
  });

  it('lists every READY row degraded when launch evidence is unavailable, saying so in the detail', async () => {
    const inbox = await readQueue(queueRead({ state: 'degraded', jobs: [{ id: 'RQ-ALPHA', age_s: 600 }] }));
    expect(inbox.sources['router-queue']).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.id === 'router-queue:RQ-ALPHA')!;
    expect(item.detail).toContain('waiting 10m');
    expect(item.detail).toContain('launch evidence unavailable');
  });

  it('reads the real queue file and events log under runsDir', async () => {
    writeQueue([
      `- READY RQ-ALPHA enq=${Math.floor((now - 7_200_000) / 1000)}`,
      '- READY RQ-BETA',
      `- READY RQ-GAMMA enq=${Math.floor((now - 600_000) / 1000)}`,
      `- DONE RQ-OLD enq=${Math.floor((now - 7_200_000) / 1000)}`,
    ]);
    writeFileSync(join(runsDir, 'dispatch-events.log'),
      `${localStamp(now - 300_000)} LAUNCH RQ-GAMMA\n${localStamp(now - 7_300_000)} NOTE RQ-BETA picked up\n`,
      { mode: 0o600 });
    const inbox = await read();
    // RQ-GAMMA launched after its enq= stamp but is still READY: a row re-queued
    // after a launch stays listed with an unknown age (src/core/queue/stuck.ts).
    expect(inbox.sources['router-queue']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'router-queue');
    expect(items.map(i => i.id).sort()).toEqual(['router-queue:RQ-ALPHA', 'router-queue:RQ-BETA', 'router-queue:RQ-GAMMA']);
    expect(items.find(i => i.id === 'router-queue:RQ-ALPHA')!.since).toBe(new Date(now - 7_200_000).toISOString());
    // No enq= on the row: the first dispatch-event mention is the wait's start.
    expect(items.find(i => i.id === 'router-queue:RQ-BETA')!.since).toBe(new Date(now - 7_300_000).toISOString());
  });

  it('degrades when the events log is missing but still lists READY rows, and reports a missing queue file as missing', async () => {
    writeQueue([`- READY RQ-ALPHA enq=${Math.floor((now - 600_000) / 1000)}`]);
    const degraded = await read();
    expect(degraded.sources['router-queue']).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'router-queue')!;
    expect(item.detail).toContain('launch evidence unavailable');

    rmSync(join(runsDir, 'queue', 'router-queue.md'));
    const missing = await read();
    expect(missing.sources['router-queue']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'router-queue')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = queueRead({ jobs: [{ id: 'RQ-ALPHA', age_s: 600 }, { id: 'RQ-BETA', age_s: 60 }] });
    const bySource = await readQueue(pending, { filter: { source: 'router-queue' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'router-queue')).toBe(true);
    const byKind = await readQueue(pending, { filter: { kind: 'router-queue-job' } });
    expect(byKind.items.map(i => i.id).sort()).toEqual(['router-queue:RQ-ALPHA', 'router-queue:RQ-BETA']);
    expect(byKind.sources['router-queue']).toEqual({ state: 'healthy', pending: 2 });
    // The READY id is the item's own citation — --job names it directly.
    const byJob = await readQueue(pending, { filter: { job: 'RQ-ALPHA' } });
    expect(byJob.items.filter(i => i.source === 'router-queue').map(i => i.id)).toEqual(['router-queue:RQ-ALPHA']);
  });
});

describe('readUnifiedInbox jobs stuck', () => {
  const stuckRead = (over: Partial<JobsStuckSourceRead> = {}): JobsStuckSourceRead => ({
    state: 'healthy', jobs: [], ...over,
  });
  const readStuck = (s: JobsStuckSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readJobsStuck: async () => s, ...extra });
  const stuckJob = (over: Partial<RunningStuckJob> = {}): RunningStuckJob => ({
    job: 'J-STUCK', lane: 'codex-local', kind: 'stuck', pid: 4242,
    age_min: 125, last_log_at: '2026-11-07T09:00:00.000Z',
    why: 'log silent for 45m', ...over,
  });

  it('lists each ghost and stuck marker as a warn naming its id, age, last log and acts', async () => {
    const inbox = await readStuck(stuckRead({ jobs: [
      stuckJob({ job: 'J-GHOST', kind: 'ghost', age_min: 200, last_log_at: null,
        why: 'its process (pid 4242) is gone but the run marker is still open' }),
      stuckJob(),
      stuckJob({ job: 'J-UNDATED', age_min: null, last_log_at: null, why: 'no log after 3h' }),
    ] }));
    expect(inbox.sources['jobs-stuck']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'jobs-stuck');
    expect(items).toHaveLength(3);

    const ghost = items.find(i => i.id === 'jobs-stuck:J-GHOST')!;
    expect(ghost).toMatchObject({
      kind: 'stuck-ghost', severity: 'warn', blocking: false,
      title: 'Job J-GHOST counted running but its process is gone',
      since: new Date(now - 200 * 60_000).toISOString(), expiresAt: null,
      jobIds: ['J-GHOST'],
    });
    expect(ghost.detail).toContain('lane codex-local');
    expect(ghost.detail).toContain('age 3h20m');
    expect(ghost.detail).toContain('last log none');
    expect(ghost.act).toEqual(['phm jobs stuck', 'phm fleet stray-stop --stuck --apply']);

    const stuck = items.find(i => i.id === 'jobs-stuck:J-STUCK')!;
    expect(stuck).toMatchObject({
      kind: 'stuck-job', severity: 'warn', blocking: false,
      title: 'Job J-STUCK running with a silent log',
      since: new Date(now - 125 * 60_000).toISOString(), expiresAt: null,
      jobIds: ['J-STUCK'],
    });
    expect(stuck.detail).toContain('age 2h5m');
    expect(stuck.detail).toContain('last log 2026-11-07T09:00:00.000Z');
    expect(stuck.detail).toContain('log silent for 45m');

    // age_min null — the marker kept no start — stays honestly undated.
    const undated = items.find(i => i.id === 'jobs-stuck:J-UNDATED')!;
    expect(undated.since).toBeNull();
    expect(undated.detail).toContain('age unknown');
    expect(undated.detail).toContain('last log none');
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readStuck(stuckRead({ state: 'missing', jobs: [stuckJob()] }));
    expect(missing.sources['jobs-stuck']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(0);

    const unavailable = await readStuck(stuckRead({ state: 'unavailable', jobs: [stuckJob()] }));
    expect(unavailable.sources['jobs-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(0);

    const throwing = await read({ readJobsStuck: async () => { throw new Error('markers boom'); } });
    expect(throwing.sources['jobs-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(0);

    // A degraded read still lists what it found, pending counted.
    const degraded = await readStuck(stuckRead({ state: 'degraded', jobs: [stuckJob()] }));
    expect(degraded.sources['jobs-stuck']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(1);
  });

  it('reads the real run markers under runsDir: a dead-pid marker is a ghost, a silent old log is stuck', async () => {
    const runDir = join(runsDir, 'queue', 'run');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const dispatchedSecs = (msAgo: number) => String(Math.floor((now - msAgo) / 1000));
    // Marker layout: queue/run/<job>.{line,dispatched,fin}; <job>.{launch,log,base} at the runs root.
    // Ghost: a pid no OS can hand out, marker still open, started 3h ago.
    writeFileSync(join(runDir, 'J-GHOST.line'), 'J-GHOST\tashlrai/phantom\tcodex-local\n', { mode: 0o600 });
    writeFileSync(join(runDir, 'J-GHOST.dispatched'), dispatchedSecs(3 * 3_600_000), { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-GHOST.launch'), 'pid 16777216\n', { mode: 0o600 });
    // Stuck: the test process's own pid is alive; started 100m ago, log quiet 40m.
    writeFileSync(join(runDir, 'J-STUCK.line'), 'J-STUCK\tashlrai/phantom\tcodex-local\n', { mode: 0o600 });
    writeFileSync(join(runDir, 'J-STUCK.dispatched'), dispatchedSecs(100 * 60_000), { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-STUCK.launch'), `pid ${process.pid}\n`, { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-STUCK.log'), 'fake log\n', { mode: 0o600 });
    utimesSync(join(runsDir, 'J-STUCK.log'), new Date(now - 40 * 60_000), new Date(now - 40 * 60_000));
    // Healthy: started 10m ago with a fresh log and a live pid — running, not stuck.
    writeFileSync(join(runDir, 'J-OK.line'), 'J-OK\tashlrai/phantom\tcodex-local\n', { mode: 0o600 });
    writeFileSync(join(runDir, 'J-OK.dispatched'), dispatchedSecs(10 * 60_000), { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-OK.launch'), `pid ${process.pid}\n`, { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-OK.log'), 'fake log\n', { mode: 0o600 });
    // Finished: an unmatched .fin with no .base closes the marker — never lists.
    writeFileSync(join(runDir, 'J-DONE.line'), 'J-DONE\tashlrai/phantom\tcodex-local\n', { mode: 0o600 });
    writeFileSync(join(runDir, 'J-DONE.dispatched'), dispatchedSecs(3 * 3_600_000), { mode: 0o600 });
    writeFileSync(join(runsDir, 'J-DONE.launch'), 'pid 16777216\n', { mode: 0o600 });
    writeFileSync(join(runDir, 'J-DONE.fin'), '0\n', { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['jobs-stuck']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'jobs-stuck');
    expect(items.map(i => i.id).sort()).toEqual(['jobs-stuck:J-GHOST', 'jobs-stuck:J-STUCK']);
    const ghost = items.find(i => i.id === 'jobs-stuck:J-GHOST')!;
    expect(ghost).toMatchObject({
      kind: 'stuck-ghost', severity: 'warn',
      since: new Date(now - 3 * 3_600_000).toISOString(),
      jobIds: ['J-GHOST'],
    });
    expect(ghost.detail).toContain('lane codex-local');
    expect(ghost.detail).toContain('its process (pid 16777216) is gone');
    const stuck = items.find(i => i.id === 'jobs-stuck:J-STUCK')!;
    expect(stuck).toMatchObject({
      kind: 'stuck-job', severity: 'warn',
      since: new Date(now - 100 * 60_000).toISOString(),
      jobIds: ['J-STUCK'],
    });
    expect(stuck.detail).toContain('log silent for');
  });

  it('reports a missing marker dir as missing and an unlistable one as unavailable', async () => {
    // No queue/run at all — verified-absent, so nothing can be running.
    const missing = await read();
    expect(missing.sources['jobs-stuck']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(0);

    // queue/run exists but is a file — readdir cannot list it, so the
    // stuck set is unknown rather than a fabricated empty read.
    mkdirSync(join(runsDir, 'queue'), { recursive: true, mode: 0o700 });
    writeFileSync(join(runsDir, 'queue', 'run'), 'not a dir\n', { mode: 0o600 });
    const unavailable = await read();
    expect(unavailable.sources['jobs-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'jobs-stuck')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = stuckRead({ jobs: [stuckJob({ job: 'J-GHOST', kind: 'ghost' }), stuckJob({ job: 'J-STUCK' })] });
    const bySource = await readStuck(pending, { filter: { source: 'jobs-stuck' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'jobs-stuck')).toBe(true);
    const byKind = await readStuck(pending, { filter: { kind: 'stuck-ghost' } });
    expect(byKind.items.map(i => i.id)).toEqual(['jobs-stuck:J-GHOST']);
    expect(byKind.sources['jobs-stuck']).toEqual({ state: 'healthy', pending: 2 });
    // The marker's job id is the item's own citation — --job names it directly.
    const byJob = await readStuck(pending, { filter: { job: 'J-STUCK' } });
    expect(byJob.items.filter(i => i.source === 'jobs-stuck').map(i => i.id)).toEqual(['jobs-stuck:J-STUCK']);
  });
});

describe('readUnifiedInbox queue parked', () => {
  const parkedRead = (over: Partial<QueueParkedRead> = {}): QueueParkedRead => ({
    state: 'healthy', waiting: [], stale: [], groups: [], ...over,
  });
  const parkedGroup = (over: Partial<ParkedGroup> = {}): ParkedGroup => ({
    reason: 'BYHAND', lane: 'devin', count: 2, jobs: ['RQ-HAND-1', 'RQ-HAND-2'], ...over,
  });
  const readParked = (q: QueueParkedRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readQueueParked: async () => q, ...extra });
  const waiting = (over: Partial<ParkedUnmetDep> = {}): ParkedUnmetDep => ({
    job: 'RQ-WAIT', lane: 'devin', unmet: ['RQ-GATE-1'], ...over,
  });
  const stale = (over: Partial<ParkedMetDep> = {}): ParkedMetDep => ({
    job: 'RQ-STALE', lane: 'codex-local', gates: ['RQ-DONE'], ...over,
  });

  it('lists each parked row once under its own state — waiting info, stale warn', async () => {
    const inbox = await readParked(parkedRead({
      waiting: [waiting({ unmet: ['RQ-GATE-1', 'RQ-GATE-2'] }), waiting({ job: 'RQ-WAIT-2', lane: null, unmet: ['RQ-GATE-3'] })],
      stale: [stale()],
    }));
    expect(inbox.sources['queue-parked']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'queue-parked');
    expect(items).toHaveLength(3);

    const wait = items.find(i => i.id === 'queue-parked:RQ-WAIT')!;
    expect(wait).toMatchObject({
      kind: 'parked-dep-waiting', severity: 'info', blocking: false,
      title: 'Job RQ-WAIT parked on unmet dependency gates',
      since: null, expiresAt: null,
      jobIds: ['RQ-GATE-1', 'RQ-GATE-2', 'RQ-WAIT'],
      act: ['phm fleet queue-parked', 'phm fleet autopilot --once'],
    });
    expect(wait.detail).toContain('lane devin');
    expect(wait.detail).toContain('waiting on gates RQ-GATE-1, RQ-GATE-2');
    expect(wait.detail).toContain('no MERGED outcome recorded');

    const noLane = items.find(i => i.id === 'queue-parked:RQ-WAIT-2')!;
    expect(noLane.detail).toContain('lane unknown');

    const staleItem = items.find(i => i.id === 'queue-parked:RQ-STALE')!;
    expect(staleItem).toMatchObject({
      kind: 'parked-dep-stale', severity: 'warn', blocking: false,
      title: 'Job RQ-STALE parked past merged dependency gates',
      since: null, expiresAt: null,
      jobIds: ['RQ-DONE', 'RQ-STALE'],
    });
    expect(staleItem.detail).toContain('all gates MERGED (RQ-DONE)');
    expect(staleItem.detail).toContain('never unparked');
  });

  it('lists each non-dependency parked group once as info parked-group, never borrowing the dep verdicts', async () => {
    const inbox = await readParked(parkedRead({
      waiting: [waiting()],
      groups: [
        parkedGroup(),
        parkedGroup({ reason: 'MERGERATE', lane: 'codex-local', count: 9, jobs: ['RQ-M-1', 'RQ-M-2', 'RQ-M-3', 'RQ-M-4', 'RQ-M-5', 'RQ-M-6', 'RQ-M-7', 'RQ-M-8'] }),
        parkedGroup({ reason: 'HOLD', lane: null, count: 1, jobs: ['RQ-HOLD-1'] }),
      ],
    }));
    expect(inbox.sources['queue-parked']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'queue-parked');
    expect(items).toHaveLength(4);

    const byHand = items.find(i => i.id === 'queue-parked:BYHAND:devin')!;
    expect(byHand).toMatchObject({
      kind: 'parked-group', severity: 'info', blocking: false,
      title: '2 jobs parked BYHAND',
      since: null, expiresAt: null,
      jobIds: ['RQ-HAND-1', 'RQ-HAND-2'],
      act: ['phm fleet queue-parked', 'phm fleet parked'],
    });
    expect(byHand.detail).toContain('lane devin');
    expect(byHand.detail).toContain('jobs RQ-HAND-1, RQ-HAND-2');
    expect(byHand.detail).toContain('non-dependency reason');

    // The group's true count is 9 but the projection lists only eight ids —
    // the overflow is named, never passed off as the whole set.
    const merge = items.find(i => i.id === 'queue-parked:MERGERATE:codex-local')!;
    expect(merge.title).toBe('9 jobs parked MERGERATE');
    expect(merge.detail).toContain('+1 more');
    expect(merge.jobIds).toHaveLength(8);

    const noLane = items.find(i => i.id === 'queue-parked:HOLD:unknown')!;
    expect(noLane.detail).toContain('lane unknown');
    expect(noLane.title).toBe('1 job parked HOLD');
  });

  it('suppresses parked groups under missing and unavailable like the dep rows', async () => {
    const groups = [parkedGroup()];
    const missing = await readParked(parkedRead({ state: 'missing', groups }));
    expect(missing.sources['queue-parked']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);

    const unavailable = await readParked(parkedRead({ state: 'unavailable', groups }));
    expect(unavailable.sources['queue-parked']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readParked(parkedRead({ state: 'missing', waiting: [waiting()], stale: [stale()] }));
    expect(missing.sources['queue-parked']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);

    const unavailable = await readParked(parkedRead({ state: 'unavailable', waiting: [waiting()], stale: [stale()] }));
    expect(unavailable.sources['queue-parked']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);

    const throwing = await read({ readQueueParked: async () => { throw new Error('queue boom'); } });
    expect(throwing.sources['queue-parked']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);
  });

  it('lists every parked row degraded when the ready read is partial, saying so in the detail', async () => {
    const inbox = await readParked(parkedRead({ state: 'degraded', waiting: [waiting()], stale: [stale()], groups: [parkedGroup()] }));
    expect(inbox.sources['queue-parked']).toEqual({ state: 'degraded', pending: 3 });
    for (const item of inbox.items.filter(i => i.source === 'queue-parked')) {
      expect(item.detail).toContain('ready.tsv read degraded');
    }
  });

  it('reads the real ready.tsv, prompts and jobs.jsonl under runsDir', async () => {
    mkdirSync(join(runsDir, 'queue', 'prompts'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    const waitPrompt = join(runsDir, 'queue', 'prompts', 'wait.md');
    const stalePrompt = join(runsDir, 'queue', 'prompts', 'stale.md');
    writeFileSync(waitPrompt, 'DEPENDENCY GATE: RQ-OPEN, RQ-DONE\n', { mode: 0o600 });
    writeFileSync(stalePrompt, 'DEPENDENCY GATE: RQ-DONE\n', { mode: 0o600 });
    writeFileSync(join(runsDir, 'queue', 'ready.tsv'), [
      `PARKED-DEP.devin\tRQ-WAIT\tdevin\twork\tphantom\t${waitPrompt}`,
      `PARKED-DEP.codex-local\tRQ-STALE\tcodex-local\twork\tphantom\t${stalePrompt}`,
      'PARKED-BYHAND.devin\tRQ-HAND-1\tdevin\twork\tphantom\tprompts/hand1.md',
      'PARKED-BYHAND.devin\tRQ-HAND-2\tdevin\twork\tphantom\tprompts/hand2.md',
      'PARKED-DEPENDENCY.devin\tRQ-DEP-ALIAS\tdevin\twork\tphantom\tpool/x.md',
      'READY\tRQ-FREE\tdevin\twork\tphantom\tprompts/free.md',
    ].join('\n'), { mode: 0o600 });
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'),
      `${JSON.stringify({ event: 'outcome', state: 'MERGED', job: 'RQ-DONE' })}\n`, { mode: 0o600 });

    const inbox = await read();
    // DEP rows keep their dedicated items; the DEP alias row has no prompt
    // gate ids so it lists nowhere — and the two BYHAND rows roll up into
    // one parked-group item, never one per job.
    expect(inbox.sources['queue-parked']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'queue-parked');
    expect(items.map(i => i.id).sort()).toEqual(['queue-parked:BYHAND:devin', 'queue-parked:RQ-STALE', 'queue-parked:RQ-WAIT']);
    const group = items.find(i => i.id === 'queue-parked:BYHAND:devin')!;
    expect(group).toMatchObject({ kind: 'parked-group', severity: 'info', blocking: false, title: '2 jobs parked BYHAND' });
    expect(group.jobIds).toEqual(['RQ-HAND-1', 'RQ-HAND-2']);
    expect(group.detail).toContain('lane devin');
    const waitItem = items.find(i => i.id === 'queue-parked:RQ-WAIT')!;
    expect(waitItem).toMatchObject({ kind: 'parked-dep-waiting', severity: 'info' });
    // Only the unmet gate is named — RQ-DONE merged, so this item never cites it.
    expect(waitItem.jobIds).toEqual(['RQ-OPEN', 'RQ-WAIT']);
    const staleItem = items.find(i => i.id === 'queue-parked:RQ-STALE')!;
    expect(staleItem).toMatchObject({ kind: 'parked-dep-stale', severity: 'warn' });
    expect(staleItem.jobIds).toEqual(['RQ-DONE', 'RQ-STALE']);
    // READY rows are the router-queue/market's concern, never this source's.
    expect(items.some(i => i.id === 'queue-parked:RQ-FREE')).toBe(false);
  });

  it('reports a missing ready.tsv as missing and an unreadable one degraded', async () => {
    const missing = await read();
    expect(missing.sources['queue-parked']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);

    mkdirSync(join(runsDir, 'queue'));
    // A directory where the file belongs is a read failure, not verified-empty.
    mkdirSync(join(runsDir, 'queue', 'ready.tsv'));
    const degraded = await read();
    expect(degraded.sources['queue-parked']).toEqual({ state: 'degraded', pending: 0 });
    expect(degraded.items.filter(i => i.source === 'queue-parked')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = parkedRead({
      waiting: [waiting({ unmet: ['RQ-GATE-1', 'RQ-DONE'] })],
      stale: [stale()],
    });
    const bySource = await readParked(pending, { filter: { source: 'queue-parked' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'queue-parked')).toBe(true);
    const byKind = await readParked(pending, { filter: { kind: 'parked-dep-stale' } });
    expect(byKind.items.map(i => i.id)).toEqual(['queue-parked:RQ-STALE']);
    expect(byKind.sources['queue-parked']).toEqual({ state: 'healthy', pending: 2 });
    // The parked job's own id and each gate id it names are both citations.
    const byJob = await readParked(pending, { filter: { job: 'RQ-WAIT' } });
    expect(byJob.items.filter(i => i.source === 'queue-parked').map(i => i.id)).toEqual(['queue-parked:RQ-WAIT']);
    const byGate = await readParked(pending, { filter: { job: 'RQ-GATE-1' } });
    expect(byGate.items.filter(i => i.source === 'queue-parked').map(i => i.id)).toEqual(['queue-parked:RQ-WAIT']);
    const byGateStale = await readParked(pending, { filter: { job: 'RQ-DONE' } });
    expect(byGateStale.items.filter(i => i.source === 'queue-parked').map(i => i.id).sort())
      .toEqual(['queue-parked:RQ-STALE', 'queue-parked:RQ-WAIT']);
  });
});

describe('readUnifiedInbox queue defects', () => {
  const defectsRead = (over: Partial<QueueDefectsRead> = {}): QueueDefectsRead => ({
    state: 'healthy', total: 0, defects: [], ...over,
  });
  const defect = (over: Partial<ReadyQueueDefect> = {}): ReadyQueueDefect => ({
    line: 3, id: 'RQ-DEAD', repo: 'phantom', tier: 'work', reason: 'repo-missing', ...over,
  });
  const readDefects = (q: QueueDefectsRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readQueueDefects: async () => q, ...extra });

  it('lists each dead ready row once as warn queue-defect with its reason, line and cells', async () => {
    const inbox = await readDefects(defectsRead({
      total: 2,
      defects: [
        defect(),
        defect({ line: 7, id: null, repo: null, tier: null, reason: 'too-few-fields' }),
      ],
    }));
    expect(inbox.sources['queue-defects']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'queue-defects');
    expect(items).toHaveLength(2);

    const dead = items.find(i => i.id === 'queue-defects:3')!;
    expect(dead).toMatchObject({
      kind: 'queue-defect', severity: 'warn', blocking: false,
      title: 'Ready queue row RQ-DEAD can never launch: repo checkout missing under ~/Projects/ashlrai',
      since: null, expiresAt: null,
      jobIds: ['RQ-DEAD'],
      act: ['phm fleet ready-bad', 'phm fleet queue-lint'],
    });
    expect(dead.detail).toContain('line 3 of queue/ready.tsv');
    expect(dead.detail).toContain('repo phantom');
    expect(dead.detail).toContain('tier work');
    expect(dead.detail).toContain('invalid_queue_lines');

    // A row with no usable first cell names its line, never a guessed id.
    const noId = items.find(i => i.id === 'queue-defects:7')!;
    expect(noId.title).toBe('Ready queue row line 7 can never launch: fewer than five fields');
    expect(noId.detail).toContain('repo unknown');
    expect(noId.jobIds).toBeUndefined();
  });

  it('reports pending from the read total, so a capped defect list never undercounts', async () => {
    const inbox = await readDefects(defectsRead({ total: 9, defects: [defect()] }));
    expect(inbox.sources['queue-defects']).toEqual({ state: 'healthy', pending: 9 });
    expect(inbox.items.filter(i => i.source === 'queue-defects')).toHaveLength(1);
  });

  it('suppresses defects under missing and unavailable like every fleet source', async () => {
    const missing = await readDefects(defectsRead({ state: 'missing', total: 0, defects: [defect()] }));
    expect(missing.sources['queue-defects']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'queue-defects')).toHaveLength(0);

    const unavailable = await readDefects(defectsRead({ state: 'unavailable', total: null, defects: [defect()] }));
    expect(unavailable.sources['queue-defects']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'queue-defects')).toHaveLength(0);

    const throwing = await read({ readQueueDefects: async () => { throw new Error('queue boom'); } });
    expect(throwing.sources['queue-defects']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'queue-defects')).toHaveLength(0);
  });

  it('lists every defect degraded when the ready scan is partial, saying so in the detail', async () => {
    const inbox = await readDefects(defectsRead({ state: 'degraded', total: null, defects: [defect()] }));
    expect(inbox.sources['queue-defects']).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.source === 'queue-defects')!;
    expect(item.detail).toContain('ready.tsv scan incomplete');
  });

  it('reads the real ready.tsv, repo checkouts and prompts under runsDir and home', async () => {
    mkdirSync(join(runsDir, 'queue', 'prompts'), { recursive: true });
    const prompt = join(runsDir, 'queue', 'prompts', 'dead.md');
    writeFileSync(prompt, 'do work\n', { mode: 0o600 });
    mkdirSync(join(homedir(), 'Projects', 'ashlrai', 'phantom'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'ready.tsv'), [
      '# a comment line is never a row',
      '',
      `RQ-DEAD\tmissing-repo\tdevin\twork\t${prompt}`,
      `RQ-BADPROMPT\tphantom\tdevin\twork\t${join(runsDir, 'queue', 'prompts', 'nope.md')}`,
      `RQ-TIER\tphantom\tdevin\tbogus\t${prompt}`,
      `RQ-BADSPEC\tphantom\tdevin\twork\t${prompt}\t{"bogus":1}`,
      `RQ-OK\tphantom\tdevin\twork\t${prompt}`,
      'PARKED-BYHAND.devin\tRQ-PARKED\tdevin\twork\tphantom\tprompts/x.md',
      'READY\tRQ-STATUS\tdevin\twork\tphantom\tprompts/y.md',
    ].join('\n'), { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['queue-defects']).toEqual({ state: 'healthy', pending: 5 });
    const items = inbox.items.filter(i => i.source === 'queue-defects');
    expect(items.map(i => i.id).sort()).toEqual([
      'queue-defects:3', 'queue-defects:4', 'queue-defects:5', 'queue-defects:6', 'queue-defects:9',
    ]);
    const byLine = new Map(items.map(i => [i.id, i]));
    expect(byLine.get('queue-defects:3')!.title).toContain('repo checkout missing');
    expect(byLine.get('queue-defects:4')!.title).toContain('prompt missing or outside queue/prompts');
    expect(byLine.get('queue-defects:5')!.title).toContain('tier is not frontier, work, mid or fast');
    expect(byLine.get('queue-defects:6')!.title).toContain('invalid market requirements');
    expect(byLine.get('queue-defects:6')!.jobIds).toEqual(['RQ-BADSPEC']);
    // The parked row is held work — the queue-parked source owns it, never a defect.
    expect(items.some(i => i.detail?.includes('RQ-PARKED'))).toBe(false);
    // The healthy five-column row launches — it is supply, never a defect.
    expect(items.some(i => i.detail?.includes('RQ-OK'))).toBe(false);
    // A status-first row's repo cell names no checkout — dead like dispatchd counts it.
    expect(byLine.get('queue-defects:9')!.jobIds).toBeUndefined();
  });

  it('reports a missing ready.tsv as missing and an unreadable one degraded', async () => {
    const missing = await read();
    expect(missing.sources['queue-defects']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'queue-defects')).toHaveLength(0);

    mkdirSync(join(runsDir, 'queue'));
    // A directory where the file belongs is a read failure, not verified-empty.
    mkdirSync(join(runsDir, 'queue', 'ready.tsv'));
    const degraded = await read();
    expect(degraded.sources['queue-defects']).toEqual({ state: 'degraded', pending: 0 });
    expect(degraded.items.filter(i => i.source === 'queue-defects')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = defectsRead({
      total: 2,
      defects: [defect(), defect({ line: 8, id: 'RQ-OTHER', reason: 'invalid-requirements' })],
    });
    const bySource = await readDefects(pending, { filter: { source: 'queue-defects' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'queue-defects')).toBe(true);
    const byKind = await readDefects(pending, { filter: { kind: 'queue-defect' } });
    expect(byKind.items.map(i => i.id)).toEqual(['queue-defects:3', 'queue-defects:8']);
    // The defect row's own job id is the citation — --job names it directly.
    const byJob = await readDefects(pending, { filter: { job: 'RQ-OTHER' } });
    expect(byJob.items.filter(i => i.source === 'queue-defects').map(i => i.id)).toEqual(['queue-defects:8']);
    const byLine = await readDefects(pending, { filter: { id: 'queue-defects:3' } });
    expect(byLine.items.filter(i => i.source === 'queue-defects').map(i => i.id)).toEqual(['queue-defects:3']);
  });
});

describe('readUnifiedInbox stuck fixes', () => {
  const fixesRead = (over: Partial<StuckFixesSourceRead> = {}): StuckFixesSourceRead => ({
    state: 'healthy', stuck: [], ...over,
  });
  const readFixes = (s: StuckFixesSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readStuckFixes: async () => s, ...extra });
  const stuckFix = (over: Partial<StuckFixRow> = {}): StuckFixRow => ({
    job: 'FIXUP-MAIN-ashlrai-phantom-abc1234', repo: 'ashlrai/phantom',
    prUrl: 'https://github.com/ashlrai/phantom/pull/4242',
    publishedAt: new Date(now - 45 * 60_000).toISOString(), ageMinutes: 45, ...over,
  });

  it('lists each stuck fix PR as a warn naming repo, PR url, job id, publish time and acts', async () => {
    const inbox = await readFixes(fixesRead({ stuck: [
      stuckFix(),
      stuckFix({ job: 'FIXUP-MAIN-ashlrai-website-def5678', repo: null,
        prUrl: 'https://github.com/ashlrai/website/pull/77', ageMinutes: 130,
        publishedAt: new Date(now - 130 * 60_000).toISOString() }),
    ] }));
    expect(inbox.sources['stuck-fixes']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'stuck-fixes');
    expect(items).toHaveLength(2);

    const fix = items.find(i => i.id === 'stuck-fixes:FIXUP-MAIN-ashlrai-phantom-abc1234')!;
    expect(fix).toMatchObject({
      kind: 'stuck-fix', severity: 'warn', blocking: false,
      title: 'ashlrai/phantom fix PR stuck 45 min',
      since: new Date(now - 45 * 60_000).toISOString(), expiresAt: null,
      jobIds: ['FIXUP-MAIN-ashlrai-phantom-abc1234'],
      act: ['phm fleet stuck-fixes', 'phm fleet main-health'],
    });
    expect(fix.detail).toContain('job FIXUP-MAIN-ashlrai-phantom-abc1234');
    expect(fix.detail).toContain('https://github.com/ashlrai/phantom/pull/4242');
    expect(fix.detail).toContain('no MERGED/CLOSED outcome recorded');

    // Past the hour mark the same row the needs-you strip calls urgent
    // lists 'high' here; an unknown repo falls back to the job id in the title.
    const old = items.find(i => i.id === 'stuck-fixes:FIXUP-MAIN-ashlrai-website-def5678')!;
    expect(old).toMatchObject({ severity: 'high', title: 'unknown repo fix PR stuck 130 min' });
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readFixes(fixesRead({ state: 'missing', stuck: [stuckFix()] }));
    expect(missing.sources['stuck-fixes']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(0);

    const unavailable = await readFixes(fixesRead({ state: 'unavailable', stuck: [stuckFix()] }));
    expect(unavailable.sources['stuck-fixes']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(0);

    const throwing = await read({ readStuckFixes: async () => { throw new Error('ledger boom'); } });
    expect(throwing.sources['stuck-fixes']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(0);

    // A degraded read still lists what it found, pending counted.
    const degraded = await readFixes(fixesRead({ state: 'degraded', stuck: [stuckFix()] }));
    expect(degraded.sources['stuck-fixes']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(1);
  });

  it('reads the real metrics/jobs.jsonl under runsDir: stuck, terminal, fresh and non-fix rows', async () => {
    mkdirSync(join(runsDir, 'metrics'), { recursive: true, mode: 0o700 });
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), [
      // Stuck: PR published 45m ago, no terminal row.
      JSON.stringify({ job: 'FIXUP-MAIN-ashlrai-phantom-abc1234', repo: 'ashlrai/phantom',
        url: 'https://github.com/ashlrai/phantom/pull/4242', ts: iso(45 * 60_000) }),
      // Terminal: a MERGED row for the same job — never stuck.
      JSON.stringify({ job: 'FIXUP-MAIN-ashlrai-phantom-merged99', state: 'MERGED',
        url: 'https://github.com/ashlrai/phantom/pull/9', ts: iso(50 * 60_000) }),
      // Fresh: PR published 10m ago — inside the 20-minute bound.
      JSON.stringify({ job: 'FIXUP-MAIN-ashlrai-phantom-fresh11',
        url: 'https://github.com/ashlrai/phantom/pull/10', ts: iso(10 * 60_000) }),
      // Not a fix job: ordinary job ids never list.
      JSON.stringify({ job: 'RQ-OTHER-1', url: 'https://github.com/ashlrai/phantom/pull/11', ts: iso(90 * 60_000) }),
      // Torn line: skipped by the fold, never fatal.
      '{not json',
    ].join('\n'), { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['stuck-fixes']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'stuck-fixes');
    expect(items.map(i => i.id)).toEqual(['stuck-fixes:FIXUP-MAIN-ashlrai-phantom-abc1234']);
    expect(items[0]).toMatchObject({ kind: 'stuck-fix', severity: 'warn', jobIds: ['FIXUP-MAIN-ashlrai-phantom-abc1234'] });
    expect(items[0]!.since).toBe(iso(45 * 60_000));
  });

  it('reports a missing ledger as missing and an unlistable one as unavailable', async () => {
    // No metrics/jobs.jsonl at all — verified-absent, no fix PR can be on record.
    const missing = await read();
    expect(missing.sources['stuck-fixes']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(0);

    // A directory where the ledger belongs is a read failure, not verified-empty.
    mkdirSync(join(runsDir, 'metrics', 'jobs.jsonl'), { recursive: true });
    const unavailable = await read();
    expect(unavailable.sources['stuck-fixes']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'stuck-fixes')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = fixesRead({ stuck: [stuckFix(), stuckFix({ job: 'FIXUP-MAIN-ashlrai-phantom-zzz9999' })] });
    const bySource = await readFixes(pending, { filter: { source: 'stuck-fixes' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'stuck-fixes')).toBe(true);
    const byKind = await readFixes(pending, { filter: { kind: 'stuck-fix' } });
    expect(byKind.items).toHaveLength(2);
    expect(byKind.sources['stuck-fixes']).toEqual({ state: 'healthy', pending: 2 });
    // The FIXUP-MAIN job id is the item's own citation — --job names it directly.
    const byJob = await readFixes(pending, { filter: { job: 'FIXUP-MAIN-ashlrai-phantom-zzz9999' } });
    expect(byJob.items.filter(i => i.source === 'stuck-fixes').map(i => i.id))
      .toEqual(['stuck-fixes:FIXUP-MAIN-ashlrai-phantom-zzz9999']);
  });
});

describe('readUnifiedInbox stranded work', () => {
  const strandedRead = (over: Partial<StrandedWorkSourceRead> = {}): StrandedWorkSourceRead => ({
    state: 'healthy', items: [], ...over,
  });
  const readStranded = (s: StrandedWorkSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readStrandedWork: async () => s, ...extra });
  const stranded = (over: Partial<StrandedItem> = {}): StrandedItem => ({
    job: 'RQ-STRAND-1', repo: 'ashlrai/phantom', lane: 'fast',
    finished_at: new Date(now - 2 * 3_600_000).toISOString(),
    diff_files: 3, diff_lines: 120,
    cause: 'abort_other', pushed_branch: null, recovered_by: null, verify: null,
    next_step: 'Re-run the job: the publish stopped before any branch was pushed.', ...over,
  });

  it('lists each unrecovered stranded worktree as a warn naming job, repo, lane, cause, size and acts', async () => {
    const inbox = await readStranded(strandedRead({ items: [
      stranded(),
      stranded({ job: 'RQ-STRAND-2', cause: 'abort_after_push',
        pushed_branch: 'codex-bridge/RQ-STRAND-2',
        next_step: 'Recover the pushed branch codex-bridge/RQ-STRAND-2: run phm fleet republish for the ready-made recovery job.' }),
    ] }));
    expect(inbox.sources['stranded-work']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'stranded-work');
    expect(items).toHaveLength(2);

    const first = items.find(i => i.id === 'stranded-work:RQ-STRAND-1')!;
    expect(first).toMatchObject({
      kind: 'stranded-worktree', severity: 'warn', blocking: false,
      title: 'Job RQ-STRAND-1 finished with changes but no pull request',
      since: new Date(now - 2 * 3_600_000).toISOString(), expiresAt: null,
      jobIds: ['RQ-STRAND-1'],
      act: ['phm fleet stranded', 'phm fleet kept-worktrees'],
    });
    expect(first.detail).toContain('ashlrai/phantom');
    expect(first.detail).toContain('fast lane');
    expect(first.detail).toContain('abort other');
    expect(first.detail).toContain('3 files, 120 lines');
    expect(first.detail).toContain('Re-run the job');

    // A pushed-branch abort adds the republish act — the recovery path
    // `phm fleet stranded`'s own next step names.
    const pushed = items.find(i => i.id === 'stranded-work:RQ-STRAND-2')!;
    expect(pushed.act).toEqual(['phm fleet stranded', 'phm fleet republish', 'phm fleet kept-worktrees']);
    expect(pushed.detail).toContain('abort after push');
  });

  it('never lists rows a later job recovered or a verify proved on main', async () => {
    const inbox = await readStranded(strandedRead({ items: [
      stranded(),
      stranded({ job: 'RQ-STRAND-DONE', recovered_by: 'RQ-RECOVERY-9',
        next_step: 'Nothing to do: RQ-RECOVERY-9 recovered this work.' }),
      stranded({ job: 'RQ-STRAND-MAIN', verify: 'already_on_main',
        next_step: 'Nothing to do: this work is already on the main branch.' }),
    ] }));
    expect(inbox.sources['stranded-work']).toEqual({ state: 'healthy', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'stranded-work').map(i => i.id))
      .toEqual(['stranded-work:RQ-STRAND-1']);
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readStranded(strandedRead({ state: 'missing', items: [stranded()] }));
    expect(missing.sources['stranded-work']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'stranded-work')).toHaveLength(0);

    const unavailable = await readStranded(strandedRead({ state: 'unavailable', items: [stranded()] }));
    expect(unavailable.sources['stranded-work']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'stranded-work')).toHaveLength(0);

    const throwing = await read({ readStrandedWork: async () => { throw new Error('kept list boom'); } });
    expect(throwing.sources['stranded-work']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'stranded-work')).toHaveLength(0);

    // A degraded read still lists what it found, pending counted.
    const degraded = await readStranded(strandedRead({ state: 'degraded', items: [stranded()] }));
    expect(degraded.sources['stranded-work']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'stranded-work')).toHaveLength(1);
  });

  it('reads the real kept-worktree fold under runsDir: stranded, made, recovered and out-of-window rows', async () => {
    mkdirSync(join(runsDir, 'queue', 'run'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const hint = (job: string) => `remote:      https://github.com/someone/phantom/pull/new/codex-bridge/${job}\n`;
    // Kept worktrees: two stranded, one published PR (made — never lists),
    // one recovered by a later job's queue line (nothing left to do), one
    // finished outside the 3-day window (stale — never lists).
    writeFileSync(join(runsDir, 'queue', 'status.json'), JSON.stringify({
      lanes: { claude: { running: 1 } },
      kept_worktrees: ['RQ-STRAND-A', 'RQ-STRAND-B', 'RQ-PR-1', 'RQ-RECOVERED', 'RQ-OLD'],
    }));
    const row = (job: string, fields: object, msAgo: number) =>
      JSON.stringify({ job, lane: 'claude', ts: iso(msAgo), ...fields });
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), [
      row('RQ-STRAND-A', { event: 'finish', diff_files: 3, diff_lines: 50, empty: false }, 2 * 3_600_000),
      row('RQ-STRAND-B', { event: 'finish', diff_files: 1, diff_lines: 8, empty: false }, 5 * 3_600_000),
      row('RQ-PR-1', { event: 'finish', diff_files: 2, diff_lines: 9, empty: false }, 3 * 3_600_000),
      row('RQ-RECOVERED', { event: 'finish', diff_files: 4, diff_lines: 40, empty: false }, 4 * 3_600_000),
      row('RQ-OLD', { event: 'finish', diff_files: 9, diff_lines: 90, empty: false }, 10 * 24 * 3_600_000),
      'not json',
    ].join('\n'));
    for (const job of ['RQ-STRAND-A', 'RQ-STRAND-B', 'RQ-PR-1', 'RQ-RECOVERED']) {
      writeFileSync(join(runsDir, 'queue', 'run', `${job}.line`), `${job}\tphantom\tclaude\twork\n`);
    }
    // The recovery job's own line names RQ-RECOVERED and says recover —
    // the same evidence `recoveredBy` folds, so the row lists as done.
    writeFileSync(join(runsDir, 'queue', 'run', 'RQ-RECOVERY-1.line'),
      'RQ-RECOVERY-1\tphantom\tclaude\tRecover the stranded work of RQ-RECOVERED.\n');
    writeFileSync(join(runsDir, 'RQ-STRAND-A.publish'), 'NOTE scoped\nRESULT ABORT commit\n');
    writeFileSync(join(runsDir, 'RQ-STRAND-B.publish'), `${hint('RQ-STRAND-B')}RESULT ABORT default-fetch\n`);
    writeFileSync(join(runsDir, 'RQ-PR-1.publish'), 'RESULT PR https://github.com/ashlrai/phantom/pull/2 SENS=[]\n');
    writeFileSync(join(runsDir, 'RQ-RECOVERED.publish'), 'RESULT ABORT commit\n');
    writeFileSync(join(runsDir, 'RQ-OLD.publish'), 'RESULT ABORT commit\n');

    const inbox = await read();
    expect(inbox.sources['stranded-work']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'stranded-work');
    expect(items.map(i => i.id).sort()).toEqual(['stranded-work:RQ-STRAND-A', 'stranded-work:RQ-STRAND-B']);
    const abort = items.find(i => i.id === 'stranded-work:RQ-STRAND-A')!;
    expect(abort).toMatchObject({
      kind: 'stranded-worktree', severity: 'warn',
      since: iso(2 * 3_600_000), expiresAt: null, jobIds: ['RQ-STRAND-A'],
      act: ['phm fleet stranded', 'phm fleet kept-worktrees'],
    });
    expect(abort.detail).toContain('phantom · claude lane · abort other · 3 files, 50 lines');
    const pushed = items.find(i => i.id === 'stranded-work:RQ-STRAND-B')!;
    expect(pushed.act).toEqual(['phm fleet stranded', 'phm fleet republish', 'phm fleet kept-worktrees']);
    expect(pushed.detail).toContain('abort after push');
  });

  it('reports a missing status.json as missing and an unlistable one as unavailable', async () => {
    // No queue/status.json at all — verified-absent, no kept worktree can be listed.
    const missing = await read();
    expect(missing.sources['stranded-work']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'stranded-work')).toHaveLength(0);

    // A directory where the kept list belongs is a read failure, not verified-empty.
    mkdirSync(join(runsDir, 'queue', 'status.json'), { recursive: true });
    const unavailable = await read();
    expect(unavailable.sources['stranded-work']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'stranded-work')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = strandedRead({ items: [stranded(), stranded({ job: 'RQ-STRAND-2' })] });
    const bySource = await readStranded(pending, { filter: { source: 'stranded-work' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'stranded-work')).toBe(true);
    const byKind = await readStranded(pending, { filter: { kind: 'stranded-worktree' } });
    expect(byKind.items).toHaveLength(2);
    expect(byKind.sources['stranded-work']).toEqual({ state: 'healthy', pending: 2 });
    // The job id is the item's own citation — --job names it directly.
    const byJob = await readStranded(pending, { filter: { job: 'RQ-STRAND-2' } });
    expect(byJob.items.filter(i => i.source === 'stranded-work').map(i => i.id))
      .toEqual(['stranded-work:RQ-STRAND-2']);
  });
});

describe('readUnifiedInbox stranded branches', () => {
  const branchesRead = (over: Partial<StrandedBranchesSourceRead> = {}): StrandedBranchesSourceRead => ({
    state: 'healthy', branches: [], ...over,
  });
  const readBranches = (s: StrandedBranchesSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readStrandedBranches: async () => s, ...extra });
  const branch = (over: Partial<StrandedBranch> = {}): StrandedBranch => {
    const job = over.job ?? 'RQ-PUSH-1';
    return {
      job, branch: `codex-bridge/${job}`, shape: 'result-abort',
      reason: 'default-fetch', repo: 'ashlrai/phantom', ageHours: 2,
      filesChanged: 4,
      next: `Re-queue as a recovery job: fetch codex-bridge/${job} from the fork and re-publish.`,
      recover: `gh pr view 'codex-bridge/${job}' >/dev/null 2>&1 || gh pr create --head 'codex-bridge/${job}' --fill`,
      ...over,
    };
  };

  it('lists each stranded branch as a warn naming job, branch, repo, reason, age, size and acts', async () => {
    const inbox = await readBranches(branchesRead({ branches: [
      branch(),
      branch({ job: 'RQ-PUSH-2', reason: 'unknown', repo: null, ageHours: null, filesChanged: null,
        next: 'Re-queue as a recovery job: fetch codex-bridge/RQ-PUSH-2 from the fork and re-publish.' }),
    ] }));
    expect(inbox.sources['stranded-branches']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'stranded-branches');
    expect(items).toHaveLength(2);

    const first = items.find(i => i.id === 'stranded-branches:RQ-PUSH-1')!;
    expect(first).toMatchObject({
      kind: 'stranded-branch', severity: 'warn', blocking: false,
      title: 'Job RQ-PUSH-1 pushed codex-bridge/RQ-PUSH-1 but opened no PR',
      since: new Date(now - 2 * 3_600_000).toISOString(), expiresAt: null,
      jobIds: ['RQ-PUSH-1'],
      act: ['phm jobs stranded', 'phm jobs stranded --requeue --apply'],
    });
    expect(first.detail).toContain('ashlrai/phantom');
    expect(first.detail).toContain('aborted: default-fetch');
    expect(first.detail).toContain('2h old');
    expect(first.detail).toContain('4 files changed');
    expect(first.detail).toContain('Re-queue as a recovery job');

    // Unknowns stay unknown — never a fabricated repo, reason, age or size.
    const second = items.find(i => i.id === 'stranded-branches:RQ-PUSH-2')!;
    expect(second.since).toBeNull();
    expect(second.detail).toContain('repo unknown');
    expect(second.detail).toContain('abort reason unknown');
    expect(second.detail).toContain('age unknown');
    expect(second.detail).toContain('files changed unknown');
  });

  it('never lists a job the stranded-work source already accounts for', async () => {
    const work: StrandedWorkSourceRead = {
      state: 'healthy',
      items: [
        { job: 'RQ-PUSH-1', repo: 'ashlrai/phantom', lane: 'fast',
          finished_at: new Date(now - 3_600_000).toISOString(),
          diff_files: 2, diff_lines: 30, cause: 'abort_after_push',
          pushed_branch: 'codex-bridge/RQ-PUSH-1', recovered_by: null, verify: null,
          next_step: 'Recover the pushed branch codex-bridge/RQ-PUSH-1.' },
        // Evaluated and suppressed as recovered — still a covered job, so its
        // pushed branch never resurfaces under stranded-branches either.
        { job: 'RQ-PUSH-DONE', repo: 'ashlrai/phantom', lane: 'fast',
          finished_at: new Date(now - 3_600_000).toISOString(),
          diff_files: 1, diff_lines: 5, cause: 'abort_after_push',
          pushed_branch: 'codex-bridge/RQ-PUSH-DONE', recovered_by: 'RQ-REC-1', verify: null,
          next_step: 'Nothing to do: RQ-REC-1 recovered this work.' },
      ],
    };
    const inbox = await read({
      readStrandedWork: async () => work,
      readStrandedBranches: async () => branchesRead({ branches: [
        branch(),
        branch({ job: 'RQ-PUSH-DONE' }),
        branch({ job: 'RQ-PUSH-ORPHAN', branch: 'codex-bridge/RQ-PUSH-ORPHAN' }),
      ] }),
    });
    // The kept-worktree verdict wins: RQ-PUSH-1 lists once under
    // stranded-work, RQ-PUSH-DONE lists nowhere, only the orphan branch
    // the worktree fold never saw surfaces under stranded-branches.
    expect(inbox.items.filter(i => i.id === 'stranded-work:RQ-PUSH-1')).toHaveLength(1);
    expect(inbox.items.filter(i => i.source === 'stranded-work').map(i => i.id))
      .toEqual(['stranded-work:RQ-PUSH-1']);
    expect(inbox.items.filter(i => i.source === 'stranded-branches').map(i => i.id))
      .toEqual(['stranded-branches:RQ-PUSH-ORPHAN']);
    expect(inbox.sources['stranded-branches']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readBranches(branchesRead({ state: 'missing', branches: [branch()] }));
    expect(missing.sources['stranded-branches']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'stranded-branches')).toHaveLength(0);

    const unavailable = await readBranches(branchesRead({ state: 'unavailable', branches: [branch()] }));
    expect(unavailable.sources['stranded-branches']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'stranded-branches')).toHaveLength(0);

    const throwing = await read({ readStrandedBranches: async () => { throw new Error('publish scan boom'); } });
    expect(throwing.sources['stranded-branches']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'stranded-branches')).toHaveLength(0);

    // A degraded read still lists what it found — pending counted, the
    // incompleteness caveat carried on each row's detail.
    const degraded = await readBranches(branchesRead({ state: 'degraded', branches: [branch()] }));
    expect(degraded.sources['stranded-branches']).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'stranded-branches')!;
    expect(item.detail).toContain('stranded set may be incomplete');
  });

  it('reads the real publish-log fold under runsDir: pushed-then-aborted lists, recovered and clean do not', async () => {
    const pushConfirm = (job: string) =>
      `remote: Create a pull request for 'codex-bridge/${job}' on GitHub by visiting:\nremote:      https://github.com/someone/phantom/pull/new/codex-bridge/${job}\n`;
    // A kept worktree covering one stranded job — its branch verdict must
    // not double-list under stranded-branches.
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'status.json'), JSON.stringify({
      lanes: {}, kept_worktrees: ['RQ-KEPT-1'],
    }));
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), JSON.stringify({
      job: 'RQ-KEPT-1', lane: 'claude', ts: iso(3_600_000),
      event: 'finish', diff_files: 2, diff_lines: 20, empty: false,
    }));
    mkdirSync(join(runsDir, 'queue', 'run'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'run', 'RQ-KEPT-1.line'), 'RQ-KEPT-1\tphantom\tclaude\twork\n');
    // Stranded: push confirmed, then the publish aborted.
    writeFileSync(join(runsDir, 'RQ-STRANDED-1.publish'), `${pushConfirm('RQ-STRANDED-1')}RESULT ABORT default-fetch\n`);
    // Kept-worktree job also pushed-then-aborted — deduped to stranded-work.
    writeFileSync(join(runsDir, 'RQ-KEPT-1.publish'), `${pushConfirm('RQ-KEPT-1')}RESULT ABORT default-fetch\n`);
    // Recovered: the abort was followed by a RESULT PR — the fold's own
    // recovered list, never a pending row.
    writeFileSync(join(runsDir, 'RQ-RECOVERED-1.publish'), `${pushConfirm('RQ-RECOVERED-1')}RESULT ABORT default-fetch\nRESULT PR https://github.com/ashlrai/phantom/pull/9 SENS=[]\n`);
    // Clean: a RESULT PR with no abort at all.
    writeFileSync(join(runsDir, 'RQ-CLEAN-1.publish'), 'RESULT PR https://github.com/ashlrai/phantom/pull/10 SENS=[]\n');
    // Aborted before any push confirmation — nothing was stranded.
    writeFileSync(join(runsDir, 'RQ-NOPUSH-1.publish'), 'RESULT ABORT commit\n');

    const inbox = await read();
    expect(inbox.sources['stranded-branches']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'stranded-branches');
    expect(items.map(i => i.id)).toEqual(['stranded-branches:RQ-STRANDED-1']);
    expect(items[0]).toMatchObject({
      kind: 'stranded-branch', severity: 'warn', jobIds: ['RQ-STRANDED-1'],
      act: ['phm jobs stranded', 'phm jobs stranded --requeue --apply'],
    });
    expect(items[0]!.detail).toContain('someone/phantom');
    expect(items[0]!.detail).toContain('default-fetch');
    // The kept-worktree job lists once, under stranded-work — never twice.
    expect(inbox.items.filter(i => i.jobIds?.includes('RQ-KEPT-1')).map(i => i.source).sort())
      .toEqual(['stranded-work']);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = branchesRead({ branches: [branch(), branch({ job: 'RQ-PUSH-2', branch: 'codex-bridge/RQ-PUSH-2' })] });
    const bySource = await readBranches(pending, { filter: { source: 'stranded-branches' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'stranded-branches')).toBe(true);
    const byKind = await readBranches(pending, { filter: { kind: 'stranded-branch' } });
    expect(byKind.items).toHaveLength(2);
    expect(byKind.sources['stranded-branches']).toEqual({ state: 'healthy', pending: 2 });
    // The job id is the item's own citation — --job names it directly.
    const byJob = await readBranches(pending, { filter: { job: 'RQ-PUSH-2' } });
    expect(byJob.items.filter(i => i.source === 'stranded-branches').map(i => i.id))
      .toEqual(['stranded-branches:RQ-PUSH-2']);
  });
});

describe('readUnifiedInbox dispatch stuck', () => {
  const stuckRead = (over: Partial<DispatchStuckSourceRead> = {}): DispatchStuckSourceRead => ({
    state: 'healthy', jobs: [], ...over,
  });
  const readStuck = (s: DispatchStuckSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readDispatchStuck: async () => s, ...extra });
  const stuckJob = (over: Partial<DispatchStuckJob> = {}): DispatchStuckJob => ({
    job: 'RQ-STUCK-1', lane: 'devin', cause: 'lane_refused_size', events: 3,
    firstSeen: new Date(now - 2 * 3_600_000).toISOString(),
    lastSeen: new Date(now - 10 * 60_000).toISOString(),
    ageSeconds: 7_200,
    action: 'move to a lane that accepts this size',
    kind: 'DEVIN_FLASH_REFUSED', reason: 'size-not-sm', ...over,
  });
  // Log lines carry the local wall clock, so stamps are built the same way.
  const localStamp = (ms: number): string => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const eventLine = (ms: number, rest: string) => `${localStamp(ms)} ${rest}`;

  it('lists each stuck job as a warn naming job, lane, cause, events and acts', async () => {
    const inbox = await readStuck(stuckRead({ jobs: [
      stuckJob(),
      stuckJob({ job: 'RQ-STUCK-2', lane: null, cause: 'lane_refused_repo',
        action: 'move to a lane that accepts this repo',
        kind: 'DEVIN_FLASH_REFUSED', reason: 'repo-not-eligible' }),
      stuckJob({ job: 'RQ-STUCK-3', lane: 'claude', cause: 'worktree_cleanup_failed',
        action: 'worktree cleanup keeps failing; needs a manual look',
        kind: 'WT_ORPHAN_REMOVE_FAILED', reason: '(RuntimeError)' }),
      stuckJob({ job: 'RQ-STUCK-4', lane: null, cause: 'unknown',
        action: 'cause not recognised; read the event log lines for this job',
        kind: 'PUBLISH_FAILED', reason: 'exit 3' }),
    ] }));
    expect(inbox.sources['dispatch-stuck']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'dispatch-stuck');
    expect(items).toHaveLength(4);

    const refused = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-1')!;
    expect(refused).toMatchObject({
      kind: 'dispatch-stuck', severity: 'warn', blocking: false,
      title: 'Job RQ-STUCK-1 cannot launch — dispatch keeps refusing it',
      since: new Date(now - 2 * 3_600_000).toISOString(), expiresAt: null,
      jobIds: ['RQ-STUCK-1'],
      act: ['phm fleet stuck', 'phm queue lane RQ-STUCK-1 <lane>', 'phm queue'],
    });
    expect(refused.detail).toContain('lane devin');
    expect(refused.detail).toContain('waiting 2h');
    expect(refused.detail).toContain('3 events');
    expect(refused.detail).toContain('DEVIN_FLASH_REFUSED size-not-sm');
    expect(refused.detail).toContain('move to a lane that accepts this size');

    // A lane refusal with no ready-list lane falls back to the refusing
    // lane or unknown — here the read handed null, so the detail says so.
    const noLane = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-2')!;
    expect(noLane.detail).toContain('lane unknown');
    expect(noLane.act).toEqual(['phm fleet stuck', 'phm queue lane RQ-STUCK-2 <lane>', 'phm queue']);

    // A *_FAILED kind is a failure, not a refusal — the title and acts
    // follow the cause, never a guessed verdict.
    const cleanup = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-3')!;
    expect(cleanup.title).toBe('Job RQ-STUCK-3 cannot launch — dispatch keeps failing it');
    expect(cleanup.act).toEqual(['phm fleet stuck', 'phm fleet worktrees', 'phm queue']);
    expect(cleanup.detail).toContain('WT_ORPHAN_REMOVE_FAILED (RuntimeError)');

    const unknown = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-4')!;
    expect(unknown.act).toEqual(['phm fleet stuck', 'phm fleet dispatch-events', 'phm queue']);
    expect(unknown.detail).toContain('cause not recognised');
  });

  it('reports unavailable honestly and never lists seam rows under it', async () => {
    // `phm fleet stuck`'s own rule: a missing or unreadable event log
    // leaves the stuck set unknown — never an empty list passed off as
    // fact — so 'missing' cannot appear here at all.
    const unavailable = await readStuck(stuckRead({ state: 'unavailable', jobs: [stuckJob()] }));
    expect(unavailable.sources['dispatch-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'dispatch-stuck')).toHaveLength(0);

    const throwing = await read({ readDispatchStuck: async () => { throw new Error('events boom'); } });
    expect(throwing.sources['dispatch-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'dispatch-stuck')).toHaveLength(0);

    // A degraded ready read still lists every event-proven job — the
    // events log, not the ready list, proves the stuck set — with the
    // lane-attribution caveat in the detail.
    const degraded = await readStuck(stuckRead({ state: 'degraded', jobs: [stuckJob()] }));
    expect(degraded.sources['dispatch-stuck']).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'dispatch-stuck')!;
    expect(item.detail).toContain('ready.tsv read degraded');
  });

  it('reads the real dispatch-events.log and ready.tsv under runsDir', async () => {
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    const t = (msAgo: number) => now - msAgo;
    writeFileSync(join(runsDir, 'queue', 'dispatch-events.log'), [
      // Stuck: two refusals since the last launch, still active.
      eventLine(t(2 * 3_600_000), 'DEVIN_FLASH_REFUSED RQ-STUCK-A size-not-sm'),
      eventLine(t(2 * 3_600_000 - 5 * 60_000), 'DEVIN_FLASH_REFUSED RQ-STUCK-A size-not-sm'),
      eventLine(t(2 * 3_600_000 - 10 * 60_000), 'DEVIN_FLASH_REFUSED RQ-STUCK-A size-not-sm'),
      // Stuck: a worktree cleanup failure — lane falls back to unknown.
      eventLine(t(2 * 3_600_000), 'WT_ORPHAN_REMOVE_FAILED RQ-STUCK-B (RuntimeError)'),
      eventLine(t(2 * 3_600_000 - 5 * 60_000), 'WT_ORPHAN_REMOVE_FAILED RQ-STUCK-B (RuntimeError)'),
      // Refused once, then launched — the LAUNCH clears it, never lists.
      eventLine(t(4 * 3_600_000), 'DEVIN_FLASH_REFUSED RQ-LAUNCHED-1 size-not-sm'),
      eventLine(t(4 * 3_600_000 - 2 * 60_000), 'LAUNCH RQ-LAUNCHED-1 phantom claude frontier'),
      // Refused but gone quiet for over an hour — fixed or removed.
      eventLine(t(5 * 3_600_000), 'DEVIN_FLASH_REFUSED RQ-QUIET-1 size-not-sm'),
      eventLine(t(5 * 3_600_000 - 5 * 60_000), 'DEVIN_FLASH_REFUSED RQ-QUIET-1 size-not-sm'),
      eventLine(t(90 * 60_000), 'TICK ok'),
      'not a log line',
    ].join('\n') + '\n', { mode: 0o600 });
    // The ready list names RQ-STUCK-A's lane — it wins over the refusing
    // lane the event kind would imply.
    writeFileSync(join(runsDir, 'queue', 'ready.tsv'),
      'RQ-STUCK-A\tcodex-local\n', { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['dispatch-stuck']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'dispatch-stuck');
    expect(items.map(i => i.id).sort()).toEqual(['dispatch-stuck:RQ-STUCK-A', 'dispatch-stuck:RQ-STUCK-B']);
    const lane = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-A')!;
    expect(lane).toMatchObject({
      kind: 'dispatch-stuck', severity: 'warn', jobIds: ['RQ-STUCK-A'],
      act: ['phm fleet stuck', 'phm queue lane RQ-STUCK-A <lane>', 'phm queue'],
    });
    expect(lane.detail).toContain('lane codex-local');
    expect(lane.detail).toContain('DEVIN_FLASH_REFUSED size-not-sm');
    const cleanup = items.find(i => i.id === 'dispatch-stuck:RQ-STUCK-B')!;
    expect(cleanup.act).toEqual(['phm fleet stuck', 'phm fleet worktrees', 'phm queue']);
    expect(cleanup.detail).toContain('lane unknown');
  });

  it('reports a missing or unreadable event log as unavailable — unknown, never an empty list', async () => {
    // No dispatch-events.log anywhere under runsDir — `phm fleet stuck`
    // itself reports unknown (exit 1), so the source can never claim a
    // verified-empty stuck set.
    const missing = await read();
    expect(missing.sources['dispatch-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(missing.items.filter(i => i.source === 'dispatch-stuck')).toHaveLength(0);

    // A directory where the log belongs is a degraded read — still
    // unknown, never verified-empty.
    mkdirSync(join(runsDir, 'queue', 'dispatch-events.log'), { recursive: true });
    const degraded = await read();
    expect(degraded.sources['dispatch-stuck']).toEqual({ state: 'unavailable', pending: null });
    expect(degraded.items.filter(i => i.source === 'dispatch-stuck')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = stuckRead({ jobs: [stuckJob(), stuckJob({ job: 'RQ-STUCK-2' })] });
    const bySource = await readStuck(pending, { filter: { source: 'dispatch-stuck' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'dispatch-stuck')).toBe(true);
    const byKind = await readStuck(pending, { filter: { kind: 'dispatch-stuck' } });
    expect(byKind.items).toHaveLength(2);
    expect(byKind.sources['dispatch-stuck']).toEqual({ state: 'healthy', pending: 2 });
    // The job id is the item's own citation — --job names it directly.
    const byJob = await readStuck(pending, { filter: { job: 'RQ-STUCK-2' } });
    expect(byJob.items.filter(i => i.source === 'dispatch-stuck').map(i => i.id))
      .toEqual(['dispatch-stuck:RQ-STUCK-2']);
  });
});

describe('readUnifiedInbox fleet held', () => {
  const heldRead = (over: Partial<FleetHeldSourceRead> = {}): FleetHeldSourceRead => ({
    state: 'healthy', rows: [], ...over,
  });
  const readHeld = (s: FleetHeldSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readFleetHeld: async () => s, ...extra });
  const heldRow = (over: Partial<NotRunningRow> = {}): NotRunningRow => ({
    job_or_lane: 'RQ-HELD-1', kind: 'held_launch',
    reason: 'usage reading is stale for this lane',
    since: new Date(now - 30 * 60_000).toISOString(),
    unblock: 'Record a current usage percent for this lane', ...over,
  });

  it('lists each not-running kind under its own kind, severity and acts', async () => {
    const inbox = await readHeld(heldRead({ rows: [
      heldRow(),
      heldRow({ job_or_lane: 'RQ-SILENT-1', kind: 'launched_no_finish',
        reason: 'No finish recorded more than 60 minutes after launch',
        unblock: 'Check the job log, then stop or requeue the job',
        since: new Date(now - 2 * 3_600_000).toISOString() }),
      heldRow({ job_or_lane: 'RQ-NOPUB-1', kind: 'finished_no_publish',
        reason: 'Finished with no publish record',
        unblock: 'Republish this job or requeue it',
        since: new Date(now - 45 * 60_000).toISOString() }),
      heldRow({ job_or_lane: 'devin', kind: 'idle_lane',
        reason: 'Target above 0 with nothing running and nothing queued',
        unblock: 'Queue work for this lane', since: null }),
    ] }));
    expect(inbox.sources['fleet-held']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'fleet-held');
    expect(items).toHaveLength(4);

    const held = items.find(i => i.id === 'fleet-held:held-launch:RQ-HELD-1')!;
    expect(held).toMatchObject({
      kind: 'held-launch', severity: 'warn', blocking: false,
      title: 'Job RQ-HELD-1 held at launch',
      since: new Date(now - 30 * 60_000).toISOString(), expiresAt: null,
      jobIds: ['RQ-HELD-1'], act: ['phm fleet held'],
    });
    expect(held.detail).toContain('usage reading is stale for this lane');
    expect(held.detail).toContain('Record a current usage percent for this lane');

    const silent = items.find(i => i.id === 'fleet-held:launched-no-finish:RQ-SILENT-1')!;
    expect(silent).toMatchObject({
      kind: 'launched-no-finish', severity: 'warn', blocking: false,
      title: 'Job RQ-SILENT-1 launched but never finished',
      jobIds: ['RQ-SILENT-1'],
      act: ['phm fleet held', 'phm job show RQ-SILENT-1'],
    });

    const noPub = items.find(i => i.id === 'fleet-held:finished-no-publish:RQ-NOPUB-1')!;
    expect(noPub).toMatchObject({
      kind: 'finished-no-publish', severity: 'warn', blocking: false,
      title: 'Job RQ-NOPUB-1 finished but nothing published',
      jobIds: ['RQ-NOPUB-1'],
      act: ['phm fleet held', 'phm fleet republish'],
    });

    // An idle lane names a lane, never a job — no --job citation.
    const idle = items.find(i => i.id === 'fleet-held:idle-lane:devin')!;
    expect(idle).toMatchObject({
      kind: 'idle-lane', severity: 'info', blocking: false,
      title: 'Lane devin has nothing running or queued',
      since: null, expiresAt: null,
      act: ['phm fleet held', 'phm queue'],
    });
    expect(idle.jobIds).toBeUndefined();
  });

  it('reports missing, degraded and unavailable honestly and never lists rows under them', async () => {
    const missing = await readHeld(heldRead({ state: 'missing', rows: [heldRow()] }));
    expect(missing.sources['fleet-held']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'fleet-held')).toHaveLength(0);

    const unavailable = await readHeld(heldRead({ state: 'unavailable', rows: [heldRow()] }));
    expect(unavailable.sources['fleet-held']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'fleet-held')).toHaveLength(0);

    const throwing = await read({ readFleetHeld: async () => { throw new Error('state boom'); } });
    expect(throwing.sources['fleet-held']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'fleet-held')).toHaveLength(0);

    // A degraded read still lists every row the fold proved — the lane
    // roster and finish/publish evidence feed only part of it — with the
    // floor caveat in the detail.
    const degraded = await readHeld(heldRead({ state: 'degraded', rows: [heldRow()] }));
    expect(degraded.sources['fleet-held']).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'fleet-held')!;
    expect(item.detail).toContain('not-running set may be incomplete');
  });

  it('reads the real runs-dir state: held launch, silent launch, missing publish and idle lane', async () => {
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    const iso = (ms: number) => new Date(ms).toISOString();
    // A refused launch record — the verdict line is the last non-empty line.
    writeFileSync(join(runsDir, 'RQ-HELD-1.launch'), 'lock-dir rmdir: busy\nHELD: usage reading is stale for this lane\n', { mode: 0o600 });
    utimesSync(join(runsDir, 'RQ-HELD-1.launch'), new Date(now - 30 * 60_000), new Date(now - 30 * 60_000));
    // A launched record quiet for two hours with no finish event.
    writeFileSync(join(runsDir, 'RQ-SILENT-1.launch'), 'launched phantom devin frontier\n', { mode: 0o600 });
    utimesSync(join(runsDir, 'RQ-SILENT-1.launch'), new Date(now - 2 * 3_600_000), new Date(now - 2 * 3_600_000));
    // status.json: one lane at target 2 with nothing running or queued.
    writeFileSync(join(runsDir, 'queue', 'status.json'), JSON.stringify({
      last_tick: iso(now - 60_000), paused: false, mem_free_pct: 50,
      lanes: { devin: { running: 0, target: 2, queued: 0, held: false, floor: null, ceiling: null, effective_target: null } },
    }), { mode: 0o600 });
    // metrics/jobs.jsonl: launch+finish for RQ-NOPUB-1 (non-empty finish,
    // no publish), a launch for RQ-SILENT-1 (still no finish).
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ job: 'RQ-NOPUB-1', event: 'launch', ts: iso(now - 50 * 60_000), lane: 'devin' }),
      JSON.stringify({ job: 'RQ-NOPUB-1', event: 'finish', ts: iso(now - 45 * 60_000), lane: 'devin', tokens_total: 1000 }),
      JSON.stringify({ job: 'RQ-SILENT-1', event: 'launch', ts: iso(now - 2 * 3_600_000), lane: 'devin' }),
    ].join('\n') + '\n', { mode: 0o600 });

    // `undefined` overrides the shared pin so the default reader resolves
    // readFleetRunsDirState under this file's temp runsDir.
    const inbox = await read({ readFleetHeld: undefined });
    // events/claimed/drop/claudeLane/switches are absent — none feeds the
    // fold, so the source still reads healthy, never degraded on them.
    expect(inbox.sources['fleet-held']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'fleet-held');
    expect(items.map(i => i.id).sort()).toEqual([
      'fleet-held:finished-no-publish:RQ-NOPUB-1',
      'fleet-held:held-launch:RQ-HELD-1',
      'fleet-held:idle-lane:devin',
      'fleet-held:launched-no-finish:RQ-SILENT-1',
    ]);
    const held = items.find(i => i.id === 'fleet-held:held-launch:RQ-HELD-1')!;
    expect(held).toMatchObject({ kind: 'held-launch', severity: 'warn', jobIds: ['RQ-HELD-1'], since: iso(now - 30 * 60_000) });
    expect(held.detail).toContain('usage reading is stale');
    const silent = items.find(i => i.id === 'fleet-held:launched-no-finish:RQ-SILENT-1')!;
    expect(silent.detail).toContain('No finish recorded more than 60 minutes after launch');
    const noPub = items.find(i => i.id === 'fleet-held:finished-no-publish:RQ-NOPUB-1')!;
    expect(noPub).toMatchObject({ kind: 'finished-no-publish', since: iso(now - 45 * 60_000) });
    expect(noPub.detail).toContain('Finished with no publish record');
    const idle = items.find(i => i.id === 'fleet-held:idle-lane:devin')!;
    expect(idle).toMatchObject({ kind: 'idle-lane', severity: 'info' });
    expect(idle.jobIds).toBeUndefined();
    // The lane's last metrics event times the idle row's since.
    expect(idle.since).toBe(iso(now - 45 * 60_000));
  });

  it('reports a missing runs dir as missing and an unreadable status or metrics as degraded', async () => {
    // A verified-absent runs dir: no launch record can exist — missing,
    // never unavailable.
    const missing = await read({ runsDir: join(root, 'absent-runs'), readFleetHeld: undefined });
    expect(missing.sources['fleet-held']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'fleet-held')).toHaveLength(0);

    // A present runs dir whose metrics source cannot be read leaves the
    // finish/publish evidence unproven — degraded, the listed rows a floor.
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics', 'jobs.jsonl'), { recursive: true });
    writeFileSync(join(runsDir, 'RQ-HELD-1.launch'), 'HELD: launches paused for this lane\n', { mode: 0o600 });
    utimesSync(join(runsDir, 'RQ-HELD-1.launch'), new Date(now - 30 * 60_000), new Date(now - 30 * 60_000));
    const degraded = await read({ readFleetHeld: undefined });
    expect(degraded.sources['fleet-held'].state).toBe('degraded');
    expect(degraded.sources['fleet-held'].pending).toBe(1);
    const item = degraded.items.find(i => i.source === 'fleet-held')!;
    expect(item.id).toBe('fleet-held:held-launch:RQ-HELD-1');
    expect(item.detail).toContain('not-running set may be incomplete');
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const pending = heldRead({ rows: [
      heldRow(),
      heldRow({ job_or_lane: 'RQ-NOPUB-1', kind: 'finished_no_publish',
        reason: 'Finished with no publish record', unblock: 'Republish this job or requeue it' }),
      heldRow({ job_or_lane: 'devin', kind: 'idle_lane',
        reason: 'Target above 0 with nothing running and nothing queued', unblock: 'Queue work for this lane' }),
    ] });
    const bySource = await readHeld(pending, { filter: { source: 'fleet-held' } });
    expect(bySource.items).toHaveLength(3);
    expect(bySource.items.every(i => i.source === 'fleet-held')).toBe(true);
    const byKind = await readHeld(pending, { filter: { kind: 'finished-no-publish' } });
    expect(byKind.items.map(i => i.id)).toEqual(['fleet-held:finished-no-publish:RQ-NOPUB-1']);
    expect(byKind.sources['fleet-held']).toEqual({ state: 'healthy', pending: 3 });
    // The job id is the item's own citation — --job names it directly;
    // the idle lane cites no job and never matches.
    const byJob = await readHeld(pending, { filter: { job: 'RQ-HELD-1' } });
    expect(byJob.items.filter(i => i.source === 'fleet-held').map(i => i.id))
      .toEqual(['fleet-held:held-launch:RQ-HELD-1']);
  });
});

describe('readUnifiedInbox main health', () => {
  const healthRepo = (over: Partial<FleetMainHealthRepo> = {}): FleetMainHealthRepo => ({
    repo: 'phantom', branch: 'master', sha: '0860bdbb8c', state: 'red',
    checkedAt: new Date(now - 30 * 60_000).toISOString(),
    failingCheck: 'npm run typecheck', fixJobs: [], emptyAttempts: 0,
    retryHold: false, nightlyRed: null, ...over,
  });
  const healthRead = (over: Partial<MainHealthSourceRead> = {}): MainHealthSourceRead => ({
    v: 1, generatedAt: new Date(now).toISOString(), source: 'ok',
    statusAt: new Date(now - 60_000).toISOString(), stale: false,
    guardianOff: false, red: 0, repos: [], ...over,
  });
  const readHealth = (s: MainHealthSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readMainHealth: async () => s, ...extra });

  it('lists red repos with no live fix job under main-red, high and now', async () => {
    const inbox = await readHealth(healthRead({
      red: 2,
      repos: [
        healthRepo(),
        healthRepo({ repo: 'locus', branch: 'main', sha: 'abcdef1234',
          failingCheck: 'cargo test', checkedAt: new Date(now - 20 * 60_000).toISOString(),
          nightlyRed: 'nightly-red', retryHold: true, emptyAttempts: 2 }),
        // A red repo whose fix job is still open stays out — that job's
        // own surfaces carry it.
        healthRepo({ repo: 'ashlr-md', branch: 'main', fixJobs: ['FIXUP-MAIN-ashlr-md-1'], emptyAttempts: 1 }),
        healthRepo({ repo: 'lexicon', branch: 'main', state: 'green', failingCheck: null }),
      ],
    }));
    expect(inbox.sources['main-health']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'main-health');
    expect(items).toHaveLength(2);

    const phantom = items.find(i => i.id === 'main-health:red:phantom')!;
    expect(phantom).toMatchObject({
      kind: 'main-red', severity: 'high', blocking: false, priority: 'now',
      title: 'phantom master is red — no fix job',
      since: new Date(now - 30 * 60_000).toISOString(), expiresAt: null,
      act: ['phm fleet main-health', 'phm fleet main-red-age'],
    });
    expect(phantom.detail).toContain('npm run typecheck');
    expect(phantom.detail).toContain('sha 0860bdb');
    expect(phantom.jobIds).toBeUndefined();

    const locus = items.find(i => i.id === 'main-health:red:locus')!;
    expect(locus).toMatchObject({
      kind: 'main-red', severity: 'high', priority: 'now',
      title: 'locus main is red — fix retries exhausted',
      since: new Date(now - 20 * 60_000).toISOString(),
    });
    expect(locus.detail).toContain('cargo test');
    expect(locus.detail).toContain('nightly nightly-red');
    expect(locus.detail).toContain('2 empty fix attempts');
  });

  it('lists the guardian-off and guardian-stale verdicts, off suppressing stale', async () => {
    const off = await readHealth(healthRead({ guardianOff: true, stale: true, statusAt: null }));
    const offItems = off.items.filter(i => i.source === 'main-health');
    expect(offItems).toHaveLength(1);
    expect(offItems[0]).toMatchObject({
      id: 'main-health:guardian-off', kind: 'main-guardian-off',
      severity: 'warn', blocking: false, priority: 'today',
      title: 'Main guardian switched off (MAIN_GUARDIAN_OFF)',
      since: null, expiresAt: null,
      act: ['phm fleet main-health'],
    });
    expect(offItems[0]!.detail).toContain('MAIN_GUARDIAN_OFF');
    expect(off.sources['main-health']).toEqual({ state: 'healthy', pending: 1 });

    const stale = await readHealth(healthRead({ stale: true }));
    const staleItem = stale.items.find(i => i.id === 'main-health:guardian-stale')!;
    expect(staleItem).toMatchObject({
      kind: 'main-guardian-stale', severity: 'warn', priority: 'today',
      title: 'Main guardian status is stale',
      since: new Date(now - 60_000).toISOString(),
      act: ['phm fleet main-health'],
    });
    expect(staleItem.detail).toContain('30-minute');

    const noStamp = await readHealth(healthRead({ stale: true, statusAt: null }));
    expect(noStamp.items.find(i => i.id === 'main-health:guardian-stale')).toMatchObject({
      title: 'Main guardian status has no parseable stamp', since: null,
    });
  });

  it('maps the read state honestly: unavailable hides rows, a proven off switch degrades to a floor', async () => {
    // Rows in an unavailable read are unproven — they never list.
    const unavailable = await readHealth(healthRead({
      source: 'unavailable', statusAt: null, stale: true, red: 0,
      repos: [healthRepo()],
    }));
    expect(unavailable.sources['main-health']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'main-health')).toHaveLength(0);

    // The off switch is proven independently of the status table — the
    // one known verdict still lists, the red set staying unknown.
    const degraded = await readHealth(healthRead({
      source: 'unavailable', statusAt: null, stale: true, guardianOff: true,
      red: 0, repos: [healthRepo()],
    }));
    expect(degraded.sources['main-health']).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'main-health')!;
    expect(item.id).toBe('main-health:guardian-off');
    expect(item.detail).toContain('status table unreadable');

    const throwing = await read({ readMainHealth: async () => { throw new Error('health boom'); } });
    expect(throwing.sources['main-health']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'main-health')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --id like every other source', async () => {
    const pending = healthRead({ red: 1, guardianOff: true, repos: [healthRepo()] });
    const bySource = await readHealth(pending, { filter: { source: 'main-health' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'main-health')).toBe(true);
    const byKind = await readHealth(pending, { filter: { kind: 'main-red' } });
    expect(byKind.items.map(i => i.id)).toEqual(['main-health:red:phantom']);
    expect(byKind.sources['main-health']).toEqual({ state: 'healthy', pending: 2 });
    const byId = await readHealth(pending, { filter: { id: 'main-health:guardian-off' } });
    expect(byId.items.map(i => i.id)).toEqual(['main-health:guardian-off']);
  });

  it('reads the real status table: red rows, the empty-attempt fold and the off switch', async () => {
    // The status table stamps local wall time; checkedAt comes back as
    // the same instant in offset-ISO form.
    const stamp = (ms: number) => {
      const d = new Date(ms);
      const p = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };
    const iso = (ms: number) => new Date(ms).toISOString();
    mkdirSync(join(runsDir, 'supervisor'), { recursive: true });
    mkdirSync(join(runsDir, 'metrics'), { recursive: true });
    writeFileSync(join(runsDir, 'supervisor', 'status-main-guardian.md'), `# Main guardian status (${stamp(now - 60_000)} ET)

| repo | branch | last SHA checked | state | checked | failing check | open fix jobs | nightly CI red |
|---|---|---|---|---|---|---|---|
| phantom | master | 0860bdbb8c | red | ${stamp(now - 30 * 60_000)} | npm run typecheck | FIXUP-MAIN-phantom-a1f |  |
| locus | main | abcdef1234 | red | ${stamp(now - 20 * 60_000)} | cargo test |  | nightly-red |
| ashlr-md | main | 6e97fd8537 | green | ${stamp(now - 10 * 60_000)} |  |  |  |
`, { mode: 0o600 });
    // The fix job's two empty finishes retire it: phantom's red has no
    // live repair, so retryHold holds further automatic attempts.
    writeFileSync(join(runsDir, 'metrics', 'jobs.jsonl'), [
      JSON.stringify({ job: 'FIXUP-MAIN-phantom-a1f', event: 'launch', ts: iso(now - 50 * 60_000) }),
      JSON.stringify({ job: 'FIXUP-MAIN-phantom-a1f', event: 'finish', ts: iso(now - 40 * 60_000), empty: true }),
      JSON.stringify({ job: 'FIXUP-MAIN-phantom-a1f', event: 'finish', ts: iso(now - 35 * 60_000), empty: true }),
    ].join('\n') + '\n', { mode: 0o600 });

    const inbox = await read({ readMainHealth: undefined });
    expect(inbox.sources['main-health']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'main-health');
    expect(items.map(i => i.id).sort()).toEqual(['main-health:red:locus', 'main-health:red:phantom']);
    const phantom = items.find(i => i.id === 'main-health:red:phantom')!;
    expect(phantom).toMatchObject({
      kind: 'main-red', severity: 'high', priority: 'now',
      title: 'phantom master is red — fix retries exhausted',
    });
    expect(phantom.detail).toContain('2 empty fix attempts');
    expect(Date.parse(phantom.since!)).toBe(now - 30 * 60_000);
    const locus = items.find(i => i.id === 'main-health:red:locus')!;
    expect(locus).toMatchObject({ title: 'locus main is red — no fix job' });
    expect(locus.detail).toContain('nightly nightly-red');
    expect(Date.parse(locus.since!)).toBe(now - 20 * 60_000);

    // The off switch adds its verdict beside the red rows.
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'MAIN_GUARDIAN_OFF'), '', { mode: 0o600 });
    const off = await read({ readMainHealth: undefined });
    expect(off.sources['main-health']).toEqual({ state: 'healthy', pending: 3 });
    expect(off.items.filter(i => i.source === 'main-health').map(i => i.id).sort())
      .toEqual(['main-health:guardian-off', 'main-health:red:locus', 'main-health:red:phantom']);
  });
});

describe('readUnifiedInbox apps recovery', () => {
  const INV_A = '123e4567-e89b-42d3-a456-426614174000';
  const INV_B = '223e4567-e89b-42d3-a456-426614174001';
  const INV_C = '323e4567-e89b-42d3-a456-426614174002';
  const recoveryRow = (over: Partial<AppsRecoverySourceRead['invocations'][number]> = {}): AppsRecoverySourceRead['invocations'][number] => ({
    invocationId: INV_A, latestCursor: 1, latestTime: now - 5 * 60_000,
    observedApps: ['Phantom', 'Codex'],
    retainedObservedState: [{ app: 'Phantom', observedRunning: false }, { app: 'Codex', observedRunning: true }],
    retainedDiagnostics: [{ app: 'Phantom', outcome: 'launch-failed' }, { app: 'Codex', outcome: 'running' }],
    retainedHealthy: false, recoveries: 1, consecutiveFailures: 3, totalFailedCycles: 5,
    terminalOutcome: null, ...over,
  });
  const recoveryRead = (invocations: AppsRecoverySourceRead['invocations'], over: Partial<AppsRecoverySourceRead> = {}): AppsRecoverySourceRead => ({
    v: 1, availability: 'available', truncated: false, scanCursor: 0, scannedEvents: 0, invocations, ...over,
  });
  const readRecovery = (projection: AppsRecoverySourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readAppsRecovery: () => projection, ...extra });

  it('reports a verified-empty history as healthy with a real zero', async () => {
    const inbox = await read();
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'apps-recovery')).toHaveLength(0);
  });

  it('lists a live failing invocation as warn retrying, a silent one as warn silent and a fresh failed run as high failed', async () => {
    const inbox = await readRecovery(recoveryRead([
      recoveryRow(),
      recoveryRow({ invocationId: INV_B, latestTime: now - 45 * 60_000, retainedHealthy: null,
        retainedObservedState: null, observedApps: null, consecutiveFailures: 0 }),
      recoveryRow({ invocationId: INV_C, terminalOutcome: 'failed', latestTime: now - 10 * 60_000,
        retainedHealthy: null, totalFailedCycles: 6 }),
      // Finished and healthy runs never list.
      recoveryRow({ invocationId: '423e4567-e89b-42d3-a456-426614174003', terminalOutcome: 'completed',
        latestTime: now - 20 * 60_000, retainedHealthy: null }),
      recoveryRow({ invocationId: '523e4567-e89b-42d3-a456-426614174004', retainedHealthy: true,
        retainedObservedState: [{ app: 'Phantom', observedRunning: true }],
        retainedDiagnostics: [{ app: 'Phantom', outcome: 'running' }], consecutiveFailures: 0, totalFailedCycles: 0 }),
    ]));
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'apps-recovery');
    expect(items).toHaveLength(3);

    const retrying = items.find(i => i.id === `apps-recovery:${INV_A}`)!;
    expect(retrying).toMatchObject({
      kind: 'apps-recovery-retrying', severity: 'warn', blocking: false,
      title: 'App recovery retrying: Phantom',
      since: new Date(now - 5 * 60_000).toISOString(), expiresAt: null,
    });
    expect(retrying.detail).toContain('3 consecutive failed cycles');
    expect(retrying.act).toEqual([
      `phm fleet apps-recovery-check --invocation ${INV_A} --max-age-ms 1800000 --json`,
      'phm fleet apps-recovery-state --json',
    ]);

    const silent = items.find(i => i.id === `apps-recovery:${INV_B}`)!;
    expect(silent).toMatchObject({
      kind: 'apps-recovery-silent', severity: 'warn', blocking: false,
      title: 'App recovery silent for 45 min', expiresAt: null,
    });

    const failed = items.find(i => i.id === `apps-recovery:${INV_C}`)!;
    expect(failed).toMatchObject({
      kind: 'apps-recovery-failed', severity: 'high', blocking: false,
      title: 'App recovery failed: Phantom',
      since: new Date(now - 10 * 60_000).toISOString(),
      expiresAt: new Date(now - 10 * 60_000 + 24 * 3_600_000).toISOString(),
    });
    expect(failed.detail).toContain('terminal outcome failed');
  });

  it('ages a failed verdict out of the view once its announcement window closes', async () => {
    const inbox = await readRecovery(recoveryRead([
      recoveryRow({ invocationId: INV_C, terminalOutcome: 'failed', latestTime: now - 25 * 3_600_000 }),
    ]));
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'apps-recovery')).toHaveLength(0);
  });

  it('reports an unreadable or invalid-cursor history as unavailable — unknown, never an empty list', async () => {
    for (const availability of ['unavailable', 'invalid-cursor'] as const) {
      const inbox = await readRecovery(recoveryRead([recoveryRow()], { availability }));
      expect(inbox.sources['apps-recovery']).toEqual({ state: 'unavailable', pending: null });
      expect(inbox.items.filter(i => i.source === 'apps-recovery')).toHaveLength(0);
    }
    const throwing = await read({ readAppsRecovery: () => { throw new Error('history boom'); } });
    expect(throwing.sources['apps-recovery']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'apps-recovery')).toHaveLength(0);
  });

  it('marks a truncated scan degraded and still lists only the proven verdicts', async () => {
    const inbox = await readRecovery(recoveryRead([
      // A truncated projection answers 'unknown' for every live row — the
      // silent invocation cannot be proven and never lists.
      recoveryRow({ invocationId: INV_B, latestTime: now - 45 * 60_000, retainedHealthy: null,
        retainedObservedState: null, observedApps: null }),
      recoveryRow({ invocationId: INV_C, terminalOutcome: 'failed', latestTime: now - 10 * 60_000,
        retainedHealthy: null }),
    ], { truncated: true }));
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'degraded', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'apps-recovery');
    expect(items.map(i => i.id)).toEqual([`apps-recovery:${INV_C}`]);
    expect(items[0]!.kind).toBe('apps-recovery-failed');
  });

  it('marks damaged retained rows the tolerant scan skipped degraded and leaves live verdicts unproven', async () => {
    const inbox = await readRecovery(recoveryRead([
      // A live failing invocation would list as retrying on a clean scan;
      // the skipped damaged rows could hide a newer event, so its verdict
      // stays 'unknown' and it never lists — only the proven terminal one does.
      recoveryRow(),
      recoveryRow({ invocationId: INV_C, terminalOutcome: 'failed', latestTime: now - 10 * 60_000,
        retainedHealthy: null }),
    ], { skipped: 1 }));
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'degraded', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'apps-recovery');
    expect(items.map(i => i.id)).toEqual([`apps-recovery:${INV_C}`]);
    expect(items[0]!.kind).toBe('apps-recovery-failed');
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = recoveryRead([recoveryRow(), recoveryRow({ invocationId: INV_C, terminalOutcome: 'failed' })]);
    const bySource = await readRecovery(pending, { filter: { source: 'apps-recovery' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'apps-recovery')).toBe(true);
    const byKind = await readRecovery(pending, { filter: { kind: 'apps-recovery-failed' } });
    expect(byKind.items.map(i => i.id)).toEqual([`apps-recovery:${INV_C}`]);
    expect(byKind.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 2 });
  });

  it('reads the real runs bus-inbox apps-watch events under runsDir', async () => {
    const post = (id: string, body: Record<string, unknown>, at = now) => {
      const receipt = appendBusInbox({
        id, from: 'apps-watch', to: 'leaders', priority: 'P2', ttl: 24 * 3_600_000, body,
      }, { root: runsDir, now: () => at });
      expect(receipt.status).toBe('posted');
    };
    const base = { recoveries: 1, consecutiveFailures: 2, totalFailedCycles: 4 };
    // A live invocation still failing its last observation.
    post(`apps-watch-${INV_A}-cycle-3`, {
      kind: 'apps-watch.observation.v1', invocationId: INV_A, cycle: 3, healthy: false,
      observedState: [{ app: 'Phantom', observedRunning: false }, { app: 'Codex', observedRunning: true }],
      diagnostics: [{ app: 'Phantom', outcome: 'launch-failed' }, { app: 'Codex', outcome: 'running' }],
      ...base,
    });
    // A live invocation gone quiet for 45 minutes.
    post(`apps-watch-${INV_B}-cycle-1`, {
      kind: 'apps-watch.observation.v1', invocationId: INV_B, cycle: 1, healthy: true,
      observedState: [{ app: 'Phantom', observedRunning: true }],
      diagnostics: [{ app: 'Phantom', outcome: 'running' }],
      recoveries: 0, consecutiveFailures: 0, totalFailedCycles: 0,
    }, now - 45 * 60_000);
    // A finished run that failed — its summary is the latest word.
    post(`apps-watch-${INV_C}-summary`, {
      kind: 'apps-watch.summary.v1', invocationId: INV_C, apps: ['Phantom'], outcome: 'failed',
      cycles: 5, lastObservedState: [{ app: 'Phantom', observedRunning: false }],
      lastDiagnostics: [{ app: 'Phantom', outcome: 'launch-failed' }],
      ...base,
    });
    // A completed run — finished history, never pending.
    post(`apps-watch-623e4567-e89b-42d3-a456-426614174005-summary`, {
      kind: 'apps-watch.summary.v1', invocationId: '623e4567-e89b-42d3-a456-426614174005',
      apps: ['Codex'], outcome: 'completed', cycles: 2,
      lastObservedState: [{ app: 'Codex', observedRunning: true }],
      recoveries: 0, consecutiveFailures: 0, totalFailedCycles: 0,
    });

    const inbox = await read();
    expect(inbox.sources['apps-recovery']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'apps-recovery');
    expect(items.map(i => i.id).sort()).toEqual([
      `apps-recovery:${INV_A}`, `apps-recovery:${INV_B}`, `apps-recovery:${INV_C}`,
    ].sort());
    expect(items.find(i => i.id === `apps-recovery:${INV_A}`)!.kind).toBe('apps-recovery-retrying');
    expect(items.find(i => i.id === `apps-recovery:${INV_B}`)!.kind).toBe('apps-recovery-silent');
    expect(items.find(i => i.id === `apps-recovery:${INV_C}`)!.kind).toBe('apps-recovery-failed');
  });
});

describe('readUnifiedInbox channel health', () => {
  const bridge = (channel: 'slack' | 'imessage', over: Partial<ChannelHealth> = {}): ChannelHealth => ({
    channel, configured: true, processAlive: true, runtimeHost: 'test-host',
    lastInboundAt: null, lastReplyAt: null, unansweredCount: 0,
    proof: { requestCoverage: 'idle', futureDatedCount: 0 },
    state: 'LIVE', missing: [], asOf: new Date(now).toISOString(),
    ...over,
  });
  const bridges = (slack: ChannelHealth, imessage: ChannelHealth = bridge('imessage')): ChannelHealthReport => ({
    schemaVersion: 1, asOf: new Date(now).toISOString(), channels: [slack, imessage],
  });
  const liveBridges = () => bridges(bridge('slack'), bridge('imessage'));
  const telegramCfg = { comms: { channel: 'telegram', enabled: true, telegram: { botToken: 'x', chatId: '12345' } } } as AshlrConfig;
  // `now` is only assigned in beforeEach — build poll fixtures lazily.
  const pollOk = () => ({
    lastPoll: new Date(now - 60_000).toISOString(), lastSuccess: new Date(now - 120_000).toISOString(),
    error: null, pollerAlive: true, lastUpdateId: 41, tokenPresent: true, leaderTick: 'completed' as const,
  });
  const readHealth = (report: ChannelHealthReport | (() => Promise<ChannelHealthReport>), extra: Partial<UnifiedInboxOptions> = {}) =>
    read({
      readChannelHealth: typeof report === 'function' ? report : async () => report,
      readChannelConfig: () => ({}) as AshlrConfig,
      ...extra,
    });

  it('reports healthy with a real zero under the default reads — unconfigured channels are setup state, not pending work', async () => {
    const inbox = await read();
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'channel-health')).toHaveLength(0);
  });

  it('never lists LIVE bridges or BLOCKED-unconfigured (not-set-up) channels', async () => {
    const inbox = await readHealth(bridges(
      bridge('slack', { state: 'BLOCKED', configured: false, processAlive: false, missing: ['slack agent-network config not configured'] }),
      bridge('imessage', { state: 'BLOCKED', configured: false, processAlive: 'unknown', missing: ['imessage comms configuration not configured'] }),
    ));
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'channel-health')).toHaveLength(0);
  });

  it('lists a configured bridge whose process is gone as a high channel-blocked item', async () => {
    const inbox = await readHealth(bridges(
      bridge('slack', { state: 'BLOCKED', processAlive: false, missing: ['slack bridge process not running'] }),
    ));
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'channel-health:slack')!;
    expect(item).toMatchObject({
      source: 'channel-health', kind: 'channel-blocked', severity: 'high', blocking: false,
      title: 'Slack channel blocked', since: null, expiresAt: null,
      act: ['phm fleet channel-health', 'phm channels slack status', 'phm channels'],
    });
    expect(item.detail).toContain('slack bridge process not running');
    expect(item.jobIds).toBeUndefined();
  });

  it('lists a degraded bridge as warn, carrying its reasons and the unanswered count', async () => {
    const inbox = await readHealth(bridges(
      bridge('imessage', {
        state: 'DEGRADED', unansweredCount: 2,
        missing: ['imessage reply correlation unavailable', 'imessage outbound send failed'],
      }),
    ));
    const item = inbox.items.find(i => i.id === 'channel-health:imessage')!;
    expect(item).toMatchObject({
      kind: 'channel-degraded', severity: 'warn', title: 'iMessage channel degraded',
      act: ['phm fleet channel-health', 'phm imessage doctor', 'phm channels'],
    });
    expect(item.detail).toContain('imessage reply correlation unavailable');
    expect(item.detail).toContain('imessage outbound send failed');
    expect(item.detail).toContain('2 inbound requests unanswered');
  });

  it('says why a degraded bridge degraded when the reason list is empty', async () => {
    const inbox = await readHealth(bridges(
      bridge('slack', { state: 'DEGRADED', unansweredCount: 1, missing: [] }),
    ));
    const item = inbox.items.find(i => i.id === 'channel-health:slack')!;
    expect(item.detail).toBe('1 inbound request unanswered past the reply grace');
  });

  it('lists an UNKNOWN bridge — including unreadable config — as warn, never as verified-empty', async () => {
    const inbox = await readHealth(bridges(
      bridge('slack', { state: 'UNKNOWN', configured: false, processAlive: 'unknown', missing: ['slack configuration unreadable'] }),
      bridge('imessage', { state: 'UNKNOWN', missing: ['imessage receipt source unreadable'] }),
    ));
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 2 });
    const slack = inbox.items.find(i => i.id === 'channel-health:slack')!;
    expect(slack).toMatchObject({ kind: 'channel-unknown', severity: 'warn', title: 'Slack channel state unknown' });
    expect(slack.detail).toContain('slack configuration unreadable');
    expect(inbox.items.find(i => i.id === 'channel-health:imessage')).toMatchObject({ kind: 'channel-unknown', severity: 'warn' });
  });

  it('lists a stale telegram poller as one degraded item naming each failed check', async () => {
    const inbox = await read({
      readChannelHealth: async () => liveBridges(),
      readChannelConfig: () => telegramCfg,
      readTelegramPoll: () => ({
        ...pollOk(), pollerAlive: false, error: 'poll failed; inspect value-free poll log',
        lastPoll: new Date(now - 30 * 60_000).toISOString(),
      }),
    });
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'channel-health:telegram')!;
    expect(item).toMatchObject({
      kind: 'channel-degraded', severity: 'warn', title: 'Telegram channel degraded',
      since: null, expiresAt: null,
      act: ['phm fleet comms-health --json', 'phm comms cycle', 'phm channels'],
    });
    expect(item.detail).toContain('last recorded poll failed');
    expect(item.detail).toContain('no poll within the last 7 minutes');
    expect(item.detail).toContain(new Date(now - 30 * 60_000).toISOString());
  });

  it('keeps a never-polled telegram honest: no recorded start, no invented since', async () => {
    const inbox = await read({
      readChannelHealth: async () => liveBridges(),
      readChannelConfig: () => telegramCfg,
      readTelegramPoll: () => ({ ...pollOk(), lastPoll: null, lastSuccess: null, pollerAlive: false }),
    });
    const item = inbox.items.find(i => i.id === 'channel-health:telegram')!;
    expect(item.since).toBeNull();
    expect(item.detail).toContain('no poll recorded — the comms cycle has never run');
    expect(item.detail).toContain('no successful poll recorded');
    expect(item.detail).not.toContain('last recorded poll failed');
  });

  it('lists nothing for telegram when the channel is not enabled, and never consults the poll read', async () => {
    const poll = vi.fn(() => pollOk());
    const inbox = await read({
      readChannelHealth: async () => liveBridges(),
      readChannelConfig: () => ({}) as AshlrConfig,
      readTelegramPoll: poll,
    });
    expect(inbox.sources['channel-health']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'channel-health')).toHaveLength(0);
    expect(poll).not.toHaveBeenCalled();
  });

  it('reports an unreadable main config as a degraded source with a telegram channel-unknown item', async () => {
    const inbox = await read({
      readChannelHealth: async () => liveBridges(),
      readChannelConfig: () => { throw new Error('config boom'); },
    });
    expect(inbox.sources['channel-health']).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.id === 'channel-health:telegram')!;
    expect(item).toMatchObject({ kind: 'channel-unknown', severity: 'warn', title: 'Telegram channel state unknown' });
    expect(item.detail).toContain('config could not be read');
  });

  it('reports a throwing poll read as channel-unknown and a throwing bridge read as degraded-or-unavailable', async () => {
    const pollThrow = await read({
      readChannelHealth: async () => liveBridges(),
      readChannelConfig: () => telegramCfg,
      readTelegramPoll: () => { throw new Error('poll boom'); },
    });
    expect(pollThrow.sources['channel-health']).toEqual({ state: 'degraded', pending: 1 });
    expect(pollThrow.items.find(i => i.id === 'channel-health:telegram')).toMatchObject({ kind: 'channel-unknown', severity: 'warn' });

    const bridgesOnly = await read({
      readChannelHealth: async () => { throw new Error('health boom'); },
      readChannelConfig: () => telegramCfg,
      readTelegramPoll: () => ({ ...pollOk(), pollerAlive: false, lastPoll: null, lastSuccess: null }),
    });
    // The bridge leg is unreadable but the telegram verdict still lists —
    // degraded, never unavailable, because one leg proved pending work.
    expect(bridgesOnly.sources['channel-health']).toEqual({ state: 'degraded', pending: 1 });
    expect(bridgesOnly.items.filter(i => i.source === 'channel-health').map(i => i.id)).toEqual(['channel-health:telegram']);

    const both = await read({
      readChannelHealth: async () => { throw new Error('health boom'); },
      readChannelConfig: () => { throw new Error('config boom'); },
    });
    // Both legs failed: degraded with the telegram-unknown verdict still
    // listed — a throwing config read IS the unknown evidence, and
    // 'unavailable' never applies to a live probe that always resolves.
    expect(both.sources['channel-health']).toEqual({ state: 'degraded', pending: 1 });
    expect(both.items.filter(i => i.source === 'channel-health').map(i => i.id)).toEqual(['channel-health:telegram']);
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const degraded = async () => bridges(
      bridge('slack', { state: 'BLOCKED', processAlive: false, missing: ['slack bridge process not running'] }),
      bridge('imessage', { state: 'DEGRADED', unansweredCount: 1, missing: [] }));
    const bySource = await readHealth(degraded, { filter: { source: 'channel-health' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'channel-health')).toBe(true);
    expect(bySource.sources['channel-health']).toEqual({ state: 'healthy', pending: 2 });
    const byKind = await read({
      readChannelHealth: async () => degraded(),
      readChannelConfig: () => ({}) as AshlrConfig,
      filter: { kind: 'channel-blocked' },
    });
    expect(byKind.items.filter(i => i.source === 'channel-health').map(i => i.id)).toEqual(['channel-health:slack']);
    // A channel verdict names no job — --job never matches it.
    const byJob = await read({
      readChannelHealth: async () => degraded(),
      readChannelConfig: () => ({}) as AshlrConfig,
      filter: { job: 'job-1' },
    });
    expect(byJob.items.filter(i => i.source === 'channel-health')).toHaveLength(0);
  });
});

describe('readUnifiedInbox channels overview', () => {
  type OverviewRead = NonNullable<UnifiedInboxOptions['readChannelsOverview']>;
  const row = (channel: string, state: 'connected' | 'not-set-up' | 'failing' | 'unknown', over: Record<string, unknown> = {}) => ({
    channel, label: channel === 'imessage' ? 'iMessage' : channel === 'telegram' ? 'Telegram' : channel === 'email' ? 'Email' : channel === 'slack' ? 'Slack' : 'Mobile',
    state, reason: state === 'connected' || state === 'not-set-up' ? null : `${channel} problem`,
    lastInboundAt: null, lastOutboundAt: 'unknown', messages24h: 'unknown',
    verifiedSenders: null, address: null, next: null, ...over,
  });
  const overview = (channels: ReturnType<typeof row>[]): Awaited<ReturnType<OverviewRead>> => ({
    schema: 'phantom.channels.v1', version: 1, at: new Date(now).toISOString(),
    counts: { connected: 0, 'not-set-up': 0, failing: 0, unknown: 0 }, channels: channels as never,
  });
  const liveHealth = async () => ({ schemaVersion: 1 as const, asOf: new Date(now).toISOString(), channels: [] });
  const readChannels = (readChannelsOverview: OverviewRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readChannelsOverview, readChannelHealth: liveHealth, readChannelConfig: () => ({}) as AshlrConfig, ...extra });

  it('reports healthy with a real zero when every channel is connected or not set up', async () => {
    const inbox = await readChannels(async () => overview([
      row('email', 'connected'), row('telegram', 'not-set-up'), row('mobile', 'connected'),
    ]));
    expect(inbox.sources['channels']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'channels')).toHaveLength(0);
  });

  it('lists an uncovered failing channel as a high channel-blocked item with its reason and next step', async () => {
    const inbox = await readChannels(async () => overview([
      row('telegram', 'failing', { reason: 'Telegram credential is missing', next: 'finish telegram setup in the main config' }),
      row('email', 'failing', { reason: 'email-drop polling is paused (enabled:false)', next: 'set enabled true to resume' }),
    ]));
    expect(inbox.sources['channels']).toEqual({ state: 'healthy', pending: 2 });
    const tg = inbox.items.find(i => i.id === 'channels:telegram')!;
    expect(tg).toMatchObject({
      source: 'channels', kind: 'channel-blocked', severity: 'high', blocking: false,
      title: 'Telegram channel failing', since: null, expiresAt: null,
      act: ['phm comms cycle', 'phm channels status --json', 'phm channels'],
    });
    expect(tg.detail).toContain('Telegram credential is missing');
    expect(tg.detail).toContain('finish telegram setup in the main config');
    expect(tg.jobIds).toBeUndefined();
    const em = inbox.items.find(i => i.id === 'channels:email')!;
    expect(em).toMatchObject({ kind: 'channel-blocked', severity: 'high', title: 'Email channel failing' });
    expect(em.act).toEqual(['phm channels status --json', 'phm channels']);
  });

  it('lists an uncovered unknown channel as warn channel-unknown', async () => {
    const inbox = await readChannels(async () => overview([row('mobile', 'unknown', { reason: 'no status reader for this channel' })]));
    const item = inbox.items.find(i => i.id === 'channels:mobile')!;
    expect(item).toMatchObject({ kind: 'channel-unknown', severity: 'warn', title: 'Mobile channel state unknown' });
    expect(item.act).toEqual(['phm channels status --json', 'phm channels']);
  });

  it('never lists a verdict channel-health already itemized — one pending thing, one item', async () => {
    const health = {
      schemaVersion: 1 as const, asOf: new Date(now).toISOString(),
      channels: [{
        channel: 'slack' as const, configured: true, processAlive: false, runtimeHost: null,
        lastInboundAt: null, lastReplyAt: null, unansweredCount: 0,
        proof: { requestCoverage: 'idle' as const, futureDatedCount: 0 },
        state: 'BLOCKED' as const, missing: ['slack bridge process not running'], asOf: new Date(now).toISOString(),
      }],
    };
    const inbox = await read({
      readChannelHealth: async () => health,
      readChannelConfig: () => ({}) as AshlrConfig,
      readChannelsOverview: async () => overview([
        row('slack', 'failing', { reason: 'Slack blocked', next: 'start the bridge' }),
        row('imessage', 'unknown', { reason: 'iMessage health could not be read' }),
        row('email', 'failing', { reason: 'email-drop config is invalid' }),
      ]),
    });
    expect(inbox.items.filter(i => i.id === 'channel-health:slack')).toHaveLength(1);
    expect(inbox.items.filter(i => i.id === 'channels:slack')).toHaveLength(0);
    expect(inbox.items.filter(i => i.id === 'channels:imessage')).toHaveLength(1);
    expect(inbox.items.filter(i => i.id === 'channels:email')).toHaveLength(1);
    expect(inbox.sources['channels']).toEqual({ state: 'healthy', pending: 2 });
  });

  it('lists a slack/imessage unknown row when the whole bridge-health read failed', async () => {
    const inbox = await read({
      readChannelHealth: async () => { throw new Error('health boom'); },
      readChannelConfig: () => ({}) as AshlrConfig,
      readChannelsOverview: async () => overview([
        row('slack', 'unknown', { reason: 'Slack health could not be read' }),
        row('imessage', 'unknown', { reason: 'iMessage health could not be read' }),
      ]),
    });
    expect(inbox.items.filter(i => i.source === 'channels').map(i => i.id).sort())
      .toEqual(['channels:imessage', 'channels:slack']);
    expect(inbox.items.find(i => i.id === 'channels:slack')).toMatchObject({ kind: 'channel-unknown', severity: 'warn' });
  });

  it('does not double-list the telegram config-unreadable verdict channel-health owns', async () => {
    const inbox = await read({
      readChannelHealth: async () => liveHealth(),
      readChannelConfig: () => { throw new Error('config boom'); },
      readChannelsOverview: async () => overview([row('telegram', 'unknown', { reason: 'the main config could not be read' })]),
    });
    expect(inbox.items.filter(i => i.id === 'channel-health:telegram')).toHaveLength(1);
    expect(inbox.items.filter(i => i.id === 'channels:telegram')).toHaveLength(0);
    expect(inbox.sources['channels']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('reports unavailable — never an empty channel list — when the overview read throws', async () => {
    const inbox = await readChannels(async () => { throw new Error('overview boom'); });
    expect(inbox.sources['channels']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'channels')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const failing = async () => overview([row('email', 'failing', { reason: 'email-drop config is invalid' })]);
    const bySource = await readChannels(failing, { filter: { source: 'channels' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('channels');
    const byKind = await read({
      readChannelHealth: liveHealth, readChannelConfig: () => ({}) as AshlrConfig,
      readChannelsOverview: failing, filter: { kind: 'channel-blocked' },
    });
    expect(byKind.items.filter(i => i.source === 'channels').map(i => i.id)).toEqual(['channels:email']);
  });
});

describe('readUnifiedInbox owner pair', () => {
  type PairRead = NonNullable<UnifiedInboxOptions['readOwnerPair']>;
  const pairOk = (pending: { sent: number; startedAt: number; expiresAt: number } | null, paired = false) =>
    (): ReturnType<PairRead> => ({ status: 'ok', pending, paired });
  // `now` is assigned in beforeEach — build the pending record lazily so its
  // stamps are real epoch ms, not NaN from an undefined `now` at module load.
  const livePending = () => ({ sent: 2, startedAt: now - 3_600_000, expiresAt: now + 20 * 3_600_000 });
  const readPair = (readOwnerPair: UnifiedInboxOptions['readOwnerPair'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readOwnerPair, ...extra });

  it('lists a live pairing wait as a warn item with its real send and YES-window deadline', async () => {
    const pending = livePending();
    const inbox = await readPair(pairOk(pending));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'owner-pair:pending')!;
    expect(item).toMatchObject({
      source: 'owner-pair', kind: 'owner-pair-waiting', severity: 'warn', blocking: false,
      title: 'iMessage owner pairing waiting for YES',
      since: new Date(pending.startedAt).toISOString(),
      expiresAt: new Date(pending.expiresAt).toISOString(),
      act: ['phm owner pair status --json', 'phm owner pair imessage'],
    });
    expect(item.detail).toContain(`${pending.sent} own handle(s)`);
    expect(item.detail).toContain('answers YES binds');
    expect(item.jobIds).toBeUndefined();
  });

  it('hides an expired wait — the YES window already closed', async () => {
    const inbox = await readPair(pairOk({ sent: 1, startedAt: now - 30 * 3_600_000, expiresAt: now - 3_600_000 }));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('hides a leftover pending record once an owner handle is bound', async () => {
    const inbox = await readPair(pairOk(livePending(), true));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('reports a verified-absent state file missing and a real zero pending', async () => {
    const inbox = await readPair(() => ({ status: 'missing' }));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('reports an unreadable or unparseable state file unavailable — never an empty wait', async () => {
    const inbox = await readPair(() => ({ status: 'unavailable' }));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('keeps a readable file with no pending record healthy at a real zero', async () => {
    const inbox = await readPair(pairOk(null));
    expect(inbox.sources['owner-pair']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('degrades to unavailable when the read throws', async () => {
    const inbox = await read({ readOwnerPair: () => { throw new Error('pair boom'); } });
    expect(inbox.sources['owner-pair']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = pairOk(livePending());
    const bySource = await readPair(pending, { filter: { source: 'owner-pair' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('owner-pair');
    const byKind = await readPair(pending, { filter: { kind: 'owner-pair-waiting' } });
    expect(byKind.items.map(i => i.id)).toEqual(['owner-pair:pending']);
    // A pair wait names no job — --job never matches it.
    const byJob = await readPair(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'owner-pair')).toHaveLength(0);
  });
});

describe('readUnifiedInbox owner chat', () => {
  type ChatRead = NonNullable<UnifiedInboxOptions['readOwnerChat']>;
  const receipt = (over: Partial<OwnerChatReceipt> = {}): OwnerChatReceipt => ({
    id: `owner-chat-${'a'.repeat(32)}`, recipients: [`agt_${'b'.repeat(20)}`],
    contentDigest: 'c'.repeat(64), envelopeDigest: 'd'.repeat(64),
    state: 'pending', cursor: 0, receivedAt: now - 60_000, ...over,
  });
  const chatOk = (receipts: OwnerChatReceipt[]): ChatRead =>
    () => ({ status: 'available', receipts });
  const readChat = (readOwnerChat: UnifiedInboxOptions['readOwnerChat'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readOwnerChat, ...extra });

  it('lists a pending share receipt as a warn item naming its id and proving act', async () => {
    const inbox = await readChat(chatOk([receipt()]));
    expect(inbox.sources['owner-chat']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === `owner-chat:${receipt().id}`)!;
    expect(item).toMatchObject({
      source: 'owner-chat', kind: 'owner-chat-pending', severity: 'warn', blocking: false,
      since: new Date(now - 60_000).toISOString(), expiresAt: null,
      act: [`phm agents bus show ${receipt().id}`, 'phm agents bus chat read', 'phm agents bus status --json'],
    });
    expect(item.detail).toContain("still 'pending'");
    expect(item.detail).toContain('retryable');
    expect(item.jobIds).toBeUndefined();
  });

  it('never lists accepted or rejected receipts — settled history is not pending work', async () => {
    const inbox = await readChat(chatOk([
      receipt({ state: 'accepted', cursor: 7 }),
      receipt({ state: 'rejected', id: `owner-chat-${'e'.repeat(32)}` }),
    ]));
    expect(inbox.sources['owner-chat']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-chat')).toHaveLength(0);
  });

  it('reports a verified-absent ledger missing and a real zero pending', async () => {
    const inbox = await readChat(() => ({ status: 'missing' }));
    expect(inbox.sources['owner-chat']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'owner-chat')).toHaveLength(0);
  });

  it('reports an unreadable ledger unavailable — never an empty pending set', async () => {
    const inbox = await readChat(() => ({ status: 'unavailable' }));
    expect(inbox.sources['owner-chat']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-chat')).toHaveLength(0);
  });

  it('degrades to unavailable when the read throws', async () => {
    const inbox = await read({ readOwnerChat: () => { throw new Error('receipts boom'); } });
    expect(inbox.sources['owner-chat']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'owner-chat')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const bySource = await readChat(chatOk([receipt()]), { filter: { source: 'owner-chat' } });
    expect(bySource.items).toHaveLength(1);
    expect(bySource.items[0]!.source).toBe('owner-chat');
    const byKind = await readChat(chatOk([receipt()]), { filter: { kind: 'owner-chat-pending' } });
    expect(byKind.items.map(i => i.id)).toEqual([`owner-chat:${receipt().id}`]);
    // A share receipt names no job — --job never matches it.
    const byJob = await readChat(chatOk([receipt()]), { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'owner-chat')).toHaveLength(0);
  });
});

describe('readUnifiedInbox inbox acks', () => {
  const ackRow = (over: Partial<InboxAckReportRow> = {}): InboxAckReportRow => ({
    raw: '2026-11-07T09:00:00.000Z [src:telegram id:tg-1] check the deploy',
    entryId: 'tg-1', channel: 'telegram', text: 'check the deploy',
    state: 'pending', reason: 'no leader reply after this entry yet', ...over,
  });
  const acksRead = (entries: InboxAckReportRow[], over: Partial<InboxAcksRead> = {}): InboxAcksRead => ({
    inbox: 'healthy', ledger: 'healthy', replies: 'healthy', repliesWindowed: false, entries, malformedLedgerRows: 0,
    matched: entries.length, omitted: 0, tailTruncated: false, ...over,
  });
  const readAcks = (result: InboxAcksRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readInboxAcks: async () => result, ...extra });

  it('lists entries still owed a channel ack as warn inbox-ack items', async () => {
    const inbox = await readAcks(acksRead([ackRow()]));
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'inbox-acks:tg-1')!;
    expect(item).toMatchObject({
      source: 'inbox-acks', kind: 'inbox-ack', severity: 'warn', blocking: false,
      since: '2026-11-07T09:00:00.000Z', expiresAt: null,
      act: ['phm fleet inbox-acks --flush', 'phm fleet inbox-acks', 'phm comms inbox read'],
    });
    expect(item.title).toContain('telegram');
    expect(item.detail).toContain('check the deploy');
    expect(item.detail).toContain('no leader reply');
    expect(item.jobIds).toBeUndefined();
  });

  it('never lists settled rows — acked, skipped and no-channel are recorded decisions', async () => {
    const inbox = await readAcks(acksRead([
      ackRow({ entryId: 'done-1', state: 'acked' }),
      ackRow({ entryId: 'skip-1', state: 'skipped', reason: 'channel has no sender' }),
      ackRow({ entryId: 'raw-1', channel: null, state: 'no-channel', reason: 'came from web; no reply channel wired' }),
    ]));
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
  });

  it('reports a verified-absent inbox missing and a real zero pending', async () => {
    const inbox = await readAcks(acksRead([], { inbox: 'missing', ledger: 'missing', replies: 'missing' }));
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
  });

  it('reports an unreadable inbox or ack ledger unavailable — pending stays unknown', async () => {
    for (const over of [{ inbox: 'unavailable' as const }, { ledger: 'unavailable' as const }]) {
      const inbox = await readAcks(acksRead([ackRow()], over));
      expect(inbox.sources['inbox-acks']).toEqual({ state: 'unavailable', pending: null });
      expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
    }
  });

  it('degrades when a reply journal is only partly readable — pending is an upper bound', async () => {
    const inbox = await readAcks(acksRead([ackRow()], { replies: 'degraded' }));
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(1);
  });

  it('degrades to unavailable when the read throws', async () => {
    const inbox = await read({ readInboxAcks: async () => { throw new Error('acks boom'); } });
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
  });

  it('reads the real journals — a later leader reply settles the entry, a newer one stays pending', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'),
      '2026-11-07T09:00:00.000Z [src:telegram id:tg-old] first message\n' +
      '2026-11-07T11:00:00.000Z [src:imessage id:im-new] second message\n', { mode: 0o600 });
    writeFileSync(join(runsDir, 'leader', 'PLAN-LOG.md'),
      '## 2026-11-07T10:00:00Z planner pass\n\n**Reply for Mason**: got it, on it\n', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'inbox-acks');
    expect(items.map(i => i.id)).toEqual(['inbox-acks:im-new']);
    expect(items[0]!.since).toBe('2026-11-07T11:00:00.000Z');
  });

  it('a recorded ledger ack settles the entry for the shared read too', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'),
      '2026-11-07T09:00:00.000Z [src:telegram id:tg-old] first message\n', { mode: 0o600 });
    writeFileSync(join(runsDir, 'queue', 'inbox-acks.jsonl'),
      `${JSON.stringify({ entryId: 'tg-old', status: 'acked' })}\n`, { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources['inbox-acks']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = acksRead([ackRow()]);
    const bySource = await readAcks(pending, { filter: { source: 'inbox-acks' } });
    expect(bySource.items.map(i => i.id)).toEqual(['inbox-acks:tg-1']);
    const byKind = await readAcks(pending, { filter: { kind: 'inbox-ack' } });
    expect(byKind.items.map(i => i.id)).toEqual(['inbox-acks:tg-1']);
    // An owed ack names no job — --job never matches it.
    const byJob = await readAcks(pending, { filter: { job: 'job-1' } });
    expect(byJob.items.filter(i => i.source === 'inbox-acks')).toHaveLength(0);
  });
});

describe('readUnifiedInbox subagents', () => {
  const AT = '2026-11-07T10:00:00.000Z';
  type StoreRecord = SubagentStoreRead['records'][number];
  const record = (id: string, over: Partial<StoreRecord> = {}): StoreRecord => ({
    schema: 'subagent.v1', id, parent_id: 'session-123', depth: 1, tier: 'fast',
    lane: 'claude-personal', model: 'model-a',
    tools_allowed: ['read', 'search'], write_scope: ['src/'],
    max_tokens: 16000, max_cost_class: 'included',
    state: 'held', result_ref: null, created_at: AT,
    reason_codes: ['apply-inert-no-scoped-live-path'],
    task_digest: 'a'.repeat(64),
    ...over,
  });
  const store = (records: StoreRecord[], over: Record<string, unknown> = {}) =>
    ({ state: 'available' as const, records, truncated: false, unreadable: 0, ...over });
  const held = record('sa-0123456789abcdef');

  it('lists unsettled records and hides settled ones', async () => {
    const inbox = await read({
      readSubagents: () => store([
        held,
        record('sa-1111111111111111', { state: 'planned', created_at: '2026-11-07T09:00:00.000Z' }),
        record('sa-2222222222222222', { state: 'running', parent_id: 'sa-0123456789abcdef', depth: 2, lane: null, model: null, reason_codes: [] }),
        record('sa-3333333333333333', { state: 'completed', result_ref: 'run:1' }),
        record('sa-4444444444444444', { state: 'failed', result_ref: 'run:2' }),
        record('sa-5555555555555555', { state: 'refused' }),
      ]),
    });
    expect(inbox.sources.subagents).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'subagents');
    expect(items.map(i => i.id).sort()).toEqual([
      'subagents:sa-0123456789abcdef', 'subagents:sa-1111111111111111', 'subagents:sa-2222222222222222',
    ]);
    const byId = new Map(items.map(i => [i.id, i]));
    const item = byId.get('subagents:sa-0123456789abcdef')!;
    expect(item).toMatchObject({
      kind: 'subagent-plan', severity: 'warn', blocking: false,
      title: 'Subagent sa-0123456789abcdef: held',
      since: AT, expiresAt: null,
    });
    expect(item.detail).toContain('parent session-123');
    expect(item.detail).toContain('tier fast');
    expect(item.detail).toContain('claude-personal');
    expect(item.detail).toContain('model-a');
    expect(item.detail).toContain('src/');
    expect(item.detail).toContain('apply-inert-no-scoped-live-path');
    expect(item.act).toEqual(['phm subagent result sa-0123456789abcdef', 'phm subagent list --parent session-123']);
    expect(item.jobIds).toBeUndefined();
    const running = byId.get('subagents:sa-2222222222222222')!;
    expect(running.title).toBe('Subagent sa-2222222222222222: running');
    expect(running.detail).toContain('lane unrouted');
  });

  it('reports missing, degraded and unavailable honestly, never an empty pass-off', async () => {
    const missing = await read({ readSubagents: () => ({ state: 'missing' as const, records: [], truncated: false, unreadable: 0 }) });
    expect(missing.sources.subagents).toEqual({ state: 'missing', pending: 0 });

    const degraded = await read({ readSubagents: () => store([held], { unreadable: 1 }) });
    expect(degraded.sources.subagents).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'subagents')).toHaveLength(1);

    const truncated = await read({ readSubagents: () => store([held], { truncated: true }) });
    expect(truncated.sources.subagents).toEqual({ state: 'degraded', pending: 1 });

    const unavailable = await read({ readSubagents: () => ({ state: 'unavailable' as const, records: [], truncated: false, unreadable: 0 }) });
    expect(unavailable.sources.subagents).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'subagents')).toHaveLength(0);

    const throwing = await read({ readSubagents: () => { throw new Error('boom'); } });
    expect(throwing.sources.subagents).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'subagents')).toHaveLength(0);
  });

  it('reads real record files through the default store path', async () => {
    const home = join(root, 'sub-home');
    const dir = join(home, '.ashlr/subagents');
    await writeSubagentRecord(held, { home });
    await writeSubagentRecord(record('sa-9999999999999999', { state: 'completed', result_ref: 'run:9', created_at: '2026-11-07T11:00:00.000Z' }), { home });
    // A torn record file degrades the source but the valid one still lists.
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'sa-aaaaaaaaaaaaaaaa.json'), '{not json', { mode: 0o600 });
    // A non-record name is definitionally not a subagent record — ignored.
    writeFileSync(join(dir, 'notes.json'), '{}', { mode: 0o600 });
    const inbox = await read({ subagentStoreDir: dir });
    expect(inbox.sources.subagents).toEqual({ state: 'degraded', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'subagents');
    expect(items.map(i => i.id)).toEqual(['subagents:sa-0123456789abcdef']);
    expect(items[0]!.since).toBe(AT);
  });

  it('reports an absent or non-private store directory honestly', async () => {
    const absent = await read({ subagentStoreDir: join(root, 'no-such-dir') });
    expect(absent.sources.subagents).toEqual({ state: 'missing', pending: 0 });

    const file = join(root, 'store-file');
    writeFileSync(file, 'x', { mode: 0o600 });
    const notDir = await read({ subagentStoreDir: file });
    expect(notDir.sources.subagents).toEqual({ state: 'unavailable', pending: null });

    const open = join(root, 'open-store');
    mkdirSync(open, { mode: 0o777 });
    chmodSync(open, 0o777);
    const writable = await read({ subagentStoreDir: open });
    expect(writable.sources.subagents).toEqual({ state: 'unavailable', pending: null });
  });

  it('narrows under --source, --kind, --since and never joins --job', async () => {
    const pending = {
      readSubagents: () => store([held, record('sa-7777777777777777', { created_at: '2026-11-06T10:00:00.000Z' })]),
    };
    const all = await read(pending);
    expect(all.items.filter(i => i.source === 'subagents')).toHaveLength(2);
    const byKind = await read({ ...pending, filter: { kind: 'subagent-plan' } });
    expect(byKind.items.filter(i => i.source === 'subagents')).toHaveLength(2);
    const bySince = await read({ ...pending, filter: { since: Date.parse('2026-11-07T00:00:00.000Z') } });
    expect(bySince.items.filter(i => i.source === 'subagents').map(i => i.id)).toEqual(['subagents:sa-0123456789abcdef']);
    // A record's parent_id is a session label, not a provable job citation —
    // --job never matches, even when the label looks like one.
    const byJob = await read({ ...pending, filter: { job: 'session-123' } });
    expect(byJob.items.filter(i => i.source === 'subagents')).toHaveLength(0);
  });
});

describe('readUnifiedInbox agent-sessions', () => {
  const AT = '2026-11-07T10:00:00.000Z';
  const turn = (jobId: string, queueStatus: AgentSession['turns'][number]['queueStatus']) =>
    ({ turn: 1, jobId, source: 'create' as const, queuedAt: AT, queueStatus });
  const session = (id: string, over: Partial<AgentSession> = {}): AgentSession => ({
    schema: 'agent-session.v1', id, status: 'rescheduling',
    agent: { id: 'helper', version: 2 }, environmentId: 'local', queueDir: '/tmp/q',
    createdAt: AT, updatedAt: AT, turns: [turn('J1', 'BLOCKED')], skippedLines: 0,
    ...over,
  });
  const inspection = (sessions: AgentSession[], over: Partial<SessionInspection> = {}): SessionInspection =>
    ({ state: 'available', sessions, errors: [], ...over });

  it('lists rescheduling sessions and hides in-flight or settled ones', async () => {
    const inbox = await read({
      readAgentSessions: async () => inspection([
        session('sesn_1111111111111111'),
        session('sesn_2222222222222222', { status: 'running', turns: [turn('J2', 'READY')] }),
        session('sesn_3333333333333333', { status: 'idle', turns: [turn('J3', 'DONE')] }),
        session('sesn_4444444444444444', { status: 'terminated', terminatedAt: AT, turns: [turn('J4', 'DONE')] }),
      ]),
    });
    expect(inbox.sources['agent-sessions']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'agent-sessions');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'agent-sessions:sesn_1111111111111111',
      kind: 'agent-session-rescheduling', severity: 'warn', blocking: false,
      title: 'Agent session sesn_1111111111111111: rescheduling',
      since: AT, expiresAt: null, jobIds: ['J1'],
      act: ['phm sessions resume sesn_1111111111111111', 'phm sessions show sesn_1111111111111111'],
    });
    expect(items[0]!.detail).toContain('helper v2');
    expect(items[0]!.detail).toContain('turn 1 job J1 BLOCKED');
    // The blocked turn's queue job is the item's --job citation.
    const byJob = await read({
      readAgentSessions: async () => inspection([session('sesn_1111111111111111')]),
      filter: { job: 'J1' },
    });
    expect(byJob.items.filter(i => i.source === 'agent-sessions')).toHaveLength(1);
    const byOtherJob = await read({
      readAgentSessions: async () => inspection([session('sesn_1111111111111111')]),
      filter: { job: 'J9' },
    });
    expect(byOtherJob.items.filter(i => i.source === 'agent-sessions')).toHaveLength(0);
  });

  it('reports missing, degraded and unavailable honestly, never an empty pass-off', async () => {
    const missing = await read({ readAgentSessions: async () => ({ state: 'missing' as const, sessions: [], errors: [] }) });
    expect(missing.sources['agent-sessions']).toEqual({ state: 'missing', pending: 0 });

    // An unreadable session log could hide a rescheduling verdict — degraded.
    const errored = await read({
      readAgentSessions: async () => inspection([session('sesn_1111111111111111')], { errors: [{ id: 'sesn_ffffffffffffffff', error: 'torn' }] }),
    });
    expect(errored.sources['agent-sessions']).toEqual({ state: 'degraded', pending: 1 });
    expect(errored.items.filter(i => i.source === 'agent-sessions')).toHaveLength(1);

    // A session whose queue cannot be read keeps its last observed verdict
    // and says so; the unverified state degrades the source.
    const queueDown = await read({
      readAgentSessions: async () => inspection([session('sesn_1111111111111111', { queueError: 'queue.v1.json unreadable' })]),
    });
    expect(queueDown.sources['agent-sessions']).toEqual({ state: 'degraded', pending: 1 });
    const item = queueDown.items.find(i => i.source === 'agent-sessions')!;
    expect(item.detail).toContain('queue unreadable');

    const unavailable = await read({ readAgentSessions: async () => ({ state: 'unavailable' as const, sessions: [], errors: [] }) });
    expect(unavailable.sources['agent-sessions']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'agent-sessions')).toHaveLength(0);

    const throwing = await read({ readAgentSessions: async () => { throw new Error('boom'); } });
    expect(throwing.sources['agent-sessions']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'agent-sessions')).toHaveLength(0);
  });

  it('reads real session logs and live queue state through agentSessionsDir', async () => {
    const sessionsDir = join(root, 'agent-sessions');
    const queueDir = join(root, 'queue');
    const queue = new QueueStore(queueDir);
    await queue.add({ id: 'J1', status: 'READY', priority: 'P1', pool: 'claude', tier: 'work', repo: 'phantom',
      scope: 'Write the session doc', acceptance: 'Doc exists', deps: [], claims: [] });
    const { id } = await createAgentSession(
      { agentId: 'helper', agentVersion: 1, environmentId: 'local', jobId: 'J1', queueDir }, { dir: sessionsDir });

    // A running turn is in flight, not pending.
    let inbox = await read({ agentSessionsDir: sessionsDir });
    expect(inbox.sources['agent-sessions']).toEqual({ state: 'healthy', pending: 0 });

    await queue.claim('J1', 'worker');
    await queue.finish('J1', 'worker', { reason: 'flaky test' });
    inbox = await read({ agentSessionsDir: sessionsDir });
    expect(inbox.sources['agent-sessions']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'agent-sessions')!;
    expect(item).toMatchObject({ id: `agent-sessions:${id}`, kind: 'agent-session-rescheduling', jobIds: ['J1'] });

    // An external `phm queue replay` adopts the retry as the next turn —
    // the fresh fold sees running, so the item clears without any log write.
    await queue.replay({ ids: ['J1'] });
    inbox = await read({ agentSessionsDir: sessionsDir });
    expect(inbox.sources['agent-sessions']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'agent-sessions')).toHaveLength(0);
  });
});

describe('fleet forum pending work in the unified inbox', () => {
  type CommitmentPayload = Extract<ForumPayload, { kind: 'commitment' }>;
  const forumPost = (id: string, payload: ForumPayload, over: Partial<ForumPost> = {}): ForumPost => ({
    id, threadId: 't0123456789abcdef', channelId: 'goals', parentId: null,
    authorId: 'codex', authorKind: 'agent', kind: payload.kind, body: 'forum body text',
    payload, createdAt: new Date(now - 60_000).toISOString(), clientId: null,
    mentions: [], wakes: [], ...over,
  });
  const commitment = (id: string, status: CommitmentPayload['status'], over: Partial<CommitmentPayload> = {}): ForumPost =>
    forumPost(id, { kind: 'commitment', owner: 'devin', deadline: '2026-11-08', summary: `ship ${id}`, status, ...over });
  const proposal = (id: string, decision: 'open' | 'accepted' | 'declined' = 'open'): ForumPost =>
    forumPost(id, { kind: 'proposal', title: `proposal ${id}`, decision });
  const seam = (posts: ForumPost[], skipped = 0, state: 'missing' | 'available' | 'unavailable' = 'available', reviewRequests: ForumPost[] = [], mentions: ForumMentionAwaiting[] = []) =>
    ({ readForumPending: async () => ({ state, posts, reviewRequests, mentions, skipped }) });

  it('reads the real forum store through the default seam', async () => {
    const forumDir = join(root, 'forum-root');
    process.env.ASHLR_FORUM_ROOT = forumDir;
    try {
      const state = emptyState(new Date(now).toISOString());
      state.posts.push(
        commitment('p1111111111111111', 'open'),
        commitment('p2222222222222222', 'overdue', { jobId: 'JOB-1', reassignedJobId: 'FORUMAB12' }),
        commitment('p3333333333333333', 'done'),
        commitment('p4444444444444444', 'reassigned'),
        proposal('p5555555555555555'),
        proposal('p6666666666666666', 'accepted'),
        forumPost('p7777777777777777', { kind: 'note' }),
        forumPost('p8888888888888888', { kind: 'blocker', blockedOn: 'waiting on CI' }),
        // An unanswered review-request lists; a later claude post in the
        // request's own thread settles the second one, and a devin reply
        // in a different thread never settles the third.
        forumPost('p9999999999999999', { kind: 'review-request', subject: 'review the bus cut', reviewer: 'claude' }),
        forumPost('paaaaaaaaaaaaaaaa', { kind: 'review-request', subject: 'review the inbox', reviewer: 'claude' }, { threadId: 'tbbbbbbbbbbbbbbbb' }),
        forumPost('pbbbbbbbbbbbbbbbb', { kind: 'note' }, { authorId: 'claude', threadId: 'tbbbbbbbbbbbbbbbb', createdAt: new Date(now - 30_000).toISOString() }),
        forumPost('pcccccccccccccccc', { kind: 'review-request', subject: 'review the seam', reviewer: 'devin' }, { threadId: 'tffffffffffffffff' }),
        forumPost('pdddddddddddddddd', { kind: 'note' }, { authorId: 'devin', threadId: 't0123456789abcdef', createdAt: new Date(now - 30_000).toISOString() }),
        // An unanswered body-mention lists under its own kind — the stored
        // `mentions` field stays empty; the cut re-derives parseMentions,
        // and no later claude post in the thread settles it.
        forumPost('p0f0f0f0f0f0f0f0f', { kind: 'note' }, { body: '@claude sanity-check the shed plan?' }),
      );
      await writeState(forumDir, state);
      // `undefined` overrides the suite's verified-missing pin so the real
      // default reader resolves ASHLR_FORUM_ROOT like `phm forum` does.
      const inbox = await read({ readForumPending: undefined });
      expect(inbox.sources.forum).toEqual({ state: 'healthy', pending: 6 });
      const items = inbox.items.filter(i => i.source === 'forum');
      expect(items.map(i => i.id).sort()).toEqual([
        'forum-mention:p0f0f0f0f0f0f0f0f',
        'forum:p1111111111111111', 'forum:p2222222222222222', 'forum:p5555555555555555',
        'forum:p9999999999999999', 'forum:pcccccccccccccccc',
      ]);
      const open = items.find(i => i.id === 'forum:p1111111111111111')!;
      expect(open).toMatchObject({
        kind: 'forum-commitment', severity: 'info', blocking: false,
        title: 'ship p1111111111111111',
        detail: 'commitment · @devin · due 2026-11-08 · open · goals',
        since: new Date(now - 60_000).toISOString(), expiresAt: null,
        act: [
          'phm forum commitments --done --id p1111111111111111 --author devin',
          'phm forum read --thread t0123456789abcdef',
          'phm forum commitments',
        ],
      });
      const overdue = items.find(i => i.id === 'forum:p2222222222222222')!;
      expect(overdue).toMatchObject({ kind: 'forum-commitment', severity: 'warn' });
      expect(overdue.jobIds).toEqual(['FORUMAB12', 'JOB-1']);
      const prop = items.find(i => i.id === 'forum:p5555555555555555')!;
      expect(prop).toMatchObject({
        kind: 'forum-proposal', severity: 'info', blocking: false,
        title: 'proposal p5555555555555555',
        act: ['phm forum read --thread t0123456789abcdef', 'phm forum read --kind proposal'],
      });
      expect(prop.jobIds).toBeUndefined();
      expect(prop.channels).toBeUndefined();
      const review = items.find(i => i.id === 'forum:p9999999999999999')!;
      expect(review).toMatchObject({
        kind: 'forum-review-request', severity: 'warn', blocking: false,
        title: 'review the bus cut',
        detail: 'review request · @claude · awaiting reply · goals',
        since: new Date(now - 60_000).toISOString(), expiresAt: null,
        act: [
          'phm forum read --thread t0123456789abcdef',
          'phm forum read --kind review-request',
          'phm forum reply --author claude --channel goals --kind note --body "<review>" --thread t0123456789abcdef',
        ],
      });
      expect(review.jobIds).toBeUndefined();
      expect(review.channels).toBeUndefined();
      const mention = items.find(i => i.id === 'forum-mention:p0f0f0f0f0f0f0f0f')!;
      expect(mention).toMatchObject({
        kind: 'forum-mention', severity: 'warn', blocking: false,
        title: '@claude sanity-check the shed plan?',
        detail: 'mention · awaiting @claude · goals',
        since: new Date(now - 60_000).toISOString(), expiresAt: null,
        act: [
          'phm forum read --thread t0123456789abcdef',
          'phm forum reply --author claude --channel goals --kind note --body "<reply>" --thread t0123456789abcdef',
        ],
      });
      expect(mention.jobIds).toBeUndefined();
      expect(mention.channels).toBeUndefined();
      // The answered request and the cross-thread reply never list.
      expect(items.some(i => i.id === 'forum:paaaaaaaaaaaaaaaa')).toBe(false);
    } finally {
      delete process.env.ASHLR_FORUM_ROOT;
    }
  });

  it('maps commitments and proposals with deep links, job citations and filters', async () => {
    const posts = [
      commitment('p1111111111111111', 'open', { owner: 'devin', jobId: 'JOB-1' }),
      commitment('p2222222222222222', 'overdue', { owner: 'not an agent!', reassignedJobId: 'FORUMAB12' }),
      proposal('p3333333333333333'),
    ];
    const inbox = await read(seam(posts));
    expect(inbox.sources.forum).toEqual({ state: 'healthy', pending: 3 });
    const byId = new Map(inbox.items.filter(i => i.source === 'forum').map(i => [i.id, i]));
    const open = byId.get('forum:p1111111111111111')!;
    expect(open.title).toBe('ship p1111111111111111');
    expect(open.detail).toContain('@devin');
    expect(open.detail).toContain('due 2026-11-08');
    expect(open.detail).toContain('· open');
    expect(open.detail).toContain('· goals');
    expect(open.detail).toContain('· job JOB-1');
    expect(open.since).toBe(new Date(now - 60_000).toISOString());
    expect(open.expiresAt).toBeNull();
    expect(open.jobIds).toEqual(['JOB-1']);
    expect(open.act).toEqual([
      'phm forum commitments --done --id p1111111111111111 --author devin',
      'phm forum read --thread t0123456789abcdef',
      'phm forum commitments',
    ]);
    const overdue = byId.get('forum:p2222222222222222')!;
    expect(overdue).toMatchObject({ kind: 'forum-commitment', severity: 'warn' });
    expect(overdue.jobIds).toEqual(['FORUMAB12']);
    // A non-agent owner cannot author --done; the read links remain.
    expect(overdue.act).toEqual(['phm forum read --thread t0123456789abcdef', 'phm forum commitments']);
    const prop = byId.get('forum:p3333333333333333')!;
    expect(prop.title).toBe('proposal p3333333333333333');
    expect(prop.detail).toContain('decision open');
    expect(prop.detail).toContain('· goals');
    expect(prop.jobIds).toBeUndefined();
    // --job finds the commitment through its real job citation only.
    const byJob = await read({ ...seam(posts), filter: { job: 'JOB-1' } });
    expect(byJob.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum:p1111111111111111']);
    const bySource = await read({ ...seam(posts), filter: { source: 'forum' } });
    expect(bySource.items).toHaveLength(3);
    expect(bySource.items.every(i => i.source === 'forum')).toBe(true);
    const byKind = await read({ ...seam(posts), filter: { kind: 'forum-proposal' } });
    expect(byKind.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum:p3333333333333333']);
    // A forum channel id is a board section, not a bus channel — --channel never matches.
    const byChannel = await read({ ...seam(posts), filter: { channel: 'goals' } });
    expect(byChannel.items.filter(i => i.source === 'forum')).toHaveLength(0);
  });

  it('maps unanswered review-requests with deep links and the shared filters', async () => {
    const request = forumPost('p9999999999999999', { kind: 'review-request', subject: 'review the bus cut', reviewer: 'claude' });
    const inbox = await read(seam([commitment('p1111111111111111', 'open')], 0, 'available', [request]));
    expect(inbox.sources.forum).toEqual({ state: 'healthy', pending: 2 });
    const item = inbox.items.find(i => i.id === 'forum:p9999999999999999')!;
    expect(item).toMatchObject({
      kind: 'forum-review-request', severity: 'warn', blocking: false,
      title: 'review the bus cut',
      detail: 'review request · @claude · awaiting reply · goals',
      since: new Date(now - 60_000).toISOString(), expiresAt: null,
      act: [
        'phm forum read --thread t0123456789abcdef',
        'phm forum read --kind review-request',
        'phm forum reply --author claude --channel goals --kind note --body "<review>" --thread t0123456789abcdef',
      ],
    });
    expect(item.jobIds).toBeUndefined();
    expect(item.channels).toBeUndefined();
    // --kind and --source narrow to it; --job never matches — a
    // review-request carries no job citation.
    const byKind = await read({ ...seam([], 0, 'available', [request]), filter: { kind: 'forum-review-request' } });
    expect(byKind.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum:p9999999999999999']);
    const bySource = await read({ ...seam([], 0, 'available', [request]), filter: { source: 'forum' } });
    expect(bySource.items).toHaveLength(1);
    const byJob = await read({ ...seam([], 0, 'available', [request]), filter: { job: 'JOB-1' } });
    expect(byJob.items.filter(i => i.source === 'forum')).toHaveLength(0);
    // --contains searches the scrubbed subject like every other item's text.
    const byContains = await read({ ...seam([], 0, 'available', [request]), filter: { contains: 'bus cut' } });
    expect(byContains.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum:p9999999999999999']);
    // A seam-injected post of another kind cannot crash the read — the
    // item still lists under the review-request kind with unknown fields.
    const wrong = forumPost('paaaaaaaaaaaaaaaa', { kind: 'note' });
    const odd = await read(seam([], 0, 'available', [wrong]));
    const oddItem = odd.items.find(i => i.source === 'forum')!;
    expect(oddItem.kind).toBe('forum-review-request');
    expect(oddItem.title).toContain('forum review request');
    expect(oddItem.detail).toContain('@unknown');
    // A thread id no act command could carry drops the thread-bound acts.
    const badThread = forumPost('pbbbbbbbbbbbbbbbb', { kind: 'review-request', subject: 's', reviewer: 'claude' }, { threadId: 'bad thread id' });
    const odd2 = await read(seam([], 0, 'available', [badThread]));
    expect(odd2.items.find(i => i.source === 'forum')!.act).toEqual(['phm forum read --kind review-request']);
  });

  it('maps unanswered body-mentions with deep links and the shared filters', async () => {
    const mentionPost = forumPost('p9999999999999999', { kind: 'note' }, { body: '@claude can you sanity-check the shed plan? @devin too' });
    const rows = [{ post: mentionPost, awaiting: ['claude', 'devin'] }];
    const inbox = await read(seam([], 0, 'available', [], rows));
    expect(inbox.sources.forum).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'forum-mention:p9999999999999999')!;
    expect(item).toMatchObject({
      kind: 'forum-mention', severity: 'warn', blocking: false,
      title: '@claude can you sanity-check the shed plan? @devin too',
      detail: 'mention · awaiting @claude @devin · goals',
      since: new Date(now - 60_000).toISOString(), expiresAt: null,
      act: [
        'phm forum read --thread t0123456789abcdef',
        'phm forum reply --author claude --channel goals --kind note --body "<reply>" --thread t0123456789abcdef',
        'phm forum reply --author devin --channel goals --kind note --body "<reply>" --thread t0123456789abcdef',
      ],
    });
    expect(item.jobIds).toBeUndefined();
    expect(item.channels).toBeUndefined();
    // --kind, --source and --contains narrow to it; --job never matches —
    // a mention carries no job citation.
    const byKind = await read({ ...seam([], 0, 'available', [], rows), filter: { kind: 'forum-mention' } });
    expect(byKind.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum-mention:p9999999999999999']);
    const bySource = await read({ ...seam([], 0, 'available', [], rows), filter: { source: 'forum' } });
    expect(bySource.items).toHaveLength(1);
    const byJob = await read({ ...seam([], 0, 'available', [], rows), filter: { job: 'JOB-1' } });
    expect(byJob.items.filter(i => i.source === 'forum')).toHaveLength(0);
    const byContains = await read({ ...seam([], 0, 'available', [], rows), filter: { contains: 'shed plan' } });
    expect(byContains.items.filter(i => i.source === 'forum').map(i => i.id)).toEqual(['forum-mention:p9999999999999999']);
  });

  it('drops awaited agents a live wake or another forum item already covers', async () => {
    // The same post is an open devin-owned commitment AND its body mentions
    // devin and claude: devin's ask lists under the commitment kind, so the
    // mention item names only the agent no other kind covers.
    const owned = commitment('p1111111111111111', 'open', { owner: 'devin' });
    const inbox = await read(seam([owned], 0, 'available', [], [{ post: owned, awaiting: ['devin', 'claude'] }]));
    const mention = inbox.items.find(i => i.id === 'forum-mention:p1111111111111111')!;
    expect(mention.detail).toContain('awaiting @claude');
    expect(mention.detail).not.toContain('@devin');
    expect(mention.act).toEqual([
      'phm forum read --thread t0123456789abcdef',
      'phm forum reply --author claude --channel goals --kind note --body "<reply>" --thread t0123456789abcdef',
    ]);
    // When every awaited agent is already covered the row emits nothing.
    const coveredAll = await read(seam([owned], 0, 'available', [], [{ post: owned, awaiting: ['devin'] }]));
    expect(coveredAll.items.some(i => i.id === 'forum-mention:p1111111111111111')).toBe(false);
    // A live forum.mention wake already lists the ask as a bus item, so the
    // durable forum item suppresses that agent until the wake TTL lapses.
    const wakeId = postV2Body(
      { type: 'forum.mention', channelId: 'goals', threadId: 't0123456789abcdef', postId: 'p2222222222222222', excerpt: '@claude @devin ping' } as BusJsonValue,
      { from: 'forum', to: 'claude', ttl: 600_000 });
    const otherPost = forumPost('p2222222222222222', { kind: 'note' }, { body: '@claude @devin ping' });
    const suppressed = await read(seam([], 0, 'available', [], [{ post: otherPost, awaiting: ['claude', 'devin'] }]));
    expect(suppressed.items.find(i => i.id === `bus-mention:${wakeId}`)).toMatchObject({ kind: 'forum-mention', source: 'bus' });
    const durable = suppressed.items.find(i => i.id === 'forum-mention:p2222222222222222')!;
    expect(durable.detail).toContain('awaiting @devin');
    expect(durable.detail).not.toContain('@claude');
    expect(durable.act).toEqual([
      'phm forum read --thread t0123456789abcdef',
      'phm forum reply --author devin --channel goals --kind note --body "<reply>" --thread t0123456789abcdef',
    ]);
  });

  it('keeps malformed mention rows listing degraded rather than crashing', async () => {
    const weird = forumPost('p4444444444444444', { kind: 'note' }, { body: '@claude hi', threadId: 'bad thread id', createdAt: 'not a date' });
    const inbox = await read(seam([], 0, 'available', [], [{ post: weird, awaiting: ['claude', 'not an agent!', 7 as unknown as string] }]));
    const item = inbox.items.find(i => i.source === 'forum')!;
    expect(item.id).toBe('forum-mention:p4444444444444444');
    expect(item.kind).toBe('forum-mention');
    // An unparseable createdAt stays unknown, never invented.
    expect(item.since).toBeNull();
    // No thread act can form and the channel is fine but thread-bound, so
    // each awaited agent falls back to its own work digest.
    expect(item.act).toEqual(['phm agents bus work mine claude']);
    // A row whose awaited set filters to nothing emits no item at all.
    const empty = await read(seam([], 0, 'available', [], [{ post: weird, awaiting: ['not an agent!'] }]));
    expect(empty.items.filter(i => i.source === 'forum')).toHaveLength(0);
  });

  it('keeps malformed stored fields out of titles, details and act commands', async () => {
    const weird = forumPost('p4444444444444444',
      { kind: 'commitment', owner: 'devin', deadline: '2026-11-08', summary: 'line one\nline two', status: 'open' },
      { threadId: 'bad thread id', createdAt: 'not a date' });
    const inbox = await read(seam([weird]));
    const item = inbox.items.find(i => i.source === 'forum')!;
    // Stored text is scrubbed and single-lined like every other source.
    expect(item.title).toBe('line one line two');
    // An unparseable createdAt stays unknown, never invented.
    expect(item.since).toBeNull();
    // A thread id that fails the act-id shape never reaches a command.
    expect(item.act).toEqual([
      'phm forum commitments --done --id p4444444444444444 --author devin',
      'phm forum commitments',
    ]);
  });

  it('reports missing, degraded, unavailable and throwing reads honestly', async () => {
    const missing = await read(seam([], 0, 'missing'));
    expect(missing.sources.forum).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'forum')).toHaveLength(0);

    const degraded = await read(seam([commitment('p1111111111111111', 'open')], 2));
    expect(degraded.sources.forum).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'forum')).toHaveLength(1);

    const unavailable = await read(seam([], 0, 'unavailable'));
    expect(unavailable.sources.forum).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'forum')).toHaveLength(0);

    // An unavailable read that still returned posts lists them as a floor.
    const partial = await read(seam([proposal('p2222222222222222')], 0, 'unavailable'));
    expect(partial.sources.forum).toEqual({ state: 'degraded', pending: 1 });
    expect(partial.items.filter(i => i.source === 'forum')).toHaveLength(1);

    const throwing = await read({ readForumPending: async () => { throw new Error('boom'); } });
    expect(throwing.sources.forum).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'forum')).toHaveLength(0);
  });
});

describe('readUnifiedInbox context replies', () => {
  const spoolDir = () => join(busRoot, 'context-replies');
  const reply = (id: string, over: { priority?: 'P0' | 'P1' | 'P2' | 'P3'; ttl?: number; body?: BusJsonValue; from?: string; to?: string } = {}): BusEnvelope => ({
    id, from: over.from ?? 'agent:worker', to: over.to ?? 'agent:requester',
    priority: over.priority ?? 'P2', ttl: over.ttl ?? 60_000,
    body: over.body ?? { kind: 'worker-exit', taskId: `task-${id}`, inReplyTo: `req-${id}`, exitCode: 0, succeeded: true },
  });
  const spool = (envelope: BusEnvelope, preparedAt: number) => {
    const saved = savePendingContextReply(spoolDir(), {
      reply: envelope, preparedAt, workerExit: { status: 'returned', exitCode: 0 } });
    expect(saved).toBe('saved');
  };

  it('lists a spooled reply with its route, deadline and drain acts', async () => {
    const preparedAt = now - 5_000;
    spool(reply('reply-77'), preparedAt);
    const inbox = await read();
    expect(inbox.sources['context-replies']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'context-replies');
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({
      id: 'context-replies:reply-77', kind: 'context-reply', severity: 'warn', blocking: false,
      since: new Date(preparedAt).toISOString(),
      expiresAt: new Date(preparedAt + 60_000).toISOString(),
      act: ['phm fleet context-drain --json --apply', 'phm fleet context-drain --json', 'phm agents bus show req-reply-77'],
    });
    expect(item.title).toContain('context reply agent:worker → agent:requester');
    expect(item.title).toContain('worker-exit task-reply-77');
    expect(item.detail).toContain('answers req-reply-77');
    expect(item.detail).toContain(`prepared ${new Date(preparedAt).toISOString()}`);
    expect(item.detail).toContain('record reply-');
  });

  it('keeps an original P0 reply high severity', async () => {
    spool(reply('reply-p0', { priority: 'P0' }), now - 1_000);
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'context-replies:reply-p0')!;
    expect(item.severity).toBe('high');
  });

  it('lists group-addressed replies with their channel and topic fields', async () => {
    spool(reply('reply-grp', { to: 'group:ops:deploy' }), now - 1_000);
    const inbox = await read();
    const item = inbox.items.find(i => i.id === 'context-replies:reply-grp')!;
    expect(item.channels).toEqual(['ops']);
    expect(item.topics).toEqual(['deploy']);
  });

  it('counts expired and corrupt records without listing them, degraded on corrupt', async () => {
    spool(reply('reply-live'), now - 1_000);
    // TTL already elapsed at the read clock — residue no retry can deliver.
    spool(reply('reply-dead', { ttl: 1_000 }), now - 60_000);
    mkdirSync(spoolDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(spoolDir(), `reply-${'a'.repeat(32)}.json`), 'not json', { mode: 0o600 });
    const inbox = await read();
    expect(inbox.sources['context-replies']).toEqual({ state: 'degraded', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'context-replies');
    expect(items.map(i => i.id)).toEqual(['context-replies:reply-live']);
  });

  it('reports a missing spool as missing and an unsafe one as unavailable', async () => {
    const missing = await read();
    expect(missing.sources['context-replies']).toEqual({ state: 'missing', pending: 0 });
    // A non-private directory fails the same gate the census applies.
    mkdirSync(spoolDir(), { recursive: true, mode: 0o755 });
    const unsafe = await read();
    expect(unsafe.sources['context-replies']).toEqual({ state: 'unavailable', pending: null });
    expect(unsafe.items.filter(i => i.source === 'context-replies')).toHaveLength(0);
  });

  it('maps a throwing or unavailable seam to unavailable, never an empty backlog', async () => {
    const throwing = await read({ readContextReplies: () => { throw new Error('boom'); } });
    expect(throwing.sources['context-replies']).toEqual({ state: 'unavailable', pending: null });
    const unavailable = await read({ readContextReplies: () => ({
      status: 'unavailable', scanned: null, pending: null, expired: null, corrupt: null, truncated: null, entries: [] }) });
    expect(unavailable.sources['context-replies']).toEqual({ state: 'unavailable', pending: null });
    // A truncated scan is a floor: pending reports the listed items, degraded.
    const truncated = await read({ readContextReplies: () => ({
      status: 'ok', scanned: 2048, pending: 3, expired: 0, corrupt: 0, truncated: true,
      entries: [{ name: 'reply-abc.json', record: {
        reply: reply('reply-trunc'), preparedAt: now - 1_000,
        workerExit: { status: 'returned', exitCode: 0 } } }] }) });
    expect(truncated.sources['context-replies']).toEqual({ state: 'degraded', pending: 1 });
    expect(truncated.items.filter(i => i.source === 'context-replies')).toHaveLength(1);
  });
});

describe('trail claims in the unified inbox', () => {
  const view = (over: Partial<TrailClaimView>): TrailClaimView => ({
    claimKey: 'repo:example/project', owner: 'job-1', status: 'expired',
    leaseMs: 600_000, leaseUntil: now - 3_600_000, leaseRemainingMs: 0,
    heartbeatAt: now - 7_200_000, heartbeatAgeMs: 7_200_000,
    createdAt: now - 8_000_000, updatedAt: now - 7_200_000, ...over,
  });
  const seam = (claims: TrailClaimView[], over: Partial<TrailClaimsRead> = {}) =>
    ({ readTrail: () => ({ state: 'available' as const, claims, unreadable: 0, truncated: false, ...over }) });

  it('lists each expired marker once as an info trail-claim; live markers never list', async () => {
    const expired = view({ jobId: 'JOB-9', note: 'halfway done', worktree: '/tmp/wt', checkpoint: '/x/checkpoints/abc.json' });
    const live = view({ claimKey: 'repo:example/hot', owner: 'job-2', status: 'live', leaseUntil: now + 600_000 });
    const inbox = await read(seam([expired, live]));
    expect(inbox.sources.trail).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'trail');
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.id).toBe(`trail:${createHash('sha256').update('repo:example/project', 'utf8').digest('hex')}`);
    expect(item).toMatchObject({
      kind: 'trail-claim', severity: 'info', blocking: false,
      title: 'Trail claim expired · repo:example/project',
      detail: 'held by job-1 · expired 1h 0m ago · last heartbeat 2h 0m ago · job JOB-9 · checkpoint saved · worktree /tmp/wt · note halfway done',
      since: new Date(now - 3_600_000).toISOString(), expiresAt: null,
      jobIds: ['JOB-9'],
      act: [
        'phm trail resume repo:example/project',
        'phm trail claim repo:example/project --owner <agent>',
        'phm trail list --json',
      ],
    });
    expect(item.channels).toBeUndefined();
    expect(item.topics).toBeUndefined();
  });

  it('keeps the item id inside the item-id bound for a path claim key longer than it', async () => {
    const longKey = `path:example/project:${'a/'.repeat(120)}*`;
    expect(longKey.length).toBeGreaterThan(256);
    const inbox = await read(seam([view({ claimKey: longKey })]));
    const item = inbox.items.find(i => i.source === 'trail')!;
    expect(item.id).toMatch(/^trail:[a-f0-9]{64}$/);
    expect(item.title).toContain('Trail claim expired · path:example/project:');
    expect(item.act[0]).toBe(`phm trail resume ${longKey}`);
  });

  it('reads the real trail store through the trailDir seam', async () => {
    const trailRoot = join(root, 'stigmergy');
    const stale = claimTrail({ claimKey: 'repo:example/stale', owner: 'job-9', jobId: 'JOB-7', leaseMs: 1, dir: trailRoot, now: now - 60_000 });
    expect(stale.status).toBe('claimed');
    const hot = claimTrail({ claimKey: 'repo:example/hot', owner: 'job-2', dir: trailRoot, now });
    expect(hot.status).toBe('claimed');
    // `undefined` overrides the suite's verified-missing pin so the real
    // default reader resolves options.trailDir like `phm trail` does.
    const inbox = await read({ trailDir: trailRoot, readTrail: undefined });
    expect(inbox.sources.trail).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'trail')!;
    expect(item).toMatchObject({ kind: 'trail-claim', title: 'Trail claim expired · repo:example/stale', jobIds: ['JOB-7'] });
    expect(item.since).toBe(new Date(now - 60_000 + 1).toISOString());
  });

  it('maps missing, unavailable, degraded and throwing reads to honest source states', async () => {
    const missing = await read();
    expect(missing.sources.trail).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await read(seam([], { state: 'unavailable' }));
    expect(unavailable.sources.trail).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'trail')).toHaveLength(0);
    const throwing = await read({ readTrail: () => { throw new Error('boom'); } });
    expect(throwing.sources.trail).toEqual({ state: 'unavailable', pending: null });
    // Damaged markers degrade: the proven expired claims still list as a floor.
    const degraded = await read(seam([view({})], { unreadable: 2 }));
    expect(degraded.sources.trail).toEqual({ state: 'degraded', pending: 1 });
    const truncated = await read(seam([view({})], { truncated: true }));
    expect(truncated.sources.trail).toEqual({ state: 'degraded', pending: 1 });
    // An available store with only live markers is a verified zero.
    const liveOnly = await read(seam([view({ status: 'live' })]));
    expect(liveOnly.sources.trail).toEqual({ state: 'healthy', pending: 0 });
    expect(liveOnly.items.filter(i => i.source === 'trail')).toHaveLength(0);
  });

  it('honours the shared filters: source, kind, job, since, before, contains and id', async () => {
    const expired = view({ jobId: 'JOB-9', note: 'parser half done' });
    const other = view({ claimKey: 'queue:other-job', owner: 'job-3', leaseUntil: now - 7_200_000, heartbeatAt: now - 7_300_000, heartbeatAgeMs: 7_300_000 });
    const base = seam([expired, other]);
    const bySource = await read({ ...base, filter: { source: 'trail' } });
    expect(bySource.items.every(i => i.source === 'trail')).toBe(true);
    expect(bySource.items).toHaveLength(2);
    const byKind = await read({ ...base, filter: { kind: 'trail-claim' } });
    expect(byKind.items.filter(i => i.source === 'trail')).toHaveLength(2);
    const byJob = await read({ ...base, filter: { job: 'JOB-9' } });
    expect(byJob.items.filter(i => i.source === 'trail').map(i => i.title)).toEqual(['Trail claim expired · repo:example/project']);
    const byJobMiss = await read({ ...base, filter: { job: 'UNRELATED' } });
    expect(byJobMiss.items.filter(i => i.source === 'trail')).toHaveLength(0);
    // since is the leaseUntil appearance time: a 90-minute cutoff keeps the
    // 1h-expired marker and drops the 2h-expired one.
    const bySince = await read({ ...base, filter: { since: now - 5_400_000 } });
    expect(bySince.items.filter(i => i.source === 'trail').map(i => i.title)).toEqual(['Trail claim expired · repo:example/project']);
    const byBefore = await read({ ...base, filter: { before: now - 5_000_000 } });
    expect(byBefore.items.filter(i => i.source === 'trail').map(i => i.title)).toEqual(['Trail claim expired · queue:other-job']);
    const byContains = await read({ ...base, filter: { contains: 'parser half' } });
    expect(byContains.items.filter(i => i.source === 'trail').map(i => i.title)).toEqual(['Trail claim expired · repo:example/project']);
    const itemId = `trail:${createHash('sha256').update('repo:example/project', 'utf8').digest('hex')}`;
    const byId = await read({ ...base, filter: { id: itemId } });
    expect(byId.items.filter(i => i.source === 'trail').map(i => i.id)).toEqual([itemId]);
  });
});

describe('job-control requests in the unified inbox', () => {
  const row = (over: Partial<JobControlLedgerRow>): JobControlLedgerRow => ({
    requestId: 'jc-aaa111bbb222', action: 'pause', job: 'JOB-1', lane: null,
    status: 'requested', reason: null, at: '2026-11-07T10:00:00.000Z', by: 'cli', ...over,
  });
  const seam = (rows: JobControlLedgerRow[], over: Partial<JobControlSourceRead> = {}) =>
    ({ readJobControl: async () => ({ state: 'healthy' as const, rows, ...over }) });
  const ledgerPath = () => join(runsDir, 'queue', 'job-control.jsonl');
  const writeLedger = (lines: string[]) => {
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(ledgerPath(), `${lines.join('\n')}\n`);
  };

  it('lists each standing requested row once as a warn job-control-request; applied and refused rows never list', async () => {
    const pause = row({});
    const move = row({ requestId: 'jc-move000001', action: 'move', job: 'JOB-2', lane: 'codex', at: '2026-11-07T11:00:00.000Z', by: 'desktop' });
    const applied = row({ requestId: 'jc-done000001', action: 'stop', job: 'JOB-3', status: 'applied', at: '2026-11-07T09:00:00.000Z' });
    const refused = row({ requestId: 'jc-no0000001', action: 'resume', job: 'JOB-4', status: 'refused', reason: 'Job is not paused.', at: '2026-11-07T08:00:00.000Z' });
    const inbox = await read(seam([pause, move, applied, refused]));
    expect(inbox.sources['job-control']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'job-control');
    expect(items).toHaveLength(2);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get('job-control:jc-aaa111bbb222')).toMatchObject({
      kind: 'job-control-request', severity: 'warn', blocking: false,
      title: 'Job JOB-1: Pause requested — never acknowledged',
      detail: 'requested via cli — no applied/refused acknowledgement recorded',
      since: '2026-11-07T10:00:00.000Z', expiresAt: null,
      jobIds: ['JOB-1'],
      act: ['phm sessions thread JOB-1', 'phm job show JOB-1'],
    });
    expect(byId.get('job-control:jc-move000001')).toMatchObject({
      kind: 'job-control-request',
      title: 'Job JOB-2: Move to codex requested — never acknowledged',
      detail: 'requested via desktop — no applied/refused acknowledgement recorded',
      since: '2026-11-07T11:00:00.000Z',
      jobIds: ['JOB-2'],
      act: ['phm sessions thread JOB-2', 'phm job show JOB-2'],
    });
  });

  it('keeps since null when the recorded at does not parse, and unknown surface when by is absent', async () => {
    const inbox = await read(seam([row({ at: 'not a timestamp', by: null })]));
    const item = inbox.items.find(i => i.source === 'job-control')!;
    expect(item.since).toBeNull();
    expect(item.detail).toBe('requested via unknown surface — no applied/refused acknowledgement recorded');
  });

  it('reads the real ledger through the runsDir seam: request rows plus acknowledgement folds', async () => {
    writeLedger([
      JSON.stringify({ schema: 'fleet.job.control.v1', requestId: 'jc-real0000001', at: '2026-11-07T10:30:00.000Z', action: 'pause', job: 'JOB-9', lane: null, status: 'requested', by: 'cli' }),
      JSON.stringify({ schema: 'fleet.job.control.v1', requestId: 'jc-real0000002', at: '2026-11-07T10:31:00.000Z', action: 'stop', job: 'JOB-8', lane: null, status: 'requested', by: 'desktop' }),
      JSON.stringify({ schema: 'fleet.job.control.v1', requestId: 'jc-real0000002', status: 'applied', at: '2026-11-07T10:32:00.000Z' }),
      'not json at all',
    ]);
    // `undefined` overrides so the default reader resolves options.runsDir.
    const inbox = await read({ readJobControl: undefined });
    expect(inbox.sources['job-control']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'job-control');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'job-control:jc-real0000001', kind: 'job-control-request', severity: 'warn',
      title: 'Job JOB-9: Pause requested — never acknowledged',
      since: '2026-11-07T10:30:00.000Z', jobIds: ['JOB-9'],
    });
  });

  it('maps missing, unavailable and throwing reads to honest source states', async () => {
    // No queue/job-control.jsonl under the temp runsDir: verified absent.
    const missing = await read();
    expect(missing.sources['job-control']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'job-control')).toHaveLength(0);
    const unavailable = await read(seam([], { state: 'unavailable' }));
    expect(unavailable.sources['job-control']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'job-control')).toHaveLength(0);
    const throwing = await read({ readJobControl: async () => { throw new Error('boom'); } });
    expect(throwing.sources['job-control']).toEqual({ state: 'unavailable', pending: null });
    // A healthy store with only resolved requests is a verified zero.
    const resolved = await read(seam([row({ status: 'applied' })]));
    expect(resolved.sources['job-control']).toEqual({ state: 'healthy', pending: 0 });
    expect(resolved.items.filter(i => i.source === 'job-control')).toHaveLength(0);
  });

  it('honours the shared filters: source, kind, job, since and id', async () => {
    const pause = row({});
    const move = row({ requestId: 'jc-move000001', action: 'move', job: 'JOB-2', lane: 'codex', at: '2026-11-07T06:00:00.000Z' });
    const base = seam([pause, move]);
    const bySource = await read({ ...base, filter: { source: 'job-control' } });
    expect(bySource.items.every(i => i.source === 'job-control')).toBe(true);
    expect(bySource.items).toHaveLength(2);
    const byKind = await read({ ...base, filter: { kind: 'job-control-request' } });
    expect(byKind.items.filter(i => i.source === 'job-control')).toHaveLength(2);
    const byJob = await read({ ...base, filter: { job: 'JOB-2' } });
    expect(byJob.items.filter(i => i.source === 'job-control').map(i => i.id)).toEqual(['job-control:jc-move000001']);
    const byJobMiss = await read({ ...base, filter: { job: 'UNRELATED' } });
    expect(byJobMiss.items.filter(i => i.source === 'job-control')).toHaveLength(0);
    // since is the request-row appearance time: a 5-hour cutoff keeps the
    // 10:00 request and drops the 06:00 one.
    const bySince = await read({ ...base, filter: { since: now - 5 * 3_600_000 } });
    expect(bySince.items.filter(i => i.source === 'job-control').map(i => i.id)).toEqual(['job-control:jc-aaa111bbb222']);
    const byId = await read({ ...base, filter: { id: 'job-control:jc-move000001' } });
    expect(byId.items.filter(i => i.source === 'job-control').map(i => i.id)).toEqual(['job-control:jc-move000001']);
  });
});

describe('orders in the unified inbox', () => {
  const job = (over: Partial<OrderTraceJob> = {}): OrderTraceJob => ({
    id: 'RQ-SERVED', lane: 'codex', state: 'launched', url: null, ...over,
  });
  const order = (over: Partial<OrderTraceV1['orders'][number]> = {}): OrderTraceV1['orders'][number] => ({
    at: '2026-11-01 00:08', source: 'Slack', key: '11-01 00:08', jobs: [], ...over,
  });
  const trace = (orders: OrderTraceV1['orders'], sources: Partial<OrderTraceV1['sources']> = {}): OrderTraceV1 => ({
    v: 1, generatedAt: '2026-11-07T12:00:00.000Z',
    sources: { inbox: 'healthy', prompts: 'healthy', publishes: 'healthy', queue: 'healthy', ...sources },
    orders,
  });
  const seam = (t: OrderTraceV1) => ({ readOrders: async () => t });

  it('lists each uncovered order once as a warn order-uncovered; covered orders never list', async () => {
    const covered = order({ at: '2026-11-02 09:30', source: 'Phantom desktop', key: '11-02 09:30', jobs: [job()] });
    const bare = order({});
    const attributed = order({
      at: '2026-11-03 10:15', source: 'leader-network', key: '11-03 10:15',
      requestId: 'a'.repeat(64), alsoChannels: ['slack', 'desktop'],
    });
    const inbox = await read(seam(trace([covered, bare, attributed])));
    expect(inbox.sources.orders).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'orders');
    expect(items).toHaveLength(2);
    const bareItem = items.find(i => i.title.includes('2026-11-01 00:08'))!;
    expect(bareItem).toMatchObject({
      kind: 'order-uncovered', severity: 'warn', blocking: false,
      title: 'Mason order 2026-11-01 00:08 (Slack) has no serving job',
      detail: null,
      // 2026-11-01 00:08 America/New_York (still EDT) is 04:08Z.
      since: '2026-11-01T04:08:00.000Z', expiresAt: null,
      act: ['phm fleet orders --uncovered', 'phm fleet order-state'],
    });
    expect(bareItem.id).toMatch(/^orders:[0-9a-f]{16}$/);
    // An uncovered order names no job — no citation set exists to match --job.
    expect(bareItem.jobIds).toBeUndefined();
    const attrItem = items.find(i => i.title.includes('2026-11-03 10:15'))!;
    // alsoChannels lists; the 64-hex requestId is secret-shaped — the item's
    // scrubbed detail never shows it (it still feeds the item id).
    expect(attrItem.detail).toBe('also via slack, desktop');
    // 2026-11-03 10:15 America/New_York (EST, UTC-5) is 15:15Z.
    expect(attrItem.since).toBe('2026-11-03T15:15:00.000Z');
  });

  it('keeps since null when the order at does not parse — unknown stays unknown', async () => {
    const inbox = await read(seam(trace([order({ at: '2026-02-31 00:00', key: '02-31 00:00' })])));
    const item = inbox.items.find(i => i.source === 'orders')!;
    expect(item.since).toBeNull();
    expect(item.expiresAt).toBeNull();
  });

  it('maps missing, degraded and throwing reads to honest source states', async () => {
    // A verified-absent MASON-INBOX is 'missing' — no order was ever recorded.
    const missing = await read(seam(trace([], { inbox: 'missing' })));
    expect(missing.sources.orders).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'orders')).toHaveLength(0);
    // A tail-truncated or failed inbox read, or a prompt scan that could not
    // finish, degrades: pending stays a stated floor, never a complete count.
    const degradedInbox = await read(seam(trace([order({})], { inbox: 'degraded' })));
    expect(degradedInbox.sources.orders).toEqual({ state: 'degraded', pending: 1 });
    expect(degradedInbox.items.filter(i => i.source === 'orders')).toHaveLength(1);
    const degradedPrompts = await read(seam(trace([order({})], { prompts: 'degraded' })));
    expect(degradedPrompts.sources.orders).toEqual({ state: 'degraded', pending: 1 });
    // The publishes/queue legs classify covered orders' jobs — they cannot
    // change jobs.length, so they never degrade this source.
    const degradedJobs = await read(seam(trace([order({})], { publishes: 'degraded', queue: 'degraded' })));
    expect(degradedJobs.sources.orders).toEqual({ state: 'healthy', pending: 1 });
    // prompts 'missing' is a verified-empty prompt store: every order is
    // provably uncovered, not a degraded read.
    const noPrompts = await read(seam(trace([order({})], { prompts: 'missing' })));
    expect(noPrompts.sources.orders).toEqual({ state: 'healthy', pending: 1 });
    const throwing = await read({ readOrders: async () => { throw new Error('boom'); } });
    expect(throwing.sources.orders).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'orders')).toHaveLength(0);
    // A healthy trace with only covered orders is a verified zero.
    const coveredOnly = await read(seam(trace([order({ jobs: [job()] })])));
    expect(coveredOnly.sources.orders).toEqual({ state: 'healthy', pending: 0 });
    expect(coveredOnly.items.filter(i => i.source === 'orders')).toHaveLength(0);
  });

  it('reads the real order trace through the runsDir seam — prompt citation covers, the rest list', async () => {
    mkdirSync(join(runsDir, 'leader'), { recursive: true });
    writeFileSync(join(runsDir, 'leader', 'MASON-INBOX.md'),
      '## 2026-11-01 00:08 ET (Mason, Slack) PRIORITY P0\nServe this order\n' +
      '## 2026-11-02 09:30 ET (Mason, Slack) PRIORITY P0\nCovered order\n', { mode: 0o600 });
    writeFileSync(join(runsDir, 'RQ-FAKE-SERVE.prompt'), "Serves Mason's Nov 2 09:30 order.", { mode: 0o600 });
    // `undefined` overrides so the default reader resolves options.runsDir.
    const inbox = await read({ readOrders: undefined });
    expect(inbox.sources.orders).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'orders');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'order-uncovered', severity: 'warn', blocking: false,
      title: 'Mason order 2026-11-01 00:08 (Slack) has no serving job',
      since: '2026-11-01T04:08:00.000Z',
    });
  });

  it('honours the shared filters: source, kind, since and id — never job', async () => {
    const old = order({});
    const recent = order({ at: '2026-11-07 05:00', source: 'Telegram', key: '11-07 05:00' });
    const base = seam(trace([old, recent]));
    const bySource = await read({ ...base, filter: { source: 'orders' } });
    expect(bySource.items.every(i => i.source === 'orders')).toBe(true);
    expect(bySource.items).toHaveLength(2);
    const byKind = await read({ ...base, filter: { kind: 'order-uncovered' } });
    expect(byKind.items.filter(i => i.source === 'orders')).toHaveLength(2);
    // An uncovered order names no job — --job never matches it.
    const byJob = await read({ ...base, filter: { job: 'RQ-ANYTHING' } });
    expect(byJob.items.filter(i => i.source === 'orders')).toHaveLength(0);
    // since is the order's own appearance time: a 3-hour cutoff before `now`
    // (2026-11-07T12:00Z) keeps the 10:00Z order and drops the Nov-1 one.
    const bySince = await read({ ...base, filter: { since: now - 3 * 3_600_000 } });
    expect(bySince.items.filter(i => i.source === 'orders').map(i => i.title))
      .toEqual(['Mason order 2026-11-07 05:00 (Telegram) has no serving job']);
    const first = (await read(base)).items.find(i => i.source === 'orders')!;
    const byId = await read({ ...base, filter: { id: first.id } });
    expect(byId.items.filter(i => i.source === 'orders').map(i => i.id)).toEqual([first.id]);
  });

  it('lists each order merge notice still owed a channel as warn order-notice-pending; a terminally recorded key never lists', async () => {
    // orderSourceRoute parses 'slack (entry-1)' into channel slack / entryId entry-1;
    // a merged job the ledger has not recorded is a completion notice still owed.
    const merged = order({
      at: '2026-11-06 08:00', source: 'slack (entry-1)', key: '11-06 08:00',
      jobs: [job({ id: 'RQ-MERGED', state: 'merged' })],
    });
    const inbox = await read(seam(trace([merged])));
    expect(inbox.sources.orders).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'orders')!;
    expect(item).toMatchObject({
      kind: 'order-notice-pending', severity: 'warn', blocking: false,
      title: 'Order notice pending delivery — slack',
      detail: 'Merged: RQ-MERGED for your 11-06 08:00 order.',
      since: null, expiresAt: null,
      jobIds: ['RQ-MERGED'],
      act: ['phm fleet order-notices --json', 'phm fleet order-state'],
    });
    expect(item.id).toMatch(/^orders:notice-[0-9a-f]{16}$/);
    // A non-merged job and an unparseable order source raise no merge notice.
    const quiet = await read(seam(trace([
      order({ source: 'slack (entry-2)', key: 'k2', jobs: [job({ id: 'RQ-OPEN', state: 'launched' })] }),
      order({ source: 'Slack', key: 'k3', jobs: [job({ id: 'RQ-NOROUTE', state: 'merged' })] }),
    ])));
    expect(quiet.sources.orders).toEqual({ state: 'healthy', pending: 0 });
    expect(quiet.items.filter(i => i.source === 'orders')).toHaveLength(0);
    // Once the ledger records the key sent or skipped, the notice is terminal — never pending.
    mkdirSync(join(runsDir, 'queue'), { recursive: true });
    writeFileSync(join(runsDir, 'queue', 'order-notices.jsonl'),
      `${JSON.stringify({ key: 'entry-1:RQ-MERGED', status: 'sent', channel: 'slack', at: '2026-11-07T11:00:00.000Z' })}\n`, { mode: 0o600 });
    const settled = await read(seam(trace([merged])));
    expect(settled.sources.orders).toEqual({ state: 'healthy', pending: 0 });
    expect(settled.items.filter(i => i.source === 'orders')).toHaveLength(0);
  });

  it('degrades the orders source when the order-notices ledger cannot be read — pending stays a floor', async () => {
    const merged = order({
      at: '2026-11-06 08:00', source: 'slack (entry-1)', key: '11-06 08:00',
      jobs: [job({ id: 'RQ-MERGED', state: 'merged' })],
    });
    // order-notices.jsonl as a directory makes the ledger read throw (EISDIR,
    // not ENOENT) — the pending set is then a floor, never an empty list.
    mkdirSync(join(runsDir, 'queue', 'order-notices.jsonl'), { recursive: true });
    const inbox = await read(seam(trace([merged])));
    expect(inbox.sources.orders).toEqual({ state: 'degraded', pending: 1 });
    expect(inbox.items.filter(i => i.source === 'orders')).toHaveLength(1);
  });
});

describe('orchestration journal in the unified inbox', () => {
  type Receipt = OrchestrationJournalRead['receipts'][number];
  const receipt = (over: Partial<Receipt> = {}): Receipt => ({
    key: 'a'.repeat(64), job: 'JOB-1', lane: 'codex', specialist: 'parser',
    assignedAt: '2026-11-07T10:00:00.000Z', status: 'reserved', ...over,
  });
  const specialistsDir = () => join(runsDir, 'queue', 'specialists');
  const journal = (receipts: Receipt[], over: Partial<OrchestrationJournalRead> = {}): OrchestrationJournalRead =>
    ({ label: 'runs-dir', dir: specialistsDir(), state: 'healthy', receipts, ...over });
  const seam = (journals: OrchestrationJournalRead[]) =>
    ({ readOrchestration: async (): Promise<OrchestrationSourceRead> => ({ journals }) });
  const writeJournal = (value: unknown) => {
    mkdirSync(specialistsDir(), { recursive: true });
    writeFileSync(join(specialistsDir(), 'orchestration.json'), typeof value === 'string' ? value : JSON.stringify(value));
  };

  it('lists each stuck reserved receipt once as warn orchestration-reserved; in-flight reservations, fresh admits and completes never list', async () => {
    const stuck = receipt({ key: 'b'.repeat(64), job: 'JOB-9', specialist: 'writer', lane: 'docs', assignedAt: '2026-11-07T09:00:00.000Z' });
    // 30 minutes old — inside the one-hour send grace a live apply may still hold it.
    const inFlight = receipt({ key: 'c'.repeat(64), job: 'JOB-10', assignedAt: '2026-11-07T11:30:00.000Z' });
    const freshAdmit = receipt({ key: 'd'.repeat(64), job: 'JOB-11', status: 'admitted', assignedAt: '2026-11-07T11:00:00.000Z' });
    const staleAdmit = receipt({ key: 'e'.repeat(64), job: 'JOB-12', status: 'admitted', assignedAt: '2026-10-29T00:00:00.000Z' });
    const done = receipt({ key: 'f'.repeat(64), job: 'JOB-13', status: 'complete', assignedAt: '2026-11-01T00:00:00.000Z' });
    const inbox = await read(seam([journal([stuck, inFlight, freshAdmit, staleAdmit, done])]));
    expect(inbox.sources.orchestration).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'orchestration');
    expect(items.map(i => i.id).sort()).toEqual([`orchestration:reserved:${'b'.repeat(64)}`, `orchestration:stale:${'e'.repeat(64)}`]);
    expect(items.find(i => i.kind === 'orchestration-reserved')).toMatchObject({
      severity: 'warn', blocking: false,
      title: 'Orchestration send stuck reserved: writer → JOB-9',
      detail: 'lane docs — sendPeerMessage never confirmed; the specialist stays pinned busy and every apply run lists it unresolved',
      since: '2026-11-07T09:00:00.000Z', expiresAt: null,
      jobIds: ['JOB-9'],
      act: ['phm fleet orchestrate --json', 'phm comms inbox --source orchestration --json'],
    });
    expect(items.find(i => i.kind === 'orchestration-stale')).toMatchObject({
      title: 'Orchestration assignment stale admitted: parser → JOB-12',
      detail: 'lane codex — admitted over 7 days ago with no finish observation inside the outcome window; the specialist stays pinned busy',
      since: '2026-10-29T00:00:00.000Z', jobIds: ['JOB-12'],
    });
  });

  it('merges receipts by key across candidate journals — the same receipt in two files lists once', async () => {
    const shared = receipt({ key: 'a'.repeat(64) });
    const other = receipt({ key: 'c'.repeat(64), job: 'JOB-3', specialist: 'reviewer' });
    const inbox = await read(seam([
      journal([shared, receipt({ key: 'b'.repeat(64), job: 'JOB-2' })]),
      journal([shared, other], { label: 'default', dir: join(root, 'other-home', '.ashlr-runs', 'queue', 'specialists') }),
    ]));
    expect(inbox.sources.orchestration).toEqual({ state: 'healthy', pending: 3 });
    const reserved = inbox.items.filter(i => i.source === 'orchestration' && i.kind === 'orchestration-reserved');
    expect(reserved).toHaveLength(3);
    expect(reserved.filter(i => i.id === `orchestration:reserved:${'a'.repeat(64)}`)).toHaveLength(1);
  });

  it('dedupes journals by directory — one file lists once however many candidate labels reach it', async () => {
    const inbox = await read(seam([
      journal([], { label: 'runs-dir', state: 'unavailable', receipts: [] }),
      journal([], { label: 'default', state: 'unavailable', receipts: [] }),
    ]));
    expect(inbox.sources.orchestration).toEqual({ state: 'degraded', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'orchestration');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ id: 'orchestration:invalid:runs-dir', kind: 'orchestration-invalid' });
  });

  it('maps journal states honestly: all-missing is missing, any unreadable file degrades with the invalid item as floor', async () => {
    const missing = await read(seam([
      journal([], { state: 'missing', receipts: [] }),
      journal([], { label: 'default', dir: join(root, 'home', '.ashlr-runs', 'queue', 'specialists'), state: 'missing', receipts: [] }),
    ]));
    expect(missing.sources.orchestration).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'orchestration')).toHaveLength(0);

    const degraded = await read(seam([
      journal([], { state: 'unavailable', receipts: [] }),
      journal([], { label: 'default', dir: join(root, 'home', '.ashlr-runs', 'queue', 'specialists'), state: 'missing', receipts: [] }),
    ]));
    expect(degraded.sources.orchestration).toEqual({ state: 'degraded', pending: 1 });
    const item = degraded.items.find(i => i.source === 'orchestration')!;
    expect(item).toMatchObject({
      id: 'orchestration:invalid:runs-dir', kind: 'orchestration-invalid', severity: 'warn', blocking: false,
      title: 'Orchestration journal unreadable or off-schema — every apply run throws (runs-dir)',
      since: null, expiresAt: null,
      act: ['phm fleet orchestrate --json', 'phm comms inbox --source orchestration --json'],
    });
    expect(item.detail).toContain('orchestration.json');
  });

  it('maps a throwing or empty read to unavailable with pending null', async () => {
    const throwing = await read({ readOrchestration: async () => { throw new Error('boom'); } });
    expect(throwing.sources.orchestration).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'orchestration')).toHaveLength(0);
    const empty = await read({ readOrchestration: async () => ({ journals: [] }) });
    expect(empty.sources.orchestration).toEqual({ state: 'unavailable', pending: null });
  });

  it('lists a journal at the 80% capacity warn once as orchestration-capacity', async () => {
    const many = Array.from({ length: 1600 }, (_, i) => receipt({
      key: createHash('sha256').update(`orchestration-capacity-${i}`).digest('hex'),
      job: `JOB-${i}`, status: 'complete',
    }));
    const inbox = await read(seam([journal(many)]));
    expect(inbox.sources.orchestration).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'orchestration');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: 'orchestration:capacity:runs-dir', kind: 'orchestration-capacity', severity: 'warn', blocking: false,
      title: 'Orchestration journal at 1600/2000 receipts — apply runs nearing hard cap',
      since: null, expiresAt: null,
    });
  });

  it('keeps since null when assignedAt does not parse — unknown stays unknown', async () => {
    const inbox = await read(seam([journal([receipt({ assignedAt: 'not a time' })])]));
    const item = inbox.items.find(i => i.source === 'orchestration')!;
    expect(item.kind).toBe('orchestration-reserved');
    expect(item.since).toBeNull();
  });

  it('honours the shared filters: job through the receipt citation, kind through the item kind', async () => {
    const base = seam([journal([receipt({ job: 'JOB-FILTER' })])]);
    const byJob = await read({ ...base, filter: { job: 'JOB-FILTER' } });
    expect(byJob.items.filter(i => i.source === 'orchestration')).toHaveLength(1);
    const byJobMiss = await read({ ...base, filter: { job: 'OTHER' } });
    expect(byJobMiss.items.filter(i => i.source === 'orchestration')).toHaveLength(0);
    const byKind = await read({ ...base, filter: { kind: 'orchestration-reserved' } });
    expect(byKind.items.filter(i => i.source === 'orchestration')).toHaveLength(1);
    const byKindMiss = await read({ ...base, filter: { kind: 'orchestration-stale' } });
    expect(byKindMiss.items.filter(i => i.source === 'orchestration')).toHaveLength(0);
  });

  it('reads the real journal through the runsDir seam: a verified-absent store is missing, stuck receipts list', async () => {
    const absent = await read({ readOrchestration: undefined });
    expect(absent.sources.orchestration).toEqual({ state: 'missing', pending: 0 });

    writeJournal({ version: 1, receipts: [receipt({ key: 'b'.repeat(64), job: 'JOB-REAL' })] });
    const inbox = await read({ readOrchestration: undefined });
    expect(inbox.sources.orchestration).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'orchestration')!;
    expect(item).toMatchObject({
      id: `orchestration:reserved:${'b'.repeat(64)}`, kind: 'orchestration-reserved', severity: 'warn',
      jobIds: ['JOB-REAL'],
    });
  });

  it('reports a corrupt journal file as degraded with the invalid item — the same verdict the apply loop reaches', async () => {
    writeJournal('not json at all');
    const inbox = await read({ readOrchestration: undefined });
    expect(inbox.sources.orchestration).toEqual({ state: 'degraded', pending: 1 });
    const item = inbox.items.find(i => i.source === 'orchestration')!;
    expect(item).toMatchObject({ id: 'orchestration:invalid:runs-dir', kind: 'orchestration-invalid' });
  });
});

describe('fleet-live needs-you in the unified inbox', () => {
  const nyItem = (over: Partial<NeedsYouItem> & Pick<NeedsYouItem, 'id' | 'kind'>): NeedsYouItem => ({
    source: 'fleet', severity: 'warn', title: `fake fleet item ${over.id}`,
    detail: null, since: '2026-11-07T10:00:00.000Z', expiresAt: null,
    subject: { repo: null, pr: null, seatId: null, sessionId: null, engine: null },
    target: { kind: 'section', section: 'fleet', anchor: null },
    actions: [],
    ...over,
  });
  const seam = (items: NeedsYouItem[], over: Partial<FleetLiveSourceRead> = {}) =>
    ({ readFleetLive: async () => ({ state: 'healthy' as const, items, ...over }) });

  it('lists each fold item once under its own kind, severity, blocking and times', async () => {
    const hold = nyItem({ id: 'fleet:owner-hold:ashlrai/binshield', kind: 'owner-hold', severity: 'high',
      title: 'ashlrai/binshield is on owner-hold — the fleet will not touch it until you resume it',
      detail: 'Mason said hands off', since: '2026-11-07T09:00:00.000Z', expiresAt: null });
    const quarantine = nyItem({ id: 'fleet:quarantine:ashlrai/phantom', kind: 'quarantine',
      title: 'ashlrai/phantom is quarantined after a red post-merge check',
      since: '2026-11-07T09:30:00.000Z', expiresAt: '2026-11-07T21:30:00.000Z' });
    const revert = nyItem({ id: 'fleet:revert:land-1', kind: 'revert',
      title: 'A fleet merge on ashlrai/phantom was reverted (revert PR #42)', detail: 'post-merge red: typecheck',
      since: '2026-11-07T08:00:00.000Z', expiresAt: '2026-11-08T08:00:00.000Z' });
    const pr = nyItem({ id: 'fleet:owner-lane-pr:ashlrai/phantom#77', kind: 'owner-lane-pr', severity: 'info',
      title: 'Owner-lane PR #77 on ashlrai/phantom waits for your review',
      since: '2026-11-06T12:00:00.000Z', expiresAt: null });
    const inbox = await read(seam([hold, quarantine, revert, pr]));
    expect(inbox.sources['fleet-live']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'fleet-live');
    expect(items).toHaveLength(4);
    const byId = new Map(items.map(i => [i.id, i]));
    // The producer's stable <source>:<kind>:<ref> id stays verbatim under the
    // fleet-live: namespace so an agent can correlate the row with the drawer.
    expect(byId.get('fleet-live:fleet:owner-hold:ashlrai/binshield')).toMatchObject({
      kind: 'owner-hold', severity: 'high', blocking: true, priority: 'now',
      title: 'ashlrai/binshield is on owner-hold — the fleet will not touch it until you resume it',
      detail: 'Mason said hands off',
      since: '2026-11-07T09:00:00.000Z', expiresAt: null,
      act: ['phm comms inbox --source fleet-live --json'],
    });
    expect(byId.get('fleet-live:fleet:quarantine:ashlrai/phantom')).toMatchObject({
      kind: 'quarantine', severity: 'warn', blocking: false, priority: 'today',
      expiresAt: '2026-11-07T21:30:00.000Z',
    });
    expect(byId.get('fleet-live:fleet:revert:land-1')).toMatchObject({
      kind: 'revert', severity: 'warn', blocking: false, priority: 'today',
      detail: 'post-merge red: typecheck', expiresAt: '2026-11-08T08:00:00.000Z',
    });
    expect(byId.get('fleet-live:fleet:owner-lane-pr:ashlrai/phantom#77')).toMatchObject({
      kind: 'owner-lane-pr', severity: 'info', blocking: false, priority: 'this-week', expiresAt: null,
    });
  });

  it('skips fold kinds this source does not own and keeps unparseable times null', async () => {
    // 'grant' is a valid NeedsYouKind but not one of the fleet fold's four —
    // a seam returning it is outside this source's contract and never lists.
    const grant = nyItem({ id: 'fleet:grant:renewal-1', kind: 'grant', severity: 'high' });
    const odd = nyItem({ id: 'fleet:revert:land-2', kind: 'revert', since: 'not a timestamp', expiresAt: 'also bad' });
    const inbox = await read(seam([grant, odd]));
    expect(inbox.sources['fleet-live']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.source === 'fleet-live')!;
    expect(item.id).toBe('fleet-live:fleet:revert:land-2');
    expect(item.since).toBeNull();
    expect(item.expiresAt).toBeNull();
  });

  it('maps missing, unavailable, degraded and throwing reads to honest source states', async () => {
    const missing = await read(seam([], { state: 'missing' }));
    expect(missing.sources['fleet-live']).toEqual({ state: 'missing', pending: 0 });
    const unavailable = await read(seam([], { state: 'unavailable' }));
    expect(unavailable.sources['fleet-live']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'fleet-live')).toHaveLength(0);
    const throwing = await read({ readFleetLive: async () => { throw new Error('boom'); } });
    expect(throwing.sources['fleet-live']).toEqual({ state: 'unavailable', pending: null });
    // A degraded read still lists the proven items as a stated floor.
    const degraded = await read(seam([nyItem({ id: 'fleet:revert:land-3', kind: 'revert' })], { state: 'degraded' }));
    expect(degraded.sources['fleet-live']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'fleet-live')).toHaveLength(1);
    // A healthy fold over verified-empty stores is a real zero.
    const empty = await read(seam([]));
    expect(empty.sources['fleet-live']).toEqual({ state: 'healthy', pending: 0 });
    expect(empty.items.filter(i => i.source === 'fleet-live')).toHaveLength(0);
  });

  it('reads the real stores through the default seam: verified-empty authority state is a healthy zero', async () => {
    // `undefined` overrides so the default reader resolves listRepoHolds +
    // readLedger under the relocated HOME — no holds.json, no ledger rows.
    const inbox = await read({ readFleetLive: undefined });
    expect(inbox.sources['fleet-live']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'fleet-live')).toHaveLength(0);
  });

  it('honours the shared filters: source, kind, blocking and id', async () => {
    const hold = nyItem({ id: 'fleet:owner-hold:ashlrai/binshield', kind: 'owner-hold', severity: 'high' });
    const pr = nyItem({ id: 'fleet:owner-lane-pr:ashlrai/phantom#77', kind: 'owner-lane-pr', severity: 'info' });
    const base = seam([hold, pr]);
    const bySource = await read({ ...base, filter: { source: 'fleet-live' } });
    expect(bySource.items.every(i => i.source === 'fleet-live')).toBe(true);
    expect(bySource.items).toHaveLength(2);
    const byKind = await read({ ...base, filter: { kind: 'owner-hold' } });
    expect(byKind.items.filter(i => i.source === 'fleet-live').map(i => i.id)).toEqual(['fleet-live:fleet:owner-hold:ashlrai/binshield']);
    const byBlocking = await read({ ...base, filter: { blocking: true } });
    expect(byBlocking.items.filter(i => i.source === 'fleet-live').map(i => i.id)).toEqual(['fleet-live:fleet:owner-hold:ashlrai/binshield']);
    const byId = await read({ ...base, filter: { id: 'fleet-live:fleet:owner-lane-pr:ashlrai/phantom#77' } });
    expect(byId.items.filter(i => i.source === 'fleet-live').map(i => i.id)).toEqual(['fleet-live:fleet:owner-lane-pr:ashlrai/phantom#77']);
  });
});

describe('autofix incidents in the unified inbox', () => {
  const incident = (over: Partial<AutofixIncidentPending> = {}): AutofixIncidentPending => ({
    key: 'd_devin-flash', fixer: 'stuck-lane', file: 'INCIDENT-d_devin-flash.md',
    mtimeMs: now - 30 * 60_000, last: null, outcomes: 0, ...over,
  });
  const status = (key: string, status: IncidentStatus, reason = 'done',
    ts = new Date(now - 60_000).toISOString()): IncidentStatusLine => ({ key, status, reason, ts });
  const readIncidents = (result: AutofixIncidentsSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readAutofixIncidents: () => result, ...extra });

  it('lists each open incident once: failed outcome warns, retryable refusal warns, unrecorded informs', async () => {
    const inbox = await readIncidents({
      state: 'healthy', skipped: 0,
      incidents: [
        incident({ key: 'a_phantom_v3.30.35', fixer: 'release-stuck-draft', file: 'INCIDENT-a_phantom_v3.30.35.md',
          last: status('a_phantom_v3.30.35', 'failed', 'draft-push-failed'), outcomes: 3 }),
        incident({ key: 'd_devin-flash', fixer: 'stuck-lane',
          last: status('d_devin-flash', 'refused', 'lane-at-target'), outcomes: 1 }),
        incident({ key: 'e_load', fixer: 'outside-load', file: 'INCIDENT-e_load.md' }),
      ],
    });
    expect(inbox.sources['autofix-incidents']).toEqual({ state: 'healthy', pending: 3 });
    const items = inbox.items.filter(i => i.source === 'autofix-incidents');
    expect(items).toHaveLength(3);

    const failed = items.find(i => i.id === 'autofix-incidents:a_phantom_v3.30.35')!;
    expect(failed).toMatchObject({
      kind: 'autofix-incident-failed', severity: 'warn', blocking: false,
      title: 'Autofix fix failing: a_phantom_v3.30.35',
      since: new Date(now - 30 * 60_000).toISOString(), expiresAt: null,
      act: ['phm autofix --json'],
    });
    expect(failed.detail).toContain('fixer release-stuck-draft');
    expect(failed.detail).toContain('last failed/draft-push-failed');
    expect(failed.detail).toContain('3 recorded outcomes');

    const refused = items.find(i => i.id === 'autofix-incidents:d_devin-flash')!;
    expect(refused).toMatchObject({
      kind: 'autofix-incident-open', severity: 'warn',
      title: 'Autofix incident open: d_devin-flash',
    });
    expect(refused.detail).toContain('last refused/lane-at-target');
    expect(refused.detail).toContain('1 recorded outcome');

    const fresh = items.find(i => i.id === 'autofix-incidents:e_load')!;
    expect(fresh).toMatchObject({ kind: 'autofix-incident-open', severity: 'info' });
    expect(fresh.detail).toContain('no recorded outcome');
    expect(fresh.detail).toContain('0 recorded outcomes');
  });

  it('maps the read state honestly: missing is a verified zero, unavailable hides rows, degraded lists the floor', async () => {
    const missing = await readIncidents({ state: 'missing', incidents: [], skipped: 0 });
    expect(missing.sources['autofix-incidents']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'autofix-incidents')).toHaveLength(0);

    // Rows in an unavailable read are unproven — they never list.
    const unavailable = await readIncidents({ state: 'unavailable', incidents: [incident()], skipped: 0 });
    expect(unavailable.sources['autofix-incidents']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'autofix-incidents')).toHaveLength(0);

    const degraded = await readIncidents({ state: 'degraded', incidents: [incident()], skipped: 2 });
    expect(degraded.sources['autofix-incidents']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'autofix-incidents')).toHaveLength(1);

    const throwing = await read({ readAutofixIncidents: () => { throw new Error('boom'); } });
    expect(throwing.sources['autofix-incidents']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'autofix-incidents')).toHaveLength(0);
  });

  it('narrows under --source, --kind and --id like every other source', async () => {
    const result: AutofixIncidentsSourceRead = {
      state: 'healthy', skipped: 0,
      incidents: [
        incident({ key: 'a_phantom_v3.30.35', fixer: 'release-stuck-draft', file: 'INCIDENT-a_phantom_v3.30.35.md',
          last: status('a_phantom_v3.30.35', 'failed', 'draft-push-failed'), outcomes: 1 }),
        incident({ key: 'd_devin-flash' }),
      ],
    };
    const bySource = await readIncidents(result, { filter: { source: 'autofix-incidents' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'autofix-incidents')).toBe(true);
    const byKind = await readIncidents(result, { filter: { kind: 'autofix-incident-failed' } });
    expect(byKind.items.map(i => i.id)).toEqual(['autofix-incidents:a_phantom_v3.30.35']);
    expect(byKind.sources['autofix-incidents']).toEqual({ state: 'healthy', pending: 2 });
    const byId = await readIncidents(result, { filter: { id: 'autofix-incidents:d_devin-flash' } });
    expect(byId.items.map(i => i.id)).toEqual(['autofix-incidents:d_devin-flash']);
  });

  it('reads the real bus/core scan and incidents ledger through the default seam', async () => {
    // A verified-absent bus/core dir is 'missing' — no incident file was ever filed.
    const absent = await read({ readAutofixIncidents: undefined });
    expect(absent.sources['autofix-incidents']).toEqual({ state: 'missing', pending: 0 });

    const core = join(runsDir, 'bus', 'core');
    const ledgerDir = join(runsDir, 'ledger');
    mkdirSync(core, { recursive: true });
    mkdirSync(ledgerDir, { recursive: true });
    const touch = (name: string) => writeFileSync(join(core, name), '# incident\n');
    touch('INCIDENT-d_open-lane.md');
    touch('INCIDENT-b_somelabel.md');
    touch('INCIDENT-e_load.md');
    touch('INCIDENT-c_foreign.md');   // unknown prefix — the incident lane owns it, never lists
    touch('INCIDENT-bad name!.md');  // off-contract name — degraded coverage
    writeFileSync(join(ledgerDir, 'incidents.jsonl'), [
      JSON.stringify({ key: 'b_somelabel', status: 'fixed', reason: 'relaunched', ts: new Date(now - 60_000).toISOString() }),
      JSON.stringify({ key: 'd_open-lane', status: 'failed', reason: 'lane-lock-held', ts: new Date(now - 30_000).toISOString() }),
      'not json',
    ].join('\n') + '\n');

    const inbox = await read({ readAutofixIncidents: undefined });
    expect(inbox.sources['autofix-incidents']).toEqual({ state: 'degraded', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'autofix-incidents');
    expect(items.map(i => i.id).sort()).toEqual(['autofix-incidents:d_open-lane', 'autofix-incidents:e_load']);

    const failed = items.find(i => i.id === 'autofix-incidents:d_open-lane')!;
    expect(failed).toMatchObject({ kind: 'autofix-incident-failed', severity: 'warn', act: ['phm autofix --json'] });
    expect(failed.detail).toContain('fixer stuck-lane');
    expect(failed.detail).toContain('last failed/lane-lock-held');

    const fresh = items.find(i => i.id === 'autofix-incidents:e_load')!;
    expect(fresh).toMatchObject({ kind: 'autofix-incident-open', severity: 'info' });
    expect(fresh.detail).toContain('no recorded outcome');
    expect(typeof fresh.since).toBe('string');

    // A missing ledger file is a verified-empty outcome history — every
    // fixer-owned incident lists as never attempted, including the one
    // the ledger's 'fixed' row had just closed.
    rmSync(join(ledgerDir, 'incidents.jsonl'));
    const noLedger = await read({ readAutofixIncidents: undefined });
    expect(noLedger.sources['autofix-incidents']).toEqual({ state: 'degraded', pending: 3 });
    expect(noLedger.items.filter(i => i.source === 'autofix-incidents').map(i => i.id).sort())
      .toEqual(['autofix-incidents:b_somelabel', 'autofix-incidents:d_open-lane', 'autofix-incidents:e_load']);
  });
});

describe('readUnifiedInbox node pool', () => {
  const poolRow = (over: Partial<NodePoolJobRow> = {}): NodePoolJobRow => ({
    jobId: 'np-job-1', kind: 'blocked',
    fix: 'No live node in scope can take it.', enqueuedAt: now - 30 * 60_000,
    ...over,
  });
  const poolRead = (over: Partial<NodePoolSourceRead> = {}): NodePoolSourceRead => ({
    state: 'healthy', rows: [], ...over,
  });
  const readPool = (s: NodePoolSourceRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readNodePool: async () => s, ...extra });

  it('lists each unrouted class under its own kind with the router fix as detail', async () => {
    const inbox = await readPool(poolRead({ rows: [
      poolRow({ jobId: 'np-blocked', kind: 'blocked', fix: 'Every node in scope lacks cap deploy.' }),
      poolRow({ jobId: 'np-waiting', kind: 'waiting',
        fix: 'All eligible nodes are at capacity; retry on the next free slot.' }),
      poolRow({ jobId: 'np-orphan', kind: 'unscoped', fix: null }),
      // A row whose job predates enqueuedAt keeps since null — unknown stays unknown.
      poolRow({ jobId: 'np-old', kind: 'blocked', enqueuedAt: null }),
    ] }));
    expect(inbox.sources['node-pool']).toEqual({ state: 'healthy', pending: 4 });
    const items = inbox.items.filter(i => i.source === 'node-pool');
    expect(items).toHaveLength(4);

    const blocked = items.find(i => i.id === 'node-pool:blocked:np-blocked')!;
    expect(blocked).toMatchObject({
      kind: 'node-pool-blocked', severity: 'warn', blocking: false, priority: 'today',
      title: 'Node-pool job np-blocked has no node that can take it',
      since: new Date(now - 30 * 60_000).toISOString(), expiresAt: null,
      jobIds: ['np-blocked'], act: ['phm node plan', 'phm node status'],
    });
    expect(blocked.detail).toBe('Every node in scope lacks cap deploy.');

    const waiting = items.find(i => i.id === 'node-pool:waiting:np-waiting')!;
    expect(waiting).toMatchObject({
      kind: 'node-pool-waiting', severity: 'info', priority: 'this-week',
      title: 'Node-pool job np-waiting is waiting for capacity',
      since: new Date(now - 30 * 60_000).toISOString(),
      jobIds: ['np-waiting'],
    });
    expect(waiting.detail).toContain('at capacity');

    const orphan = items.find(i => i.id === 'node-pool:unscoped:np-orphan')!;
    expect(orphan).toMatchObject({
      kind: 'node-pool-unscoped', severity: 'warn', priority: 'today',
      title: 'Node-pool job np-orphan has no owner scope',
      jobIds: ['np-orphan'],
    });
    expect(orphan.detail).toContain('no owner scope');
    expect(orphan.detail).toContain('--owner');

    expect(items.find(i => i.id === 'node-pool:blocked:np-old')).toMatchObject({ since: null });
  });

  it('maps the read state honestly: missing verifies empty, unavailable hides rows', async () => {
    const missing = await readPool(poolRead({ state: 'missing', rows: [poolRow()] }));
    expect(missing.sources['node-pool']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'node-pool')).toHaveLength(0);

    const unavailable = await readPool(poolRead({ state: 'unavailable', rows: [poolRow()] }));
    expect(unavailable.sources['node-pool']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'node-pool')).toHaveLength(0);

    const throwing = await read({ readNodePool: () => { throw new Error('registry boom'); } });
    expect(throwing.sources['node-pool']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'node-pool')).toHaveLength(0);
  });

  it('narrows under --source, --kind, --id and --job like every other source', async () => {
    const pending = poolRead({ rows: [
      poolRow({ jobId: 'np-blocked' }),
      poolRow({ jobId: 'np-waiting', kind: 'waiting' }),
      poolRow({ jobId: 'np-orphan', kind: 'unscoped', fix: null }),
    ] });
    const bySource = await readPool(pending, { filter: { source: 'node-pool' } });
    expect(bySource.items).toHaveLength(3);
    expect(bySource.items.every(i => i.source === 'node-pool')).toBe(true);
    const byKind = await readPool(pending, { filter: { kind: 'node-pool-blocked' } });
    expect(byKind.items.map(i => i.id)).toEqual(['node-pool:blocked:np-blocked']);
    expect(byKind.sources['node-pool']).toEqual({ state: 'healthy', pending: 3 });
    const byId = await readPool(pending, { filter: { id: 'node-pool:unscoped:np-orphan' } });
    expect(byId.items.map(i => i.id)).toEqual(['node-pool:unscoped:np-orphan']);
    const byJob = await readPool(pending, { filter: { job: 'np-waiting' } });
    expect(byJob.items.map(i => i.id)).toEqual(['node-pool:waiting:np-waiting']);
  });

  it('reads the real registry: unrouted and unscoped jobs list, routed and completed stay out', async () => {
    const home = process.env['ASHLR_HOME'];
    expect(home).toBeTruthy();
    const nodesDir = join(home!, 'nodes');
    const state = {
      version: 'drive.nodes.v1', sequence: 10, observedAt: now, leader: null,
      nodes: [
        // One live node scoped to 'worker' that cannot serve 'deploy'.
        { nodeId: 'n1', session: 1, heartbeatAt: now - 1_000, expiresAt: now + 60_000,
          owners: ['worker'], caps: ['gh'], auth: 'ok' },
        // An offline node scoped to 'ops' proves silence is not liveness.
        { nodeId: 'n2', session: 1, heartbeatAt: now - 400_000, expiresAt: now - 100_000,
          owners: ['ops'], caps: ['deploy'], auth: 'ok' },
      ],
      jobs: [
        // requires 'deploy': the only live in-scope node lacks the cap → blocked.
        { id: 'np-secy', state: 'pending', owner: 'worker', requires: ['deploy'], enqueuedAt: now - 60_000 },
        // No requires, in scope of the live node → routed, stays out.
        { id: 'np-plain', state: 'pending', owner: 'worker', enqueuedAt: now - 30_000 },
        // Scoped to 'ops' whose only node is offline → blocked (no live node in scope).
        { id: 'np-ops', state: 'pending', owner: 'ops', enqueuedAt: now - 20_000 },
        // No owner scope: the router never assigns it → unscoped.
        { id: 'np-orphan', state: 'pending', enqueuedAt: now - 10_000 },
        // Completed work is never pending → stays out.
        { id: 'np-done', state: 'completed', owner: 'worker', result: 'ok',
          claim: { nodeId: 'n1', session: 1, jobId: 'np-done', token: 2, leaderToken: 1, expiresAt: now - 50_000 },
          enqueuedAt: now - 70_000, completedAt: now - 40_000 },
      ],
    };
    try {
      mkdirSync(nodesDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(nodesDir, 'nodes.json'), JSON.stringify(state), { mode: 0o600 });
      const inbox = await read({ readNodePool: undefined });
      expect(inbox.sources['node-pool']).toEqual({ state: 'healthy', pending: 3 });
      const items = inbox.items.filter(i => i.source === 'node-pool');
      expect(items.map(i => i.id).sort()).toEqual([
        'node-pool:blocked:np-ops', 'node-pool:blocked:np-secy', 'node-pool:unscoped:np-orphan',
      ]);
      const secy = items.find(i => i.id === 'node-pool:blocked:np-secy')!;
      expect(secy).toMatchObject({
        kind: 'node-pool-blocked', severity: 'warn',
        since: new Date(now - 60_000).toISOString(), jobIds: ['np-secy'],
      });
      expect(secy.detail).toContain('deploy');
      const orphan = items.find(i => i.id === 'node-pool:unscoped:np-orphan')!;
      expect(orphan.detail).toContain('no owner scope');
      expect(orphan.since).toBe(new Date(now - 10_000).toISOString());
    } finally {
      rmSync(nodesDir, { recursive: true, force: true });
    }
  });

  it('reads a pool mirror only inside the freshness bound; a stale snapshot is unavailable', async () => {
    const home = process.env['ASHLR_HOME'];
    expect(home).toBeTruthy();
    const poolDir = join(home!, 'node-pool');
    const state = {
      version: 'drive.nodes.v1', sequence: 10, observedAt: now, leader: null,
      nodes: [
        { nodeId: 'n1', session: 1, heartbeatAt: now - 1_000, expiresAt: now + 60_000,
          owners: ['worker'], caps: ['gh'], auth: 'ok' },
      ],
      jobs: [
        { id: 'np-secy', state: 'pending', owner: 'worker', requires: ['deploy'], enqueuedAt: now - 60_000 },
      ],
    };
    try {
      mkdirSync(poolDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(poolDir, 'config.json'), JSON.stringify({
        role: 'primary', primary: 'primary-host', backup: 'backup-host', owner: 'worker', node: 'self-node',
      }), { mode: 0o600 });
      // A mirror observed now is fresh evidence: the blocked job lists.
      writeFileSync(join(poolDir, 'primary-mirror.json'), JSON.stringify(state), { mode: 0o600 });
      const fresh = await read({ readNodePool: undefined });
      expect(fresh.sources['node-pool']).toEqual({ state: 'healthy', pending: 1 });
      expect(fresh.items.filter(i => i.source === 'node-pool').map(i => i.id))
        .toEqual(['node-pool:blocked:np-secy']);

      // The same snapshot aged past the freshness bound can no longer prove
      // which jobs still wait — unavailable, never an empty list.
      writeFileSync(join(poolDir, 'primary-mirror.json'),
        JSON.stringify({ ...state, observedAt: now - 121_000 }), { mode: 0o600 });
      const stale = await read({ readNodePool: undefined });
      expect(stale.sources['node-pool']).toEqual({ state: 'unavailable', pending: null });
      expect(stale.items.filter(i => i.source === 'node-pool')).toHaveLength(0);
    } finally {
      rmSync(poolDir, { recursive: true, force: true });
    }
  });
});

describe('web-ui inbox model vocabulary parity', () => {
  // The Verse Inbox pane, the feed badge and every other web surface parse
  // GET /api/verse/comms/inbox through readUnifiedInboxView, whose private
  // SOURCES/KINDS lists narrow each item defensively — an item whose kind
  // the list does not know is dropped silently while the response's `total`
  // still counts it, so the pane under-reports with no error anywhere.
  // leader-reply-unclaimed shipped backend-side without the model entry and
  // its items never rendered. The model keeps its own copy on purpose (the
  // web bundle must not import the backend reader), so this parity check is
  // the guard: every source and kind readUnifiedInbox can emit must survive
  // the web model's narrowing, or the next added kind fails here instead of
  // vanishing from Mason's UI.
  const response = (items: Record<string, unknown>[]) => ({
    schema: 'comms.unified-inbox.v1', generatedAt: '2026-11-09T12:00:00Z',
    total: items.length, omitted: 0, sources: {}, items,
  });
  const base = { severity: 'info', blocking: false, title: 't', since: null, expiresAt: null, act: [] };

  it('accepts every kind the unified inbox can emit', () => {
    const items = UNIFIED_INBOX_KINDS.map(kind => ({ ...base, id: `kind:${kind}`, source: 'needs-you', kind }));
    const view = readUnifiedInboxView(response(items));
    expect(view && !view.unavailable && view.items.map(i => i.id).sort())
      .toEqual(items.map(i => i.id).sort());
  });

  it('accepts every source the unified inbox can emit', () => {
    const items = UNIFIED_INBOX_SOURCES.map(source => ({ ...base, id: `source:${source}`, source, kind: 'needs-you' }));
    const view = readUnifiedInboxView(response(items));
    expect(view && !view.unavailable && view.items.map(i => i.id).sort())
      .toEqual(items.map(i => i.id).sort());
  });
});
describe('readUnifiedInbox cos deliveries', () => {
  const COS_A = `cos-${'a'.repeat(32)}`;
  const COS_B = `cos-${'b'.repeat(32)}`;
  const COS_C = `cos-${'c'.repeat(32)}`;
  const pending = (over: Partial<CosDeliveryPending> = {}): CosDeliveryPending => ({
    id: COS_A, state: 'uncertain',
    since: new Date(now - 30 * 60_000).toISOString(),
    ...over,
  });
  const cosRead = (over: Partial<CosDeliveryPendingRead> = {}): CosDeliveryPendingRead => ({
    state: 'healthy', items: [], skipped: 0, truncated: false, ...over,
  });
  const readCos = (r: CosDeliveryPendingRead, extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readCosDeliveries: () => r, ...extra });

  it('lists uncertain and orphaned claims as warns with their own kinds, stamps, job citations and acts', async () => {
    const inbox = await readCos(cosRead({
      items: [
        pending({ id: COS_A, state: 'uncertain' }),
        pending({ id: COS_B, state: 'sending', since: new Date(now - 3 * 3_600_000).toISOString() }),
      ],
    }));
    expect(inbox.sources['cos-delivery']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'cos-delivery');
    expect(items).toHaveLength(2);

    const uncertain = items.find(i => i.id === `cos-delivery:${COS_A}`)!;
    expect(uncertain).toMatchObject({
      kind: 'cos-delivery-uncertain', severity: 'warn', blocking: false,
      title: 'Chief-of-staff reply delivery uncertain',
      since: new Date(now - 30 * 60_000).toISOString(),
      expiresAt: null, jobIds: [COS_A],
    });
    expect(uncertain.detail).toContain('may or may not have reached its channel');
    expect(uncertain.act).toEqual([
      `phm fleet cos status ${COS_A} --json`,
      `phm fleet cos-reconcile ${COS_A} --delivered`,
      `phm fleet cos-reconcile ${COS_A} --retry`,
    ]);

    const orphaned = items.find(i => i.id === `cos-delivery:${COS_B}`)!;
    expect(orphaned).toMatchObject({
      kind: 'cos-delivery-orphaned', severity: 'warn', blocking: false,
      title: 'Chief-of-staff reply send claim orphaned',
      since: new Date(now - 3 * 3_600_000).toISOString(),
      jobIds: [COS_B],
    });
    expect(orphaned.detail).toContain('stale past the reconcile window');
  });

  it('reports missing and unavailable honestly and never lists seam rows under them', async () => {
    const missing = await readCos(cosRead({ state: 'missing' }));
    expect(missing.sources['cos-delivery']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'cos-delivery')).toHaveLength(0);

    const unavailable = await readCos(cosRead({ state: 'unavailable', items: [pending()] }));
    expect(unavailable.sources['cos-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'cos-delivery')).toHaveLength(0);

    const degraded = await readCos(cosRead({ state: 'degraded', items: [pending()] }));
    expect(degraded.sources['cos-delivery']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'cos-delivery')).toHaveLength(1);

    const throwing = await read({ readCosDeliveries: () => { throw new Error('cos boom'); } });
    expect(throwing.sources['cos-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'cos-delivery')).toHaveLength(0);
  });

  it('degrades a read that counted skipped files or hit its bound even when it labels itself healthy', async () => {
    const skipped = await readCos(cosRead({ state: 'healthy', skipped: 2, items: [pending()] }));
    expect(skipped.sources['cos-delivery']).toEqual({ state: 'degraded', pending: 1 });
    const truncated = await readCos(cosRead({ state: 'healthy', truncated: true, items: [pending()] }));
    expect(truncated.sources['cos-delivery']).toEqual({ state: 'degraded', pending: 1 });
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const r = cosRead({
      items: [pending({ id: COS_A, state: 'uncertain' }), pending({ id: COS_B, state: 'sending' })],
    });
    const bySource = await readCos(r, { filter: { source: 'cos-delivery' } });
    expect(bySource.items).toHaveLength(2);
    expect(bySource.items.every(i => i.source === 'cos-delivery')).toBe(true);
    const byKind = await readCos(r, { filter: { kind: 'cos-delivery-orphaned' } });
    expect(byKind.items.map(i => i.id)).toEqual([`cos-delivery:${COS_B}`]);
    const byJob = await readCos(r, { filter: { job: COS_A } });
    expect(byJob.items.map(i => i.id)).toEqual([`cos-delivery:${COS_A}`]);
    const byOtherJob = await readCos(r, { filter: { job: 'job-1' } });
    expect(byOtherJob.items.filter(i => i.source === 'cos-delivery')).toHaveLength(0);
  });

  it('reads the real cos store: uncertain and stale-sending list, fresh sending and settled claims never do', async () => {
    const cosDir = join(runsDir, 'cos');
    mkdirSync(cosDir, { recursive: true, mode: 0o700 });
    const write = (name: string, state: string, ageMs: number) => {
      const path = join(cosDir, name);
      writeFileSync(path, JSON.stringify({ state }), { mode: 0o600 });
      const t = new Date(now - ageMs);
      utimesSync(path, t, t);
    };
    write(`${COS_A}.delivery.json`, 'uncertain', 30 * 60_000);
    write(`${COS_B}.delivery.json`, 'sending', 11 * 60_000);
    write(`${COS_C}.delivery.json`, 'sending', 5 * 60_000); // inside the window — in flight
    write(`cos-${'d'.repeat(32)}.delivery.json`, 'sent', 3_600_000);
    write(`cos-${'e'.repeat(32)}.delivery.json`, 'declined', 3_600_000);
    // A retired claim and a draft are not delivery claims.
    writeFileSync(join(cosDir, `${COS_A}.delivery.123.reconciled.json`), '{"state":"uncertain"}', { mode: 0o600 });
    writeFileSync(join(cosDir, `${COS_A}.json`), '{"id":"x"}', { mode: 0o600 });
    writeFileSync(join(cosDir, 'reconcile.jsonl'), '{"at":"x"}\n', { mode: 0o600 });

    const inbox = await read();
    expect(inbox.sources['cos-delivery']).toEqual({ state: 'healthy', pending: 2 });
    const items = inbox.items.filter(i => i.source === 'cos-delivery');
    expect(items.map(i => i.id).sort()).toEqual([`cos-delivery:${COS_A}`, `cos-delivery:${COS_B}`].sort());
    expect(items.find(i => i.id === `cos-delivery:${COS_A}`)!.kind).toBe('cos-delivery-uncertain');
    expect(items.find(i => i.id === `cos-delivery:${COS_B}`)!.kind).toBe('cos-delivery-orphaned');
    expect(items.find(i => i.id === `cos-delivery:${COS_B}`)!.since).toBe(new Date(now - 11 * 60_000).toISOString());
  });

  it('degrades on a damaged delivery file and reports missing/unavailable store states', async () => {
    // Missing: no cos dir at all.
    const missing = await read();
    expect(missing.sources['cos-delivery']).toEqual({ state: 'missing', pending: 0 });

    const cosDir = join(runsDir, 'cos');
    mkdirSync(cosDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cosDir, `${COS_A}.delivery.json`), 'not json at all\n', { mode: 0o600 });
    writeFileSync(join(cosDir, `${COS_B}.delivery.json`), '{"state":"bogus"}', { mode: 0o600 });
    writeFileSync(join(cosDir, `${COS_C}.delivery.json`), '{"state":"uncertain"}', { mode: 0o600 });
    const degraded = await read();
    expect(degraded.sources['cos-delivery']).toEqual({ state: 'degraded', pending: 1 });
    expect(degraded.items.filter(i => i.source === 'cos-delivery').map(i => i.id)).toEqual([`cos-delivery:${COS_C}`]);

    // Unavailable: the cos path is a regular file, not a directory.
    rmSync(cosDir, { recursive: true });
    writeFileSync(cosDir, 'x', { mode: 0o600 });
    const unavailable = await read();
    expect(unavailable.sources['cos-delivery']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'cos-delivery')).toHaveLength(0);
  });
});

describe('readUnifiedInbox cos intake', () => {
  const ID_A = `cos-${'a'.repeat(32)}`;
  const ID_B = `cos-${'b'.repeat(32)}`;
  const ID_C = `cos-${'c'.repeat(32)}`;
  const ID_D = `cos-${'d'.repeat(32)}`;
  const route = JSON.stringify({ kind: 'cos-intake', origin: { channel: 'cli', senderId: 'owner' } });
  const job = (id: string, status: string, over: Record<string, unknown> = {}) => ({
    id, status, acceptance: route, deps: [], claims: [], ...over,
  });
  const writeQueue = (jobs: unknown[], doc: Record<string, unknown> = { schema: 'queue.v1' }) => {
    const dir = join(runsDir, 'queue');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'queue.v1.json'), JSON.stringify({ ...doc, jobs }), { mode: 0o600 });
  };
  const items = (inbox: UnifiedInbox) => inbox.items.filter(i => i.source === 'cos-intake');

  it('lists unsettled cos jobs under their own kinds; settled, non-cos and covered BLOCKED rows never list', async () => {
    const claimedAt = new Date(now - 60_000).toISOString();
    const finishedAt = new Date(now - 30_000).toISOString();
    writeQueue([
      job(ID_A, 'READY'),
      job(ID_B, 'CLAIMED', { claims: [{ owner: 'worker-1', claimedAt }] }),
      job(ID_C, 'BLOCKED', { claims: [{ owner: 'w', claimedAt, finishedAt }], blockedReason: 'pass failed' }),
      job(ID_D, 'HOLD'),
      job(`cos-${'e'.repeat(32)}`, 'DONE'),
      job('RQ-OTHER-1', 'READY', { acceptance: 'plain text' }),
      // BLOCKED root carried forward by a live replay: only the replay lists.
      job(`cos-${'f'.repeat(32)}`, 'BLOCKED'),
      job(`cos-${'f'.repeat(32)}.replay.1`, 'READY', { replayOf: `cos-${'f'.repeat(32)}`, replayedAt: finishedAt }),
    ]);
    const inbox = await read();
    expect(inbox.sources['cos-intake']).toEqual({ state: 'healthy', pending: 5 });
    const byId = new Map(items(inbox).map(i => [i.id, i]));
    expect([...byId.keys()].sort()).toEqual([
      `cos-intake:${ID_A}`, `cos-intake:${ID_B}`, `cos-intake:${ID_C}`, `cos-intake:${ID_D}`,
      `cos-intake:cos-${'f'.repeat(32)}.replay.1`,
    ].sort());
    expect(byId.get(`cos-intake:${ID_A}`)).toMatchObject({
      kind: 'cos-intake-waiting', severity: 'warn', blocking: false, since: null, expiresAt: null, jobIds: [ID_A],
    });
    expect(byId.get(`cos-intake:${ID_B}`)).toMatchObject({ kind: 'cos-intake-claimed', since: claimedAt });
    expect(byId.get(`cos-intake:${ID_B}`)!.detail).toContain('worker-1');
    expect(byId.get(`cos-intake:${ID_C}`)).toMatchObject({ kind: 'cos-intake-blocked', since: finishedAt });
    expect(byId.get(`cos-intake:${ID_C}`)!.detail).toContain('pass failed');
    expect(byId.get(`cos-intake:${ID_D}`)).toMatchObject({ kind: 'cos-intake-held', severity: 'info' });
    const replay = byId.get(`cos-intake:cos-${'f'.repeat(32)}.replay.1`)!;
    expect(replay.jobIds).toContain(`cos-${'f'.repeat(32)}`);
    expect(replay.act[0]).toBe(`phm fleet cos status cos-${'f'.repeat(32)} --json`);
  });

  it('reports missing, unavailable and degraded real-store states', async () => {
    const missing = await read();
    expect(missing.sources['cos-intake']).toEqual({ state: 'missing', pending: 0 });

    writeQueue([], { schema: 'queue.v0' });
    const offContract = await read();
    expect(offContract.sources['cos-intake']).toEqual({ state: 'unavailable', pending: null });
    expect(items(offContract)).toHaveLength(0);

    writeQueue([job(ID_A, 'READY'), { id: 'x' }, job(`cos-${'9'.repeat(32)}.replay.1`, 'READY', { replayOf: 'gone' })]);
    const degraded = await read();
    expect(degraded.sources['cos-intake']).toEqual({ state: 'degraded', pending: 1 });
    expect(items(degraded).map(i => i.id)).toEqual([`cos-intake:${ID_A}`]);
  });

  it('maps the seam: throw is unavailable, skipped rows degrade, and the source and kind filters apply', async () => {
    const ok: CosIntakePendingRead = { state: 'healthy', skipped: 0, items: [{
      id: ID_A, rootId: ID_A, status: 'READY', channel: 'cli', claimOwner: null, claimedAt: null,
      finishedAt: null, blockedReason: null, replayOf: null, since: null, unfinishedDeps: 2,
    }] };
    const throwing = await read({ readCosIntakes: () => { throw new Error('boom'); } });
    expect(throwing.sources['cos-intake']).toEqual({ state: 'unavailable', pending: null });
    const skipped = await read({ readCosIntakes: () => ({ ...ok, skipped: 1 }) });
    expect(skipped.sources['cos-intake']).toEqual({ state: 'degraded', pending: 1 });
    const filtered = await read({ readCosIntakes: () => ok, filter: { kind: 'cos-intake-waiting' } });
    expect(items(filtered).map(i => i.id)).toEqual([`cos-intake:${ID_A}`]);
    expect(items(filtered)[0]!.detail).toContain('2 deps unfinished');
  });
});

describe('readUnifiedInbox bus mirror', () => {
  const lagOk = (over: Partial<Extract<BusMirrorLagRead, { status: 'ok' }>> = {}): BusMirrorLagRead => ({
    status: 'ok', pending: 0, stale: 0, cursor: 'present', cursorAt: null,
    omitted: 0, windowed: false, pendingSince: null, jobs: [], newest: null,
    ...over,
  });
  const mirrorRead = (lag: BusMirrorLagRead | (() => Promise<BusMirrorLagRead>)) =>
    typeof lag === 'function' ? lag : async () => lag;

  it('lists one warn item when pending events prove stale, citing jobs and the debt start', async () => {
    const inbox = await read({ readBusMirrorLag: mirrorRead(lagOk({
      pending: 3, stale: 2, cursor: 'present', cursorAt: '2026-11-07 11:00:00',
      pendingSince: '2026-11-07T10:00:00.000Z',
      jobs: ['RQ-PHX-A1'],
      newest: { kind: 'launch', at: '2026-11-07T11:30:00.000Z', text: 'RQ-PHX-A1 phantom claude frontier' },
    })) });
    expect(inbox.sources['bus-mirror']).toEqual({ state: 'healthy', pending: 1 });
    const item = inbox.items.find(i => i.id === 'bus-mirror:lag')!;
    expect(item).toMatchObject({
      source: 'bus-mirror', kind: 'bus-mirror-lag', severity: 'warn', blocking: false,
      since: '2026-11-07T10:00:00.000Z', expiresAt: null, jobIds: ['RQ-PHX-A1'],
    });
    expect(item.title).toContain('2 fleet events');
    expect(item.detail).toContain('3 pending mirror work');
    expect(item.detail).toContain('cursor at 2026-11-07 11:00:00');
    expect(item.detail).toContain('launch "RQ-PHX-A1 phantom claude frontier"');
    expect(item.act).toEqual(['phm agents bus status --json', 'phm comms inbox --source bus-mirror --json']);
  });

  it('lists nothing while pending events are still inside the tick — a pass mid-flight is not pending work', async () => {
    const inbox = await read({ readBusMirrorLag: mirrorRead(lagOk({ pending: 4, stale: 0 })) });
    expect(inbox.sources['bus-mirror']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'bus-mirror')).toHaveLength(0);
  });

  it('reports missing, unavailable and a throwing seam honestly while other sources list', async () => {
    const missing = await read({ readBusMirrorLag: mirrorRead({ status: 'missing' }) });
    expect(missing.sources['bus-mirror']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'bus-mirror')).toHaveLength(0);

    const unavailable = await read({ readBusMirrorLag: mirrorRead({ status: 'unavailable' }) });
    expect(unavailable.sources['bus-mirror']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'bus-mirror')).toHaveLength(0);

    const throwing = await read({ readBusMirrorLag: async () => { throw new Error('boom'); } });
    expect(throwing.sources['bus-mirror']).toEqual({ state: 'unavailable', pending: null });
    expect(throwing.items.filter(i => i.source === 'bus-mirror')).toHaveLength(0);
    // The rest of the inbox still reports its own stores.
    expect(throwing.sources['needs-you']).toBeDefined();
    expect(throwing.sources['bus']).toBeDefined();
  });

  it('degrades when the mirror boundary or feed coverage is unproven', async () => {
    const unreadable = await read({ readBusMirrorLag: mirrorRead(lagOk({ pending: 2, stale: 1, cursor: 'unreadable' })) });
    expect(unreadable.sources['bus-mirror']).toEqual({ state: 'degraded', pending: 1 });
    expect(unreadable.items.find(i => i.id === 'bus-mirror:lag')!.detail).toContain('cursor unreadable');

    // An unreadable cursor degrades even with nothing stale: the
    // "already mirrored" boundary is unproven either way.
    const quiet = await read({ readBusMirrorLag: mirrorRead(lagOk({ pending: 3, stale: 0, cursor: 'unreadable' })) });
    expect(quiet.sources['bus-mirror']).toEqual({ state: 'degraded', pending: 0 });

    const partial = await read({ readBusMirrorLag: mirrorRead(lagOk({
      pending: 2, stale: 1, omitted: 5, windowed: true,
      newest: { kind: 'incident', at: null, text: 'INCIDENT lane down' },
    })) });
    expect(partial.sources['bus-mirror']).toEqual({ state: 'degraded', pending: 1 });
    const detail = partial.items.find(i => i.id === 'bus-mirror:lag')!.detail!;
    expect(detail).toContain('5 parsed events beyond the shown page');
    expect(detail).toContain('events file windowed');

    // Partial coverage with nothing stale pending stays healthy: the
    // floor caveat only matters when a count is being reported.
    const covered = await read({ readBusMirrorLag: mirrorRead(lagOk({ pending: 2, stale: 0, omitted: 5 })) });
    expect(covered.sources['bus-mirror']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('narrows under --source, --kind and --job like every other source', async () => {
    const lag = lagOk({
      pending: 3, stale: 2, jobs: ['RQ-PHX-A1'],
      newest: { kind: 'launch', at: null, text: 'RQ-PHX-A1 phantom claude frontier' },
    });
    const pending = mirrorRead(lag);
    const bySource = await read({ readBusMirrorLag: pending, filter: { source: 'bus-mirror' } });
    expect(bySource.items.map(i => i.id)).toEqual(['bus-mirror:lag']);
    const byKind = await read({ readBusMirrorLag: pending, filter: { kind: 'bus-mirror-lag' } });
    expect(byKind.items.map(i => i.id)).toEqual(['bus-mirror:lag']);
    // The per-source report stays unfiltered under a narrowing filter.
    expect(byKind.sources['bus-mirror']).toEqual({ state: 'healthy', pending: 1 });
    const byJob = await read({ readBusMirrorLag: pending, filter: { job: 'RQ-PHX-A1' } });
    expect(byJob.items.map(i => i.id)).toEqual(['bus-mirror:lag']);
    const miss = await read({ readBusMirrorLag: pending, filter: { job: 'RQ-PHX-OTHER' } });
    expect(miss.items.filter(i => i.source === 'bus-mirror')).toHaveLength(0);
  });
});
describe('readUnifiedInbox work claims', () => {
  const claimRow = (over: Partial<BusWorkClaimView> = {}): BusWorkClaimView => ({
    id: 'env-1', cursor: 4, receivedAt: now - 3_600_000,
    owner: 'agent:worker', leaseUntil: now - 60_000, completedAt: null,
    ...over,
  });
  const readClaims = (claims: BusWorkClaimView[], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readClaims: () => ({ source: 'available' as const, claims }), ...extra });

  it('lists each expired-unsettled journal row as a warn and skips live or settled ones', async () => {
    const inbox = await readClaims([
      claimRow({ id: 'env-expired', owner: 'agent:dropped' }),
      claimRow({ id: 'env-live', leaseUntil: now + 60_000 }),
      claimRow({ id: 'env-done', completedAt: now - 120_000, leaseUntil: now - 60_000 }),
    ]);
    expect(inbox.sources['work-claims']).toEqual({ state: 'healthy', pending: 1 });
    const items = inbox.items.filter(i => i.source === 'work-claims');
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item).toMatchObject({
      id: `work-claims:expired:env-expired:4:${now - 3_600_000}`,
      kind: 'work-claim-expired', severity: 'warn', blocking: false,
      title: 'Work claim expired unsettled · env-expired',
      since: new Date(now - 60_000).toISOString(), expiresAt: null,
    });
    expect(item.detail).toContain('agent:dropped');
    expect(item.detail).toContain('cursor 4');
    expect(item.detail).toContain('lease ended');
    expect(item.act).toEqual(['phm agents bus work claims --state expired --json', 'phm agents bus show env-expired']);
    // A journal row provably names no job — --job never matches it.
    expect(item.jobIds).toBeUndefined();
  });

  it('reports missing and unavailable journals honestly — never an empty list passed off as fact', async () => {
    const missing = await read({ readClaims: () => ({ source: 'missing' as const, claims: [] }) });
    expect(missing.sources['work-claims']).toEqual({ state: 'missing', pending: 0 });
    expect(missing.items.filter(i => i.source === 'work-claims')).toHaveLength(0);

    const unavailable = await read({ readClaims: () => ({ source: 'unavailable' as const, claims: [] }) });
    expect(unavailable.sources['work-claims']).toEqual({ state: 'unavailable', pending: null });
    expect(unavailable.items.filter(i => i.source === 'work-claims')).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    const pending = [claimRow({ id: 'env-a' }), claimRow({ id: 'env-b', cursor: 9 })];
    const bySource = await readClaims(pending, { filter: { source: 'work-claims' } });
    expect(bySource.items.filter(i => i.source === 'work-claims')).toHaveLength(2);
    const byKind = await readClaims(pending, { filter: { kind: 'work-claim-expired' } });
    expect(byKind.items.filter(i => i.source === 'work-claims')).toHaveLength(2);
    expect(byKind.sources['work-claims']).toEqual({ state: 'healthy', pending: 2 });
    const otherKind = await readClaims(pending, { filter: { kind: 'claim-drift-bus' } });
    expect(otherKind.items.filter(i => i.source === 'work-claims')).toHaveLength(0);
  });

  it('reads the real journal: a claim whose lease lapses unsettled lists once the envelope could still be live', async () => {
    postWork('env-real');
    claim('env-real');
    // The claim leased until now + 600_000; reading past it with the
    // envelope's 48h TTL still live is exactly the expired-unsettled row.
    const inbox = await read({ now: () => now + 700_000 });
    const items = inbox.items.filter(i => i.source === 'work-claims');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'work-claim-expired', severity: 'warn', blocking: false,
      title: 'Work claim expired unsettled · env-real',
      since: new Date(now + 600_000).toISOString(), expiresAt: null,
    });
    expect(items[0]!.detail).toContain('worker');
    // The same envelope still lists as claimable bus work — the two
    // sources answer different questions and never dedupe each other.
    expect(inbox.items.some(i => i.source === 'bus' && i.id.includes('env-real'))).toBe(true);
  });
});

describe('readUnifiedInbox leader office', () => {
  type OfficeRead = NonNullable<UnifiedInboxOptions['readLeaderOffice']>;
  const officeAssignment = (over: Partial<LeaderAssignment> = {}): LeaderAssignment => ({
    rq: 'RQ-TEST-1', owner: 'engineering', lane: 'work', due: '2026-11-10',
    status: 'assigned', outcome: null, summary: 'fix the flaky test',
    updatedAt: '2026-11-07T10:00:00.000Z', ...over,
  });
  const officeOk = (assignments: LeaderAssignment[]): OfficeRead => () => ({ status: 'ok', assignments });
  const readOffice = (readLeaderOffice: UnifiedInboxOptions['readLeaderOffice'], extra: Partial<UnifiedInboxOptions> = {}) =>
    read({ readLeaderOffice, ...extra });

  it('lists every open status under its kind, severity and blocking verdict', async () => {
    const inbox = await readOffice(officeOk([
      officeAssignment({ rq: 'RQ-ESC-1', status: 'escalated', owner: 'leader', lane: 'frontier', summary: 'secrets/keys', due: null }),
      officeAssignment({ rq: 'RQ-NEW-1', status: 'assigned' }),
      officeAssignment({ rq: 'RQ-NEW-2', status: 'in_progress' }),
      officeAssignment({ rq: 'RQ-BLK-1', status: 'blocked' }),
      officeAssignment({ rq: 'RQ-PRP-1', status: 'proposed' }),
    ]));
    expect(inbox.sources['leader-office']).toEqual({ state: 'healthy', pending: 5 });
    const esc = inbox.items.find(i => i.id === 'leader-office:RQ-ESC-1')!;
    expect(esc).toMatchObject({
      source: 'leader-office', kind: 'leader-office-escalated', severity: 'warn', blocking: true,
      title: 'Leader escalation RQ-ESC-1', since: '2026-11-07T10:00:00.000Z', expiresAt: null,
      jobIds: ['RQ-ESC-1'], act: ['phm leader status --json'],
    });
    expect(esc.detail).toContain('needs the owner');
    expect(esc.detail).toContain('secrets/keys');
    const open = inbox.items.filter(i => i.kind === 'leader-office-open');
    expect(open.map(i => i.id).sort()).toEqual(
      ['leader-office:RQ-BLK-1', 'leader-office:RQ-NEW-1', 'leader-office:RQ-NEW-2', 'leader-office:RQ-PRP-1'].sort());
    for (const item of open) expect(item.blocking).toBe(false);
    // blocked and proposed wait on a claim conflict or a standing grant —
    // warn; assigned and in_progress are tracked work the router admitted —
    // info.
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-BLK-1')).toMatchObject({ severity: 'warn' });
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-PRP-1')).toMatchObject({ severity: 'warn' });
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-NEW-1')).toMatchObject({ severity: 'info' });
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-NEW-2')).toMatchObject({ severity: 'info' });
  });

  it('carries owner, lane, due and summary in an open item detail and the assign deep link', async () => {
    const inbox = await readOffice(officeOk([officeAssignment()]));
    const item = inbox.items.find(i => i.id === 'leader-office:RQ-TEST-1')!;
    expect(item).toMatchObject({
      kind: 'leader-office-open', title: 'Leader assignment RQ-TEST-1 (assigned)',
      detail: 'owner engineering · lane work · due 2026-11-10 — fix the flaky test',
      act: ['phm leader status --json',
        'phm leader assign --rq RQ-TEST-1 --owner engineering --summary "<work summary>" --status <status> --json'],
    });
  });

  it('keeps since honest — a recorded updatedAt lists, an unparseable one stays null', async () => {
    const inbox = await readOffice(officeOk([
      officeAssignment({ rq: 'RQ-DATED-1' }),
      officeAssignment({ rq: 'RQ-DATED-2', updatedAt: 'not-a-date' }),
    ]));
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-DATED-1')!.since).toBe('2026-11-07T10:00:00.000Z');
    expect(inbox.items.find(i => i.id === 'leader-office:RQ-DATED-2')!.since).toBeNull();
  });

  it('lists a row without an rq under a positional label and no job citation', async () => {
    const inbox = await readOffice(officeOk([officeAssignment({ rq: '' })]));
    const item = inbox.items.find(i => i.source === 'leader-office')!;
    expect(item.id).toBe('leader-office:row-1');
    expect(item.title).toBe('Leader assignment row-1 (assigned)');
    expect(item.jobIds).toBeUndefined();
    // Without an rq the assign deep link cannot form — only the status read stays.
    expect(item.act).toEqual(['phm leader status --json']);
  });

  it('reports a verified-absent office file missing and a real zero pending', async () => {
    const inbox = await readOffice(() => ({ status: 'missing' }));
    expect(inbox.sources['leader-office']).toEqual({ state: 'missing', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'leader-office')).toHaveLength(0);
  });

  it('reports an unreadable or invalid office file unavailable — never an empty office', async () => {
    const inbox = await readOffice(() => ({ status: 'unavailable' }));
    expect(inbox.sources['leader-office']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'leader-office')).toHaveLength(0);
  });

  it('keeps a readable office with no open assignments healthy at a real zero', async () => {
    const inbox = await readOffice(officeOk([]));
    expect(inbox.sources['leader-office']).toEqual({ state: 'healthy', pending: 0 });
    expect(inbox.items.filter(i => i.source === 'leader-office')).toHaveLength(0);
  });

  it('degrades to unavailable when the read throws', async () => {
    const inbox = await read({ readLeaderOffice: () => { throw new Error('office boom'); } });
    expect(inbox.sources['leader-office']).toEqual({ state: 'unavailable', pending: null });
    expect(inbox.items.filter(i => i.source === 'leader-office')).toHaveLength(0);
  });

  it('narrows under --source, --kind, --job and --blocking like every other source', async () => {
    const assignments = [
      officeAssignment({ rq: 'RQ-ESC-1', status: 'escalated', owner: 'leader', lane: 'frontier', summary: 'secrets/keys', due: null }),
      officeAssignment({ rq: 'RQ-NEW-1', status: 'assigned' }),
      officeAssignment({ rq: 'RQ-NEW-2', status: 'blocked' }),
    ];
    const bySource = await readOffice(officeOk(assignments), { filter: { source: 'leader-office' } });
    expect(bySource.items).toHaveLength(3);
    expect(bySource.items.every(i => i.source === 'leader-office')).toBe(true);
    expect(bySource.sources['leader-office']).toEqual({ state: 'healthy', pending: 3 });
    const byKind = await readOffice(officeOk(assignments), { filter: { kind: 'leader-office-escalated' } });
    expect(byKind.items.map(i => i.id)).toEqual(['leader-office:RQ-ESC-1']);
    const byJob = await readOffice(officeOk(assignments), { filter: { job: 'RQ-NEW-1' } });
    expect(byJob.items.filter(i => i.source === 'leader-office').map(i => i.id)).toEqual(['leader-office:RQ-NEW-1']);
    const byBlocking = await readOffice(officeOk(assignments), { filter: { blocking: true } });
    expect(byBlocking.items.filter(i => i.source === 'leader-office').map(i => i.id)).toEqual(['leader-office:RQ-ESC-1']);
  });
});

describe('readUnifiedInbox store capacity', () => {
  /** Write a valid v2 inbox snapshot whose rows carry `pad` bytes of note text
   * each — the same direct-write trick as postWorkSnapshot, sized to reach the
   * ordinary post bound without thousands of appends. `expired` backdates every
   * row past its TTL so the live-set measure must exclude them. */
  const capacitySnapshot = (count: number, pad: number, opts: { expired?: boolean } = {}) => {
    mkdirSync(join(busRoot, 'bus-inbox'), { recursive: true, mode: 0o700 });
    const rows = Array.from({ length: count }, (_, i) => ({
      cursor: i + 1,
      receivedAt: opts.expired ? now - 100 * 86_400_000 : now,
      envelope: { id: `cap-${i}`, from: 'leader', to: 'worker', priority: 'P2',
        ttl: opts.expired ? 3_600_000 : 48 * 3_600_000,
        body: { kind: 'note', text: 'x'.repeat(pad) } },
    }));
    writeFileSync(join(busRoot, 'bus-inbox', 'messages.json'),
      JSON.stringify({ version: 2, highWater: count, rows }), { mode: 0o600 });
  };
  const capacityItems = (inbox: UnifiedInbox) => inbox.items.filter(i => i.source === 'store-capacity');
  const coordRow = (i: number, live: boolean): CoordinationView => ({
    origin: 'message', key: `coord-${i}`, owner: 'agent:x', leaseUntil: now + 60_000,
    sourceId: `src-${i}`, live, repo: null, branch: null, path: null, started: null,
  });
  const coordRead = (claims: CoordinationView[], statuses: WorkStatusView[] = []) =>
    () => ({ source: 'available' as const, claims, statuses });
  // Terminal-status rows: the registry retains every job's latest status —
  // done jobs still occupy bound rows and evict oldest-first — while an
  // open status would list each row as pending bus work and drown the
  // 200-item page this source's own items must survive.
  const statusRow = (i: number): WorkStatusView => ({
    jobId: `job-${i}`, owner: 'agent:x', provider: 'devin', repo: 'o/r',
    claimKeys: [], status: 'done', updatedAt: now - i,
  });
  /** One claim row plus the live inbox receipt it joins on — the work-claim
   * journal's stored `ttl` equals the envelope's, so a row survives the
   * mutation sweep exactly while this receipt is live. */
  const claimPair = (i: number): { claim: BusWorkClaimView; receipt: BusInboxReceipt } => {
    const receivedAt = now - i * 1_000;
    return {
      claim: { id: `m-${i}`, cursor: i + 1, receivedAt, owner: 'agent:x', leaseUntil: now + 60_000, completedAt: null },
      receipt: { cursor: i + 1, receivedAt,
        envelope: { id: `m-${i}`, from: 'leader', to: 'worker', priority: 'P2', ttl: 48 * 3_600_000, body: { kind: 'note', text: 'x' } } },
    };
  };
  const scanOf = (receipts: BusInboxReceipt[]): BusInboxScan =>
    ({ source: 'available', rows: receipts, skipped: 0, highWater: receipts.length });
  const peerReport = (liveRows: number, status: PeerLedgerReport['status'] = liveRows > 0 ? 'ok' : 'empty'): PeerLedgerReport => ({
    v: 1, authority: 'none', status, asOf: new Date(now).toISOString(), liveRows, capacity: 1_024,
    windowMs: 86_400_000, pairLimit: 8, maxHops: 8, pairs: [], origins: [],
    truncated: { pairs: false, origins: false },
  });
  const spoolOk = (pending: number, expired = 0, corrupt = 0): ContextReplySpoolListing => ({
    status: 'ok', scanned: pending + expired + corrupt, pending, expired, corrupt,
    truncated: false, entries: [],
  });
  const receiptEntries = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ hash: `h-${i}`, receipt: { at: now, key: `k-${i}` } }));
  const forumInsp = (posts: number | null, threads: number | null): ForumStoreInspection =>
    ({ source: 'available', posts, threads, channels: 0, wakes: 0 });
  /** One seat-store size read: `files` maps each file slot to a byte count,
   * 'missing' or 'unavailable'; absent slots default 'missing'. The directory
   * verdict defaults 'available' — pass `source` for the store-level reads. */
  const seatSizes = (
    files: Partial<Record<'seats' | 'states' | 'handoffs' | 'notices', number | 'missing' | 'unavailable'>> = {},
    source: SeatStoreSizes['source'] = 'available'): SeatStoreSizes => {
    const verdict = (slot: 'seats' | 'states' | 'handoffs' | 'notices'): SeatStoreFileSize => {
      const value = files[slot] ?? 'missing';
      return typeof value === 'number' ? { source: 'available', bytes: value } : { source: value };
    };
    return { source, seats: verdict('seats'), states: verdict('states'),
      handoffs: verdict('handoffs'), notices: verdict('notices') };
  };

  it('warns as the bus inbox live set crosses 80% of the ordinary post bound and goes high at it', async () => {
    // ~810KB of live receipts: past the 80% warn floor, under the ordinary bound.
    capacitySnapshot(13, 62_000);
    const warn = await read();
    const warnItem = warn.items.find(i => i.id === 'store-capacity:bus-inbox');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain(`${BUS_INBOX_ORDINARY_CAPACITY}`);
    expect(warnItem!.act).toContain('phm agents bus status --json');
    expect(warn.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });

    // ~996KB live: the next ordinary append answers 'full' — proven, not projected.
    capacitySnapshot(16, 62_000);
    const high = await read();
    expect(high.items.find(i => i.id === 'store-capacity:bus-inbox')).toMatchObject({ severity: 'high' });
    expect(high.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });
  });

  it('excludes TTL-expired rows — a retained file near the byte bound with no live rows stays silent', async () => {
    capacitySnapshot(16, 62_000, { expired: true });
    const inbox = await read();
    expect(capacityItems(inbox)).toHaveLength(0);
    // The store itself reads fine — the capacity question is honestly empty.
    expect(inbox.sources['store-capacity']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('counts only live coordination claims toward the table bound', async () => {
    const warnClaims = [
      ...Array.from({ length: Math.floor(COORDINATION_MAX_ROWS * 0.8) }, (_, i) => coordRow(i, true)),
      ...Array.from({ length: 400 }, (_, i) => coordRow(2_000 + i, false)),
    ];
    const warn = await read({ readCoordination: coordRead(warnClaims) });
    expect(warn.items.find(i => i.id === 'store-capacity:coordination')).toMatchObject({ severity: 'warn' });

    // Dead rows never count: 500 live of 1,400 stored stays silent.
    const silent = await read({ readCoordination: coordRead([
      ...Array.from({ length: 500 }, (_, i) => coordRow(i, true)),
      ...Array.from({ length: 900 }, (_, i) => coordRow(3_000 + i, false)),
    ]) });
    expect(silent.items.filter(i => i.id === 'store-capacity:coordination')).toHaveLength(0);

    const high = await read({ readCoordination: coordRead(
      Array.from({ length: COORDINATION_MAX_ROWS }, (_, i) => coordRow(i, true))) });
    expect(high.items.find(i => i.id === 'store-capacity:coordination')).toMatchObject({ severity: 'high' });
  });

  it('warns as the coordination status registry nears its bound and goes high at it — eviction is silent, never a refusal', async () => {
    // 80% of the 512-row registry bound: boundStatuses() has not run yet,
    // but the next new-jobId work.status post is one step closer to
    // silently dropping the oldest updatedAt row.
    const warn = await read({ readCoordination: coordRead([],
      Array.from({ length: Math.floor(COORDINATION_STATUS_MAX_ROWS * 0.8) }, (_, i) => statusRow(i))) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:coordination-statuses');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain(`${COORDINATION_STATUS_MAX_ROWS}`);
    expect(warnItem!.act).toContain('phm agents bus work statuses --json');

    // At the bound every retained row counts — statuses carry no liveness
    // filter, so the stored count IS the count the next persist keeps.
    const high = await read({ readCoordination: coordRead([],
      Array.from({ length: COORDINATION_STATUS_MAX_ROWS }, (_, i) => statusRow(i))) });
    expect(high.items.find(i => i.id === 'store-capacity:coordination-statuses')).toMatchObject({ severity: 'high' });

    // Under the warn floor the registry is honestly silent — and the claims
    // leg stays silent too, so no capacity item lists at all.
    const silent = await read({ readCoordination: coordRead([],
      Array.from({ length: Math.floor(COORDINATION_STATUS_MAX_ROWS * 0.8) - 1 }, (_, i) => statusRow(i))) });
    expect(silent.items.filter(i => i.id === 'store-capacity:coordination-statuses')).toHaveLength(0);
    expect(silent.items.filter(i => i.source === 'store-capacity')).toHaveLength(0);
    expect(silent.sources['store-capacity']).toEqual({ state: 'healthy', pending: 0 });
  });

  it('measures work-claim retention through the inbox scan — dead rows never warn', async () => {
    // 1,024 retained rows at the bound: the next acquire on a new envelope answers 'full'.
    const pairs = Array.from({ length: CLAIM_MAX_ROWS }, (_, i) => claimPair(i));
    const high = await read({
      scanBus: () => scanOf(pairs.map(p => p.receipt)),
      readClaims: () => ({ source: 'available', claims: pairs.map(p => p.claim) }),
    });
    expect(high.items.find(i => i.id === 'store-capacity:work-claims')).toMatchObject({ severity: 'high' });

    // 900 stored rows whose receipts are all dead: the sweep drops them, so
    // the retained count is 0 and nothing warns.
    const dead = Array.from({ length: 900 }, (_, i) => claimPair(i));
    const silent = await read({
      scanBus: () => scanOf([]),
      readClaims: () => ({ source: 'available', claims: dead.map(p => p.claim) }),
    });
    expect(silent.items.filter(i => i.id === 'store-capacity:work-claims')).toHaveLength(0);

    // An unreadable inbox scan leaves only the stored count — warn, never prove.
    const unproven = await read({
      scanBus: () => ({ source: 'unavailable', rows: [], skipped: 0, highWater: null }),
      readClaims: () => ({ source: 'available', claims: dead.map(p => p.claim) }),
    });
    const item = unproven.items.find(i => i.id === 'store-capacity:work-claims');
    expect(item).toMatchObject({ severity: 'warn' });
    expect(item!.detail).toContain('unproven');
    expect(unproven.sources['store-capacity']).toEqual({ state: 'degraded', pending: 1 });
  });

  it('warns on the context-reply spool record count', async () => {
    const high = await read({ readContextReplies: () => spoolOk(SPOOL_MAX_RECORDS) });
    expect(high.items.find(i => i.id === 'store-capacity:context-replies')).toMatchObject({ severity: 'high' });

    const warn = await read({ readContextReplies: () => spoolOk(Math.floor(SPOOL_MAX_RECORDS * 0.8), 1) });
    expect(warn.items.find(i => i.id === 'store-capacity:context-replies')).toMatchObject({ severity: 'warn' });

    const unsafe = await read({ readContextReplies: () => ({ ...spoolOk(0), status: 'unsafe' as const }) });
    expect(unsafe.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(unsafe)).toHaveLength(0);
  });

  it('warns on the peer admission ledger live rows', async () => {
    const warn = await read({ readPeerLedger: () => peerReport(Math.floor(1_024 * 0.8)) });
    expect(warn.items.find(i => i.id === 'store-capacity:peer-ledger')).toMatchObject({ severity: 'warn' });

    const high = await read({ readPeerLedger: () => peerReport(1_024) });
    expect(high.items.find(i => i.id === 'store-capacity:peer-ledger')).toMatchObject({ severity: 'high' });

    const down = await read({ readPeerLedger: () => peerReport(0, 'unavailable') });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
  });

  it('itemizes the peer work-dispatch journal — receipt count and read-byte walls prove separately', async () => {
    // 409 receipts: warn band under the 512 bound — the next new work.post
    // conversion is still admitted.
    const warn = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: 409, bytes: 300_000 }) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:peer-dispatch');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain('512');
    expect(warnItem!.act).toContain('phm agentnet peers dispatch --json');
    expect(warn.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });

    // At the bound consumePeerWork throws 'dispatch-full' on the first
    // work.post proposal mapping to a new queueId — proven refuse.
    const high = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: 512, bytes: 300_000 }) });
    const highItem = high.items.find(i => i.id === 'store-capacity:peer-dispatch');
    expect(highItem).toMatchObject({ severity: 'high' });
    expect(highItem!.detail).toContain('dispatch-full');
    expect(highItem!.detail).toContain('dispatch-unavailable-or-gated');

    // The byte wall is independent: 512 KiB + 1 byte makes the gated read
    // refuse before the schema parses, so every dispatch call — dry run
    // included — answers 'dispatch-unavailable-or-gated' and the receipt
    // count is unmeasurable (null), never a guessed 0.
    const byteHigh = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: null, bytes: 524_289 }) });
    const byteItem = byteHigh.items.find(i => i.id === 'store-capacity:peer-dispatch-file');
    expect(byteItem).toMatchObject({ severity: 'high' });
    expect(byteItem!.detail).toContain('524288');
    expect(byteItem!.detail).toContain('dry runs included');
    expect(byteHigh.items.filter(i => i.id === 'store-capacity:peer-dispatch')).toHaveLength(0);

    // Exactly at the byte bound the read still fits — warn band, like the
    // leader-reply ledger's strictly-larger rule.
    const atBound = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: 100, bytes: 524_288 }) });
    expect(atBound.items.find(i => i.id === 'store-capacity:peer-dispatch-file')).toMatchObject({ severity: 'warn' });

    // Both walls can warn together — a large-receipt journal nears the byte
    // bound while its count nears the receipt bound.
    const both = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: 450, bytes: 419_430 }) });
    const bothIds = capacityItems(both).map(i => i.id).sort();
    expect(bothIds).toEqual(['store-capacity:peer-dispatch', 'store-capacity:peer-dispatch-file']);
    expect(both.sources['store-capacity']).toEqual({ state: 'healthy', pending: 2 });

    // Under every warn floor the journal is honestly silent.
    const silent = await read({ readPeerDispatchCapacity: () => ({ source: 'available', receipts: 100, bytes: 300_000 }) });
    expect(silent.items.filter(i => i.id.startsWith('store-capacity:peer-dispatch'))).toHaveLength(0);

    // A verified-absent journal — dispatch never ran — stays silent.
    const missing = await read({ readPeerDispatchCapacity: () => ({ source: 'missing' }) });
    expect(missing.items.filter(i => i.id.startsWith('store-capacity:peer-dispatch'))).toHaveLength(0);

    // An unreadable or custody-refused journal degrades the source like
    // every sibling store leg.
    const down = await read({ readPeerDispatchCapacity: () => ({ source: 'unavailable' }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on channel dedupe receipts — they never prune', async () => {
    const warn = await read({ readChannelReceipts: () => ({ status: 'ok', receipts: receiptEntries(Math.floor(CHANNEL_RECEIPT_LIMIT * 0.8)) }) });
    expect(warn.items.find(i => i.id === 'store-capacity:channel-receipts')).toMatchObject({ severity: 'warn' });

    const high = await read({ readChannelReceipts: () => ({ status: 'ok', receipts: receiptEntries(CHANNEL_RECEIPT_LIMIT) }) });
    expect(high.items.find(i => i.id === 'store-capacity:channel-receipts')).toMatchObject({ severity: 'high' });
  });

  it('itemizes forum posts and threads independently — posts refuse everything, threads only new threads', async () => {
    const both = await read({ readForumStore: () => forumInsp(FORUM_POST_MAX, FORUM_THREAD_MAX) });
    const items = capacityItems(both);
    expect(items.map(i => i.id).sort()).toEqual(['store-capacity:forum-posts', 'store-capacity:forum-threads']);
    expect(items.find(i => i.id === 'store-capacity:forum-posts')).toMatchObject({ severity: 'high' });
    expect(items.find(i => i.id === 'store-capacity:forum-threads')).toMatchObject({ severity: 'warn' });
    expect(both.sources['store-capacity']).toEqual({ state: 'healthy', pending: 2 });

    // Approaching bounds warn without proving a refusal.
    const warn = await read({ readForumStore: () => forumInsp(Math.floor(FORUM_POST_MAX * 0.8), Math.floor(FORUM_THREAD_MAX * 0.8)) });
    expect(capacityItems(warn).map(i => i.id).sort()).toEqual(['store-capacity:forum-posts', 'store-capacity:forum-threads']);
    expect(capacityItems(warn).every(i => i.severity === 'warn')).toBe(true);
  });

  it('warns on the bus hop log bytes — it never prunes and sends keep landing', async () => {
    const hopTail = (logBytes: number): BusHoplogTail =>
      ({ state: 'ok', logBytes, hops: [], skippedRows: 0, truncated: false });
    const warn = await read({ readBusHops: () => hopTail(Math.floor(BUS_HOPLOG_MAX_BYTES * 0.8)) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:bus-hops');
    expect(warnItem).toMatchObject({ source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false });
    expect(warnItem!.detail).toContain(`${BUS_HOPLOG_MAX_BYTES}`);
    expect(warnItem!.act).toContain('phm agents bus hops --json');

    // At the bound appendBusHop answers false for every new hop — proven refuse.
    const high = await read({ readBusHops: () => hopTail(BUS_HOPLOG_MAX_BYTES) });
    expect(high.items.find(i => i.id === 'store-capacity:bus-hops')).toMatchObject({ severity: 'high' });

    // Under the warn floor the log is honestly silent.
    const silent = await read({ readBusHops: () => hopTail(Math.floor(BUS_HOPLOG_MAX_BYTES * 0.8) - 1) });
    expect(silent.items.filter(i => i.id === 'store-capacity:bus-hops')).toHaveLength(0);

    // An unreadable log degrades the source like every sibling store leg.
    const down = await read({ readBusHops: () => ({ state: 'unreadable', logBytes: null, hops: null, skippedRows: null, truncated: null }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on the shared task board — serialized bytes and per-collection rows both prove the write wall', async () => {
    const boardCap = (over: Partial<Extract<BusBoardCapacityRead, { source: 'available' }>>): BusBoardCapacityRead =>
      ({ source: 'available', bytes: 0, threads: 0, tasks: 0, deliveries: 0, receipts: 0, ...over });
    // Approaching the serialized bound warns without proving a refusal.
    const warnBytes = await read({ readBusBoardCapacity: () => boardCap({ bytes: Math.floor(BUS_BOARD_MAX_BYTES * 0.8) }) });
    const warnItem = warnBytes.items.find(i => i.id === 'store-capacity:bus-board');
    expect(warnItem).toMatchObject({ source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false, since: null, expiresAt: null });
    expect(warnItem!.detail).toContain(`${BUS_BOARD_MAX_BYTES}`);
    expect(warnItem!.act).toContain('phm bus board capacity --json');
    expect(warnItem!.act).toContain('phm bus board pending --all');

    // A collection nearing its row bound warns on the same leg.
    const warnRecords = await read({ readBusBoardCapacity: () => boardCap({ deliveries: Math.floor(BUS_BOARD_MAX_RECORDS * 0.8) }) });
    expect(warnRecords.items.find(i => i.id === 'store-capacity:bus-board')).toMatchObject({ severity: 'warn' });

    // At the serialized bound transaction throws 'Bus storage is full' — proven refuse.
    const highBytes = await read({ readBusBoardCapacity: () => boardCap({ bytes: BUS_BOARD_MAX_BYTES }) });
    expect(highBytes.items.find(i => i.id === 'store-capacity:bus-board')).toMatchObject({ severity: 'high' });

    // A collection at the record bound refuses the same way — rows alone prove it.
    const highRecords = await read({ readBusBoardCapacity: () => boardCap({ deliveries: BUS_BOARD_MAX_RECORDS }) });
    expect(highRecords.items.find(i => i.id === 'store-capacity:bus-board')).toMatchObject({ severity: 'high' });

    // Under both warn floors the board is honestly silent.
    const silent = await read({ readBusBoardCapacity: () => boardCap({
      bytes: Math.floor(BUS_BOARD_MAX_BYTES * 0.8) - 1, deliveries: Math.floor(BUS_BOARD_MAX_RECORDS * 0.8) - 1 }) });
    expect(silent.items.filter(i => i.id === 'store-capacity:bus-board')).toHaveLength(0);

    // An unreadable board degrades the source like every sibling store leg.
    const down = await read({ readBusBoardCapacity: () => ({ source: 'unavailable' }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on the owner-reply ledger keys — it never prunes and new plan replies refuse', async () => {
    const ledgerOk = (keys: number): OwnerReplyLedgerRead => ({ status: 'ok', pending: [], keys });
    // Approaching the bound warns without proving a refusal.
    const warn = await read({ readOwnerReply: () => ledgerOk(Math.floor(OWNER_REPLY_LEDGER_MAX_KEYS * 0.8)) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:owner-reply');
    expect(warnItem).toMatchObject({ source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false, since: null, expiresAt: null });
    expect(warnItem!.detail).toContain(`${OWNER_REPLY_LEDGER_MAX_KEYS}`);
    expect(warnItem!.act).toContain('phm owner reply --dry-run --json');

    // At the bound sendOwnerPlanReply answers 'Reply state is full' — proven refuse.
    const high = await read({ readOwnerReply: () => ledgerOk(OWNER_REPLY_LEDGER_MAX_KEYS) });
    expect(high.items.find(i => i.id === 'store-capacity:owner-reply')).toMatchObject({ severity: 'high' });

    // Under the warn floor the ledger is honestly silent — 'sent' dedupe
    // keys still accumulate, but the bound is not yet near.
    const silent = await read({ readOwnerReply: () => ledgerOk(Math.floor(OWNER_REPLY_LEDGER_MAX_KEYS * 0.8) - 1) });
    expect(silent.items.filter(i => i.id === 'store-capacity:owner-reply')).toHaveLength(0);

    // An unreadable ledger degrades the source like every sibling store leg.
    const down = await read({ readOwnerReply: () => ({ status: 'unavailable' }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on the agent identity registry — identity count, channel count and serialized bytes each prove their write wall', async () => {
    const agentIdent = (i: number, over: Partial<AgentIdentity> = {}): AgentIdentity => ({
      id: `agt_${i.toString(16).padStart(20, '0')}`, handle: `agent-${i}`, displayName: `Agent ${i}`,
      aliases: [], runtimes: [], createdAt: now, ...over,
    });
    const agentChan = (i: number): AgentChannel => ({ name: `chan-${i}`, members: [], createdBy: 'agent-0', createdAt: now });
    const registryOk = (identities: AgentIdentity[], channels: AgentChannel[] = []): Extract<RegistryRead, { status: 'ok' }> =>
      ({ status: 'ok', source: 'available', registry: { version: AGENT_REGISTRY_VERSION, identities, channels } });
    // Schema-max fields keep the byte fixture honest: every value stays
    // inside the registry's own zod bounds, so a real registry could
    // serialize this large before the count bounds ever warn.
    const fatIdent = (i: number): AgentIdentity => agentIdent(i, {
      displayName: 'x'.repeat(128),
      aliases: Array.from({ length: 16 }, (_, j) => `alias-${i}-${j}`.padEnd(120, 'z')),
      runtimes: Array.from({ length: 16 }, (_, j) => ({ cli: 'devin' as const, provider: 'devin' as const, model: `model-${j}`.padEnd(64, 'm'), lastSeenAt: now })),
    });
    const sizedRegistry = (count: number): { read: RegistryRead; bytes: number } => {
      const read = registryOk(Array.from({ length: count }, (_, i) => fatIdent(i)));
      return { read, bytes: Buffer.byteLength(JSON.stringify(read.registry)) };
    };

    // Approaching the identity bound warns without proving a refusal.
    const warnIds = await read({ readAgentRegistry: () => registryOk(
      Array.from({ length: Math.floor(AGENT_REGISTRY_MAX_IDENTITIES * 0.8) }, (_, i) => agentIdent(i))) });
    const warnItem = warnIds.items.find(i => i.id === 'store-capacity:agent-identities');
    expect(warnItem).toMatchObject({ source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false, since: null, expiresAt: null });
    expect(warnItem!.detail).toContain(`${AGENT_REGISTRY_MAX_IDENTITIES}`);
    expect(warnItem!.act).toContain('phm agents bus id list --json');

    // At the bound registerAgentIdentity answers 'full' for new handles — proven refuse.
    const highIds = await read({ readAgentRegistry: () => registryOk(
      Array.from({ length: AGENT_REGISTRY_MAX_IDENTITIES }, (_, i) => agentIdent(i))) });
    expect(highIds.items.find(i => i.id === 'store-capacity:agent-identities')).toMatchObject({ severity: 'high' });

    // Approaching the channel bound warns; at it createAgentChannel answers 'full'.
    const warnChans = await read({ readAgentRegistry: () => registryOk([], 
      Array.from({ length: Math.floor(AGENT_REGISTRY_MAX_CHANNELS * 0.8) }, (_, i) => agentChan(i))) });
    const warnChanItem = warnChans.items.find(i => i.id === 'store-capacity:agent-channels');
    expect(warnChanItem).toMatchObject({ severity: 'warn' });
    expect(warnChanItem!.detail).toContain(`${AGENT_REGISTRY_MAX_CHANNELS}`);
    expect(warnChanItem!.act).toContain('phm agents bus channel list --json');

    const highChans = await read({ readAgentRegistry: () => registryOk([],
      Array.from({ length: AGENT_REGISTRY_MAX_CHANNELS }, (_, i) => agentChan(i))) });
    expect(highChans.items.find(i => i.id === 'store-capacity:agent-channels')).toMatchObject({ severity: 'high' });

    // The serialized bound is the same Buffer.byteLength(JSON.stringify)
    // measure the write path's check applies — under it the count legs
    // stay silent, so only the byte item lists.
    const warnBytes = sizedRegistry(55);
    expect(warnBytes.bytes).toBeGreaterThanOrEqual(Math.floor(AGENT_REGISTRY_MAX_BYTES * 0.8));
    expect(warnBytes.bytes).toBeLessThan(AGENT_REGISTRY_MAX_BYTES);
    const warnByte = await read({ readAgentRegistry: () => warnBytes.read });
    const warnByteItem = warnByte.items.find(i => i.id === 'store-capacity:agent-registry');
    expect(warnByteItem).toMatchObject({ severity: 'warn' });
    expect(warnByteItem!.detail).toContain(`${AGENT_REGISTRY_MAX_BYTES}`);
    expect(warnByte.items.filter(i => i.id.startsWith('store-capacity:agent-') && i.id !== 'store-capacity:agent-registry')).toHaveLength(0);

    const highBytes = sizedRegistry(70);
    expect(highBytes.bytes).toBeGreaterThanOrEqual(AGENT_REGISTRY_MAX_BYTES);
    const highByte = await read({ readAgentRegistry: () => highBytes.read });
    expect(highByte.items.find(i => i.id === 'store-capacity:agent-registry')).toMatchObject({ severity: 'high' });

    // Under every warn floor the registry is honestly silent — and every
    // sibling leg reads verified-absent here, so no capacity item lists.
    const silent = await read({ readAgentRegistry: () => registryOk([agentIdent(0)], [agentChan(0)]) });
    expect(silent.items.filter(i => i.id.startsWith('store-capacity:agent-'))).toHaveLength(0);
    expect(silent.sources['store-capacity']).toEqual({ state: 'healthy', pending: 0 });

    // An unreadable registry degrades the source like every sibling store leg.
    const down = await read({ readAgentRegistry: () => ({ status: 'unavailable', reason: 'registry boom' }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns as the leader-reply ledger nears its byte bound and goes high only past it — readClaimed fails closed on a strictly-larger file', async () => {
    // 900KB of the 1MiB bound: inside the warn band, the dedupe read still folds.
    const warn = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'available', bytes: 900_000 }) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:leader-replies');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain('1048576');
    expect(warnItem!.act).toContain('phm imessage replies --json');
    expect(warn.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });

    // Past the bound the wall is proven: stat.size > maxBytes truncates the
    // writer's own read, so every live replies pass already answers 'error'.
    const high = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'available', bytes: 1_100_000 }) });
    const highItem = high.items.find(i => i.id === 'store-capacity:leader-replies');
    expect(highItem).toMatchObject({ severity: 'high' });
    expect(highItem!.detail).toContain('ledger unreadable');
    expect(high.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });

    // Exactly at the bound the read still fits — truncated is strictly-greater
    // so sends keep working — but the file sits inside the warn band like every
    // sibling store at its own bound: warn, never high.
    const atBound = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'available', bytes: 1_048_576 }) });
    const atBoundItem = atBound.items.find(i => i.id === 'store-capacity:leader-replies');
    expect(atBoundItem).toMatchObject({ severity: 'warn' });

    // Below the warn floor the ledger stays silent — a small journal is healthy.
    const small = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'available', bytes: 800_000 }) });
    expect(small.items.filter(i => i.id === 'store-capacity:leader-replies')).toHaveLength(0);

    // A verified-absent ledger — no reply was ever recorded — stays silent;
    // with every sibling store absent too the source reports 'missing'.
    const silent = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'missing' }) });
    expect(silent.items.filter(i => i.id === 'store-capacity:leader-replies')).toHaveLength(0);
    expect(silent.sources['store-capacity']).toEqual({ state: 'missing', pending: 0 });

    // An unstat-able path degrades the source like every sibling store leg.
    const down = await read({ readLeaderRepliesLedgerSize: () => ({ source: 'unavailable' }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on the teammate work receipts bound — stale queued rows never count toward it', async () => {
    const jobRow = (i: number, state: TeammateWorkState, at: number): TeammateWorkReceipt => ({
      hash: i.toString(16).padStart(64, '0'), id: `RQ-DOT-cap-${i}`, repo: 'phantom',
      lane: 'codex-personal', at, state,
    });
    const responderOk = (jobs: TeammateWorkReceipt[], replies: TeammateReplyReceipt[] = []): TeammateResponderRead =>
      ({ state: 'ok', replies, jobs });
    // 409 eligible receipts: inside the warn band under the 512 bound.
    const warn = await read({ readTeammateResponder: () => responderOk(
      Array.from({ length: Math.floor(TEAMMATE_RESPONDER_MAX_JOBS * 0.8) }, (_, i) => jobRow(i, 'prepared', now))) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:teammate-jobs');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain(`${TEAMMATE_RESPONDER_MAX_JOBS}`);
    expect(warnItem!.act).toContain('phm queue list');

    // 'queued' receipts older than the TTL are filtered before the bound
    // check — 600 stored rows of which 200 are stale-queued leave 400
    // eligible, under the warn floor: honestly silent.
    const silent = await read({ readTeammateResponder: () => responderOk([
      ...Array.from({ length: 400 }, (_, i) => jobRow(i, 'prepared', now)),
      ...Array.from({ length: 200 }, (_, i) => jobRow(1_000 + i, 'queued', now - TEAMMATE_JOB_QUEUED_TTL_MS - 1)),
    ]) });
    expect(silent.items.filter(i => i.id === 'store-capacity:teammate-jobs')).toHaveLength(0);

    // Fresh 'queued' rows DO count — 512 eligible proves the next new
    // teammate work request throws 'Teammate work receipts full'.
    const high = await read({ readTeammateResponder: () => responderOk(
      Array.from({ length: TEAMMATE_RESPONDER_MAX_JOBS }, (_, i) => jobRow(i, 'queued', now - 60_000))) });
    const highItem = high.items.find(i => i.id === 'store-capacity:teammate-jobs');
    expect(highItem).toMatchObject({ severity: 'high' });
    expect(highItem!.detail).toContain('Teammate work receipts full');

    // An unreadable store degrades the source like every sibling store leg.
    const down = await read({ readTeammateResponder: () => ({ state: 'unavailable', replies: [], jobs: [] }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('proves the teammate reply starvation wall only when no settled receipt is evictable', async () => {
    const replyRow = (i: number, state: TeammateReplyState): TeammateReplyReceipt => ({
      rowid: i + 1, senderId: `imessage:${'a'.repeat(16)}`, state, at: now - i * 1_000, claimUntil: now + 60_000,
    });
    const responderOk = (replies: TeammateReplyReceipt[]): TeammateResponderRead =>
      ({ state: 'ok', replies, jobs: [] });
    const textsOf = (rowids: number[]) => ({
      sourceState: 'healthy' as const,
      texts: rowids.map(rowid => ({
        at: new Date(now).toISOString(), rowid, senderId: `imessage:${'a'.repeat(16)}`, text: 'fake', ageMinutes: 1,
      })),
    });
    // 204 retained receipts: warn band, the eviction question never arises.
    const warn = await read({ readTeammateResponder: () => responderOk(
      Array.from({ length: Math.floor(TEAMMATE_RESPONDER_MAX_REPLIES * 0.8) }, (_, i) => replyRow(i, 'drafted'))) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:teammate-replies');
    expect(warnItem).toMatchObject({ severity: 'warn', blocking: false, since: null, expiresAt: null });
    expect(warnItem!.detail).toContain(`${TEAMMATE_RESPONDER_MAX_REPLIES}`);
    expect(warnItem!.act).toContain('phm fleet teammate-texts');

    // 256 unsettled receipts with a clean texts read: nothing is evictable,
    // so reclaimSettled() can never make room — every new teammate text
    // waits pending forever. Proven wedge: high.
    const wedged = await read({
      readTeammateResponder: () => responderOk(
        Array.from({ length: TEAMMATE_RESPONDER_MAX_REPLIES }, (_, i) => replyRow(i, 'drafted'))),
      readTexts: () => textsOf([]),
    });
    const wedgedItem = wedged.items.find(i => i.id === 'store-capacity:teammate-replies');
    expect(wedgedItem).toMatchObject({ severity: 'high' });
    expect(wedgedItem!.detail).toContain('waits pending forever');

    // Settled receipts whose messages already closed ARE evictable — the
    // store stays saturated but reclaimSettled() keeps up: warn, never high.
    const healing = await read({
      readTeammateResponder: () => responderOk([
        ...Array.from({ length: 200 }, (_, i) => replyRow(i, 'drafted')),
        ...Array.from({ length: 56 }, (_, i) => replyRow(200 + i, 'sent')),
      ]),
      readTexts: () => textsOf([]),
    });
    expect(healing.items.find(i => i.id === 'store-capacity:teammate-replies')).toMatchObject({ severity: 'warn' });
    expect(healing.items.find(i => i.id === 'store-capacity:teammate-replies')!.detail).toContain('evictable');

    // A settled receipt whose message is STILL unanswered stays live —
    // 56 open settled rows plus 200 drafts is the same proven wedge.
    const openSettled = await read({
      readTeammateResponder: () => responderOk([
        ...Array.from({ length: 200 }, (_, i) => replyRow(i, 'drafted')),
        ...Array.from({ length: 56 }, (_, i) => replyRow(200 + i, 'sent')),
      ]),
      readTexts: () => textsOf(Array.from({ length: 56 }, (_, i) => 201 + i)),
    });
    expect(openSettled.items.find(i => i.id === 'store-capacity:teammate-replies')).toMatchObject({ severity: 'high' });

    // A degraded texts read cannot prove evictability — warn 'unproven',
    // never a fabricated high (and the responder itself returns early on
    // the same degraded read).
    const unproven = await read({
      readTeammateResponder: () => responderOk(
        Array.from({ length: TEAMMATE_RESPONDER_MAX_REPLIES }, (_, i) => replyRow(i, 'drafted'))),
      readTexts: () => ({ sourceState: 'degraded' as const, texts: [] }),
    });
    const unprovenItem = unproven.items.find(i => i.id === 'store-capacity:teammate-replies');
    expect(unprovenItem).toMatchObject({ severity: 'warn' });
    expect(unprovenItem!.detail).toContain('unproven');
  });

  it('warns on the teammate task ledger bound — settled rows still occupy it', async () => {
    type TaskView = TeammateTaskLedgerRead['tasks'][number];
    const taskView = (i: number): TaskView => ({
      jobId: `RQ-TT-CAP-${i}`, peer: 'dot', kind: 'research', repo: 'ashlrai/phantom',
      prRefs: [], deadline: new Date(now + 3_600_000).toISOString(),
      token: i.toString(16).padStart(32, '0'), createdAt: now - 600_000,
      state: 'pending', attemptedAt: now - 300_000,
      receipt: { rowid: i + 1, sent: true, delivered: true, error: 0 },
      metrics: ['launch'], settled: false, resource: 'imsg:dot',
      claimKey: `queue:imsg.dot.RQ-TT-CAP-${i}`, result: null,
    });
    const ledgerOk = (count: number): TeammateTaskLedgerRead =>
      ({ state: 'healthy', tasks: Array.from({ length: count }, (_, i) => taskView(i)) });
    // 819 tasks: warn band under the 1,024 bound.
    const warn = await read({ readTeammateTasks: () => ledgerOk(Math.floor(TEAMMATE_TASK_LEDGER_MAX_TASKS * 0.8)) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:teammate-tasks');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.detail).toContain(`${TEAMMATE_TASK_LEDGER_MAX_TASKS}`);
    expect(warnItem!.act).toContain('phm fleet imessage-tasks list --json');

    // At the bound the next enqueue's save() fails the store schema —
    // proven refuse, and settled/cancelled rows count the same as live
    // ones since the ledger never prunes.
    const high = await read({ readTeammateTasks: () => ledgerOk(TEAMMATE_TASK_LEDGER_MAX_TASKS) });
    const highItem = high.items.find(i => i.id === 'store-capacity:teammate-tasks');
    expect(highItem).toMatchObject({ severity: 'high' });
    expect(highItem!.detail).toContain('still occupy the bound');

    // Under the warn floor the ledger is honestly silent.
    const silent = await read({ readTeammateTasks: () => ledgerOk(Math.floor(TEAMMATE_TASK_LEDGER_MAX_TASKS * 0.8) - 1) });
    expect(silent.items.filter(i => i.id === 'store-capacity:teammate-tasks')).toHaveLength(0);

    // An unreadable ledger degrades the source like every sibling store leg.
    const down = await read({ readTeammateTasks: () => ({ state: 'unavailable', tasks: [] }) });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(capacityItems(down)).toHaveLength(0);
  });

  it('warns on a bot-seat file nearing the shared 4 MiB bound and goes high past it', async () => {
    const warnFloor = Math.floor(SEAT_FILE_MAX_BYTES * 0.8);
    // handoffs.jsonl at the warn floor — every other file verified absent.
    const warn = await read({ readSeatStoreSizes: () => seatSizes({ handoffs: warnFloor }) });
    const warnItem = warn.items.find(i => i.id === 'store-capacity:seat-handoffs');
    expect(warnItem).toMatchObject({
      source: 'store-capacity', kind: 'store-capacity', severity: 'warn', blocking: false,
      since: null, expiresAt: null,
    });
    expect(warnItem!.title).toContain('handoffs.jsonl');
    expect(warnItem!.detail).toContain('Unsafe seat file');
    expect(warnItem!.act).toEqual(['phm bots seats', 'phm bots handoffs', 'phm agents bus status --json']);
    expect(warn.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });

    // Under the floor the file is honestly silent.
    const silent = await read({ readSeatStoreSizes: () => seatSizes({ handoffs: warnFloor - 1 }) });
    expect(silent.items.filter(i => i.id.startsWith('store-capacity:seat-'))).toHaveLength(0);

    // Past the bound safe() throws 'Unsafe seat file.' — the proven wall.
    const high = await read({ readSeatStoreSizes: () => seatSizes({ notices: SEAT_FILE_MAX_BYTES + 1 }) });
    const highItem = high.items.find(i => i.id === 'store-capacity:seat-notices');
    expect(highItem).toMatchObject({ severity: 'high' });
    expect(highItem!.title).toContain('handoff-notices.json');
    expect(highItem!.detail).toContain('truncated by hand');

    // Exactly at the bound is still safe — warn, never high.
    const atBound = await read({ readSeatStoreSizes: () => seatSizes({ seats: SEAT_FILE_MAX_BYTES }) });
    expect(atBound.items.find(i => i.id === 'store-capacity:seat-roster')).toMatchObject({ severity: 'warn' });
  });

  it('itemizes each bot-seat file independently and skips unmeasurable ones', async () => {
    const warnFloor = Math.floor(SEAT_FILE_MAX_BYTES * 0.8);
    const inbox = await read({ readSeatStoreSizes: () => seatSizes({
      seats: SEAT_FILE_MAX_BYTES + 10, states: warnFloor, handoffs: 'unavailable', notices: 100 }) });
    const ids = inbox.items.filter(i => i.source === 'store-capacity').map(i => i.id).sort();
    expect(ids).toEqual(['store-capacity:seat-roster', 'store-capacity:seat-state']);
    expect(inbox.items.find(i => i.id === 'store-capacity:seat-roster')).toMatchObject({ severity: 'high' });
    expect(inbox.items.find(i => i.id === 'store-capacity:seat-state')).toMatchObject({ severity: 'warn' });
    expect(inbox.sources['store-capacity']).toEqual({ state: 'healthy', pending: 2 });
  });

  it('counts a verified-absent seat store absent and degrades on an unreadable or unmeasurable one', async () => {
    // The pinned default: every leg verified-absent, so the source reports
    // missing like the empty-store test expects.
    const missing = await read();
    expect(missing.items.filter(i => i.id.startsWith('store-capacity:seat-'))).toHaveLength(0);
    expect(missing.sources['store-capacity']).toEqual({ state: 'missing', pending: 0 });

    // A directory-level failure degrades the source like every sibling leg.
    const down = await read({ readSeatStoreSizes: () => seatSizes({}, 'unavailable') });
    expect(down.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });

    // Files exist but none is measurable — the leg proves nothing about
    // capacity and degrades like a failed read.
    const unmeasurable = await read({ readSeatStoreSizes: () => seatSizes({
      seats: 'unavailable', states: 'unavailable', handoffs: 'unavailable', notices: 'unavailable' }) });
    expect(unmeasurable.sources['store-capacity']).toEqual({ state: 'degraded', pending: 0 });
    expect(unmeasurable.items.filter(i => i.id.startsWith('store-capacity:seat-'))).toHaveLength(0);
  });

  it('reports unavailable when every store read fails — never an empty capacity report', async () => {
    const inbox = await read({
      scanBus: () => ({ source: 'unavailable', rows: [], skipped: 0, highWater: null }),
      readCoordination: () => ({ source: 'unavailable', claims: [], statuses: [] }),
      readClaims: () => ({ source: 'unavailable', claims: [] }),
      readContextReplies: () => ({ status: 'unavailable', scanned: null, pending: null, expired: null, corrupt: null, truncated: null, entries: [] }),
      readPeerLedger: () => peerReport(0, 'unavailable'),
      readPeerDispatchCapacity: () => ({ source: 'unavailable' }),
      readChannelReceipts: () => ({ status: 'unavailable' }),
      readForumStore: () => ({ source: 'unavailable', posts: null, threads: null, channels: null, wakes: null }),
      readBusHops: () => ({ state: 'unreadable', logBytes: null, hops: null, skippedRows: null, truncated: null }),
      readBusBoardCapacity: () => ({ source: 'unavailable' }),
      readOwnerReply: () => ({ status: 'unavailable' }),
      readAgentRegistry: () => ({ status: 'unavailable', reason: 'registry boom' }),
      readLeaderRepliesLedgerSize: () => ({ source: 'unavailable' }),
      readTeammateResponder: () => ({ state: 'unavailable', replies: [], jobs: [] }),
      readTeammateTasks: () => ({ state: 'unavailable', tasks: [] }),
      readSeatStoreSizes: () => seatSizes({}, 'unavailable'),
    });
    expect(inbox.sources['store-capacity']).toEqual({ state: 'unavailable', pending: null });
    expect(capacityItems(inbox)).toHaveLength(0);
  });

  it('narrows under --source and --kind like every other source', async () => {
    capacitySnapshot(16, 62_000);
    const bySource = await read({ filter: { source: 'store-capacity' } });
    expect(capacityItems(bySource).map(i => i.id)).toEqual(['store-capacity:bus-inbox']);
    expect(bySource.sources['store-capacity']).toEqual({ state: 'healthy', pending: 1 });
    const byKind = await read({ filter: { kind: 'store-capacity' } });
    expect(capacityItems(byKind).map(i => i.id)).toEqual(['store-capacity:bus-inbox']);
    const otherKind = await read({ filter: { kind: 'work-claim-expired' } });
    expect(capacityItems(otherKind)).toHaveLength(0);
  });
});

describe('board-notify attempt journal in the unified inbox', () => {
  const row = (over: Partial<BoardNotifyAttemptRow> = {}): BoardNotifyAttemptRow => ({
    v: 1, at: new Date(now - 3_600_000).toISOString(), itemId: 'env-1', state: 'BLOCKED', channel: 'slack',
    thread: null, stage: 'send', outcome: 'refused', reason: 'unmapped-channel', ...over,
  });
  const journal = (entries: BoardNotifyAttemptRow[], over: Partial<BoardNotifyAttemptsRead> = {}) =>
    read({ readBoardNotifyAttempts: async () => ({ state: 'ok', entries, ...over }) });
  const only = (inbox: UnifiedInbox) => inbox.items.filter(i => i.source === 'board-notify');

  it('folds send outcomes and plan drops into one warn item per cell, skipping deliberate dedupe', async () => {
    const inbox = await journal([
      row(), row({ itemId: 'env-1' }), row({ itemId: 'env-2', at: new Date(now - 7_200_000).toISOString() }),
      row({ outcome: 'unavailable', reason: 'timeout' }),
      row({ outcome: 'no-sender', channel: 'email', reason: '' }),
      row({ stage: 'plan', outcome: 'drop', reason: 'BLOCKED dropped: no dependency named' }),
      row({ stage: 'plan', outcome: 'drop', reason: 'BLOCKED dropped: already notified' }),
      row({ at: new Date(now - 48 * 3_600_000).toISOString(), outcome: 'unavailable', channel: 'old' }),
    ]);
    expect(inbox.sources['board-notify']).toEqual({ state: 'healthy', pending: 4 });
    const items = only(inbox);
    expect(items.map(i => i.kind).sort()).toEqual([
      'board-notify-plan-dropped', 'board-notify-send-no-sender', 'board-notify-send-refused', 'board-notify-send-unavailable']);
    const refused = items.find(i => i.kind === 'board-notify-send-refused')!;
    expect(refused).toMatchObject({
      severity: 'warn', blocking: false, expiresAt: null, title: 'Board notices refused on slack',
      act: ['phm fleet board-notify --dry-run --json', 'phm fleet board-notify --json'],
    });
    expect(refused.detail).toContain('3 send outcomes across 2 distinct items');
    expect(refused.detail).toContain('channel slack · reason unmapped-channel');
    expect(refused.channels).toBeUndefined();
    expect(items.find(i => i.kind === 'board-notify-plan-dropped')!.title).toBe('Board BLOCKED notice missing dependency');
    expect(items.some(i => /already notified/.test(`${i.title} ${i.detail}`))).toBe(false);
  });

  it('maps source state from the read and never passes unknown off as empty', async () => {
    const seam = (r: Partial<BoardNotifyAttemptsRead>) => read({ readBoardNotifyAttempts: async () => ({ state: 'ok', entries: [], ...r }) });
    expect((await seam({})).sources['board-notify']).toEqual({ state: 'healthy', pending: 0 });
    expect((await seam({ state: 'missing' })).sources['board-notify'].state).toBe('missing');
    expect((await seam({ state: 'degraded' })).sources['board-notify'].state).toBe('degraded');
    for (const over of [{ truncated: true }, { projectionOmitted: true }, { skipped: 1 }]) {
      expect((await seam(over)).sources['board-notify'].state).toBe('degraded');
    }
    const throwing = await read({ readBoardNotifyAttempts: async () => { throw new Error('boom'); } });
    expect(throwing.sources['board-notify']).toEqual({ state: 'unavailable', pending: null });
    expect(only(throwing)).toHaveLength(0);
  });

  it('scrubs untrusted journal text and ignores rows outside the trailing day', async () => {
    const inbox = await journal([
      row({ reason: 'token sk-abcdefghijklmnop leaked' }),
      row({ at: new Date(now + 3_600_000).toISOString(), channel: 'future' }),
      row({ at: 'garbage', channel: 'bad-at' }),
    ]);
    const items = only(inbox);
    expect(items).toHaveLength(1);
    expect(items[0]!.detail).toContain('[REDACTED]');
    expect(items[0]!.detail).not.toContain('sk-abcdefghijklmnop');
  });

  it('reads the real attempts journal under runsDir and narrows by source', async () => {
    const rows = [row({ stage: 'plan', outcome: 'drop', reason: 'VERIFIED dropped: no PR, head or test artifact' })];
    expect(appendBoardNotifyAttempts(boardNotifyDir(runsDir), rows)).toEqual({ ok: true });
    const inbox = await read({ filter: { source: 'board-notify' } });
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({ source: 'board-notify', title: 'Board VERIFIED notice missing evidence' });
    expect(inbox.sources['board-notify']).toEqual({ state: 'healthy', pending: 1 });
  });
});
