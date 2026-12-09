import { describe, expect, it } from 'vitest';
import {
  AGENT_CHANNELS_FRAME_BEGIN, AGENT_CHANNELS_FRAME_END, AGENT_CHAT_FRAME_BEGIN, AGENT_CHAT_FRAME_END,
  AGENT_IDENTITIES_FRAME_BEGIN, AGENT_IDENTITIES_FRAME_END, AGENT_MESH_FRAME_BEGIN, AGENT_MESH_FRAME_END,
  AGENT_ROSTER_FRAME_BEGIN, AGENT_ROSTER_FRAME_END,
  BOT_RECORDS_FRAME_BEGIN, BOT_RECORDS_FRAME_END, BOT_SEATS_FRAME_BEGIN, BOT_SEATS_FRAME_END,
  BUS_FEED_FRAME_BEGIN, BUS_FEED_FRAME_END,
  BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END,
  BUS_INBOX_FRAME_MAX, COMMS_DRAFTS_FRAME_BEGIN, COMMS_DRAFTS_FRAME_END,
  COMMS_INBOX_FRAME_BEGIN, COMMS_INBOX_FRAME_END,
  COMMS_REQUESTS_FRAME_BEGIN, COMMS_REQUESTS_FRAME_END,
  FORUM_FRAME_BEGIN, FORUM_FRAME_END,
  JOB_LOG_FRAME_BEGIN, JOB_LOG_FRAME_END,
  LEADER_BOARD_FRAME_BEGIN, LEADER_BOARD_FRAME_END,
  MASON_INBOX_FRAME_BEGIN, MASON_INBOX_FRAME_END,
  NEEDS_ANSWER_FRAME_BEGIN, NEEDS_ANSWER_FRAME_END, NEEDS_TRIAGE_FRAME_BEGIN, NEEDS_TRIAGE_FRAME_END,
  CLAIM_DRIFT_FRAME_BEGIN, CLAIM_DRIFT_FRAME_END,
  NEEDS_YOU_FRAME_BEGIN, NEEDS_YOU_FRAME_END,
  BUS_STATUS_FRAME_BEGIN, BUS_STATUS_FRAME_END,
  OUTBOUND_DRAFT_FRAME_BEGIN, OUTBOUND_DRAFT_FRAME_END,
  OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END, PEER_MAIL_FRAME_BEGIN, PEER_MAIL_FRAME_END,
  SESSION_HANDOFF_FRAME_BEGIN, SESSION_HANDOFF_FRAME_END,
  TEAMMATE_ROSTER_FRAME_BEGIN, TEAMMATE_ROSTER_FRAME_END,
  TEAMMATE_TEXTS_FRAME_BEGIN, TEAMMATE_TEXTS_FRAME_END,
  WORK_BOARD_FRAME_BEGIN, WORK_BOARD_FRAME_END, WORKLOG_FRAME_BEGIN, WORKLOG_FRAME_END,
  TRAIL_FRAME_BEGIN, TRAIL_FRAME_END,
  frameAgentChat, frameAgentMesh, frameAgentRoster, frameBotSeats, frameBusChannelList, frameBusChannelRead, frameBusIdentities, frameBusInbox, frameBusWakes, frameBusWorkFeed,
  frameBusStatus, frameCommsBusRead, frameCommsDrafts, frameCommsInbox, frameCommsRequests, frameFleetClaimDrift, frameFleetInboxAcks, frameFleetJobBus, frameFleetLeaderBoard, frameFleetNeedsAnswer, frameFleetTeammates,
  frameFleetNeedsTriage, frameFleetWorkBoard, frameForumCommitments, frameForumView, frameJobLog, frameLeaderInbox, frameMasonInboxRead, frameNeedsYouList,
  frameOutboundDraft, frameOutboundDraftList,
  frameOwnerThread, framePeerMail, framePhantomBot,
  framePhantomBotExplain, framePhantomBots, frameSeatHandoffPlan, frameSeatHandoffsApply, frameSeatHandoffsPlan,
  frameSessionHandoff, frameTeammateTexts, frameTrailClaims, frameTrailResume, frameWorklog,
} from '../src/core/agents/bus-cli-adapters.js';
import type { AgentWakeRow, ChannelReadMessage, InboxMessage } from '../src/core/agents/bus-unified.js';
import type { Draft as OutboundDraft } from '../src/core/cos/drafts.js';
import type { BotSeatsRoster, SeatHandoff, SeatHandoffPlanEntry, SeatHandoffsApplySeat } from '../src/core/bots/seats.js';
import type { PhantomBot } from '../src/core/agents/phantom-bot.js';
import type { TrailClaimView } from '../src/core/stigmergy.js';
import type { ForumView } from '../src/core/fleet/forum/view.js';
import type { AgentCheckpoint } from '../src/core/agent-checkpoint.js';
import type { BusEnvelope } from '../src/core/fleet/bus-envelope.js';

describe('bus frame UTF-8 byte budget', () => {
  const cases = [
    ['inbox', BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END, (text: string) => {
      const message: InboxMessage = { cursor: 1, receivedAt: 0, kind: 'dm', priority: 'P2',
        fromAgent: 'atlas', channel: null, envelope: envelope(text) };
      return frameBusInbox('codex', Array(200).fill(message));
    }],
    ['channel', BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END, (text: string) => {
      const message: ChannelReadMessage = { cursor: 1, receivedAt: 0, priority: 'P2',
        fromAgent: 'atlas', topic: 'general', envelope: envelope(text) };
      return frameBusChannelRead('codex', 'release', Array(200).fill(message));
    }],
    ['comms', BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END, (text: string) => frameCommsBusRead('codex',
      Array(200).fill({ cursor: 1, receivedAt: 0, envelope: envelope(text) }))],
    ['job-bus', BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END, (text: string) => frameFleetJobBus('codex',
      Array(200).fill({ cursor: 1, receivedAt: 0, category: 'direct' as const, envelope: envelope(text) }))],
    ['wakes', BUS_INBOX_FRAME_BEGIN, BUS_INBOX_FRAME_END, (text: string) => {
      const wake: AgentWakeRow = { kind: 'bus.send', id: 'wk-a', from: 'agent:atlas', to: 'agent:nova', at: 0,
        message: { status: 'resolved', id: 'wk-a', ts: 't', priority: 'P2', from: 'agent:atlas',
          to: 'agent:nova', channel: 'bus', fromAgent: 'atlas', summary: text } };
      return frameBusWakes('codex', Array(200).fill(wake));
    }],
    ['owner-thread', OWNER_THREAD_FRAME_BEGIN, OWNER_THREAD_FRAME_END,
      (text: string) => frameOwnerThread('codex', Array(200).fill(`1 t telegram inbound ${text}`))],
    ['chat', AGENT_CHAT_FRAME_BEGIN, AGENT_CHAT_FRAME_END,
      (text: string) => frameAgentChat('codex',
        Array(200).fill(`  #1 1970-01-01T00:00:00.000Z agent:a [message] run:x ${text}`))],
    ['mason-inbox', MASON_INBOX_FRAME_BEGIN, MASON_INBOX_FRAME_END,
      (text: string) => frameMasonInboxRead('codex',
        Array(200).fill(`[2026-11-28 09:14 cli (cli-a1b2c3d4e5f6g7h8) P2] ${text}`))],
    ['inbox-acks', MASON_INBOX_FRAME_BEGIN, MASON_INBOX_FRAME_END,
      (text: string) => frameFleetInboxAcks('codex',
        Array(200).fill(`acked  desktop  fake-a  ${text}`))],
    // 199 drafts plus the matched/shown/truncated summary tail make the
    // 200 rows the omission-count assertion below is written against.
    ['comms-drafts', COMMS_DRAFTS_FRAME_BEGIN, COMMS_DRAFTS_FRAME_END, (text: string) => frameCommsDrafts('codex', {
      ok: true, matched: 199, truncated: false, skipped: 0,
      drafts: Array.from({ length: 199 }, (_, index) => ({
        id: `d-${index}`, status: 'pending' as const, transport: 'email' as const,
        recipient: 'reader@example.com', subject: `Draft ${index}`, body: text,
        messageId: `m-${index}`, createdAt: '2026-01-01T00:00:00.000Z',
      })),
    })],
    // 199 inbox messages plus the pending/matched/shown/truncated/approvals
    // tail make the 200 rows the omission-count assertion below is written
    // against — the same shape the comms-drafts case keeps.
    ['comms-inbox', COMMS_INBOX_FRAME_BEGIN, COMMS_INBOX_FRAME_END, (text: string) => frameCommsInbox('codex', {
      ok: true, schema: 'comms-agent.inbox.v1', pending: 199, matched: 199, truncated: false,
      standingApprovals: null,
      messages: Array.from({ length: 199 }, (_, index) => ({
        id: `m-${index}`, transport: 'email' as const, from: 'sender@example.com',
        subject: `Subject ${index}`, class: 'person' as const, labels: [],
        receivedAt: null, excerpt: text,
      })),
    })],
    ['comms-requests', COMMS_REQUESTS_FRAME_BEGIN, COMMS_REQUESTS_FRAME_END,
      (text: string) => frameCommsRequests('codex',
        Array(200).fill(`2026-01-01T00:00:00.000Z  answered  approval  merge-gate  req-answ  ${text}`))],
    // 200 draft metadata rows — one per stored record, no summary tail.
    ['outbound-drafts', OUTBOUND_DRAFT_FRAME_BEGIN, OUTBOUND_DRAFT_FRAME_END,
      (text: string) => frameOutboundDraftList('codex',
        Array.from({ length: 200 }, (_, i) => outboundDraft(i, text)))],
    // One draft whose 199-line body plus its header row make the 200 rows.
    ['outbound-draft', OUTBOUND_DRAFT_FRAME_BEGIN, OUTBOUND_DRAFT_FRAME_END,
      (text: string) => frameOutboundDraft('codex',
        outboundDraft(0, text, Array.from({ length: 199 }, () => text).join('\n')))],
    ['peer-mail', PEER_MAIL_FRAME_BEGIN, PEER_MAIL_FRAME_END,
      (text: string) => framePeerMail('codex', Array(200).fill(envelope(text)))],
    ['work-board', WORK_BOARD_FRAME_BEGIN, WORK_BOARD_FRAME_END,
      (text: string) => frameFleetWorkBoard('codex',
        Array(200).fill(`req-x RECEIVED as-of=t source=receivedAt owner-missing=yes owner=unknown `
          + `claim=unknown channel=bus ref=${text}`))],
    ['agent-roster', AGENT_ROSTER_FRAME_BEGIN, AGENT_ROSTER_FRAME_END,
      (text: string) => frameAgentRoster('codex',
        Array(200).fill(`claude  sess-1  ${text}  running  mason  1  2026-01-01T00:00:00.000Z  -`))],
    ['needs-answer', NEEDS_ANSWER_FRAME_BEGIN, NEEDS_ANSWER_FRAME_END,
      (text: string) => frameFleetNeedsAnswer('codex',
        Array(200).fill(`nm-000000000000 answered via cli at 2026-01-01T00:00:00.000Z (bus cursor 1)\nitem: ${text}\nreply: ${text}`))],
    ['worklog', WORKLOG_FRAME_BEGIN, WORKLOG_FRAME_END,
      (text: string) => frameWorklog('codex',
        Array(200).fill(`01-01 00:00 leader   ${text}`))],
    ['job-log', JOB_LOG_FRAME_BEGIN, JOB_LOG_FRAME_END,
      (text: string) => frameJobLog('codex',
        Array(200).fill(`01-01 00:00 work · model-a · phantom  J1  ${text}  Merged PR 1`))],
    ['leader-board', LEADER_BOARD_FRAME_BEGIN, LEADER_BOARD_FRAME_END,
      (text: string) => frameFleetLeaderBoard('codex',
        Array(200).fill(`  nm-000000000000  ${text}`))],
    // 199 seat heads plus the seats=/schema= tail make the 200 rows the
    // omission-count assertion below is written against.
    ['bot-seats', BOT_SEATS_FRAME_BEGIN, BOT_SEATS_FRAME_END, (text: string) => frameBotSeats('codex', {
      schema: 'phantom-bot-seats.v1', handoffsSkipped: 0,
      seats: Array.from({ length: 199 }, (_, i) => botSeatView(i, text)),
    })],
    // 99 plan entries carrying one handoff record each plus one empty entry:
    // 99 heads + 99 records + 1 head = 199 rows, then the seats=/apply= tail.
    ['bot-handoffs', BOT_SEATS_FRAME_BEGIN, BOT_SEATS_FRAME_END, (text: string) => {
      const seats: SeatHandoffPlanEntry[] = Array.from({ length: 99 }, (_, i) => ({
        seatId: `seat-${i}`, participantId: text, state: 'idle', eligible: true, handoffs: [seatHandoff(i, text)],
      }));
      seats.push({ seatId: 'seat-last', participantId: 'agent:last', state: 'idle', eligible: false, handoffs: [] });
      return frameSeatHandoffsPlan('codex', { schema: 'phantom-bot-handoffs-plan.v1', apply: false, seats });
    }],
    ['bot-handoffs-apply', BOT_SEATS_FRAME_BEGIN, BOT_SEATS_FRAME_END, (text: string) => {
      const seats: SeatHandoffsApplySeat[] = Array.from({ length: 99 }, (_, i) => ({
        seatId: `seat-${i}`, participantId: text, eligible: true, outcome: 'applied', state: 'idle',
        handoffs: [{ ...seatHandoff(i, text), notifications: { bus: 'posted', owner: 'sent' } }],
      }));
      seats.push({ seatId: 'seat-last', participantId: 'agent:last', eligible: false, outcome: 'skipped', state: 'idle', handoffs: [] });
      return frameSeatHandoffsApply('codex', { schema: 'phantom-bot-handoffs-apply.v1', apply: true, seats });
    }],
    // One head plus 199 handoff records is the whole 200-row frame — the
    // single-seat read carries no summary tail.
    ['bot-handoff', BOT_SEATS_FRAME_BEGIN, BOT_SEATS_FRAME_END, (text: string) => frameSeatHandoffPlan('codex', {
      seatId: text, state: 'draining', apply: false,
      handoffs: Array.from({ length: 199 }, (_, i) => seatHandoff(i, text)),
    })],
    // 98 two-line bots plus one three-line bot = 199 rows, then bots=99.
    ['bot-records', BOT_RECORDS_FRAME_BEGIN, BOT_RECORDS_FRAME_END, (text: string) => framePhantomBots('codex',
      Array.from({ length: 99 }, (_, i) => phantomBotRecord(i, text, i === 0 ? 1 : 0)))],
    // One record with 197 needs-you rows: head + memory + 197 + bot= tail = 200.
    ['bot-record', BOT_RECORDS_FRAME_BEGIN, BOT_RECORDS_FRAME_END,
      (text: string) => framePhantomBot('codex', phantomBotRecord(0, text, 197))],
    // The explain frame adds one routing row and one bot= tail over the same
    // record lines, so 196 needs-you rows still make exactly 200.
    ['bot-explain', BOT_RECORDS_FRAME_BEGIN, BOT_RECORDS_FRAME_END, (text: string) => framePhantomBotExplain('codex', {
      record: phantomBotRecord(0, text, 196),
      routing: { decision: { path: 'fallback', lane: null, model: null, reason_codes: ['no-candidates'] },
        rejected: [], tierCeiling: 'frontier' },
    })],
    ['bus-identities', AGENT_IDENTITIES_FRAME_BEGIN, AGENT_IDENTITIES_FRAME_END,
      (text: string) => frameBusIdentities('codex',
        Array(200).fill(`atlas           agt_0123456789abcdef0123  runtimes=claude/claude/${text}  aliases=${text}`))],
    ['bus-channels', AGENT_CHANNELS_FRAME_BEGIN, AGENT_CHANNELS_FRAME_END,
      (text: string) => frameBusChannelList('codex',
        Array(200).fill(`#${text}  members=atlas,nova  createdBy=atlas  createdAt=2026-01-01T00:00:00.000Z`))],
    ['bus-mesh', AGENT_MESH_FRAME_BEGIN, AGENT_MESH_FRAME_END,
      (text: string) => frameAgentMesh('codex',
        Array(200).fill(`agent:nova  claude  active  2026-01-01T00:00:00.000Z  ${text}`))],
    // 199 text rows plus the waiting/sourceState tail make the 200 rows the
    // omission-count assertion below is written against.
    ['teammate-texts', TEAMMATE_TEXTS_FRAME_BEGIN, TEAMMATE_TEXTS_FRAME_END,
      (text: string) => frameTeammateTexts('codex',
        [...Array.from({ length: 199 }, (_, i) => `30m  ${i}  imessage:abc123def4567890  ${text}`),
          '199 waiting, oldest 30m sourceState=healthy'])],
    ['teammates', TEAMMATE_ROSTER_FRAME_BEGIN, TEAMMATE_ROSTER_FRAME_END,
      (text: string) => frameFleetTeammates('codex',
        Array(200).fill(`dot-agent  imessage  ********0100  off-plan  -  -  2  a2a-config  ${text}`))],
    // 199 item rows plus the ledger-state head make the 200 rows the
    // omission-count assertion below is written against.
    ['needs-you', NEEDS_YOU_FRAME_BEGIN, NEEDS_YOU_FRAME_END,
      (text: string) => frameNeedsYouList('codex',
        [`needs-you ledger=available hardLimit=199 auto=0 probe=${text}`,
          ...Array.from({ length: 199 }, (_, i) => `  ${i + 1}. ${text} (reason) — yes / no: ${text}`)])],
    ['session-handoff', SESSION_HANDOFF_FRAME_BEGIN, SESSION_HANDOFF_FRAME_END,
      (text: string) => frameSessionHandoff('codex', Array(200).fill(`  "goal": "${text}"`))],
    ['claim-drift', CLAIM_DRIFT_FRAME_BEGIN, CLAIM_DRIFT_FRAME_END,
      (text: string) => frameFleetClaimDrift('codex',
        Array(200).fill(`bus-only id=fake-1 cursor=1 received-at=2026-01-01T00:00:00.000Z lease-until=2026-01-01T01:00:00.000Z owner=${text}`))],
    ['bus-status', BUS_STATUS_FRAME_BEGIN, BUS_STATUS_FRAME_END,
      (text: string) => frameBusStatus('codex',
        Array(200).fill(`store available retained=1/1024 bytes=10/1048576 live=1 expired=0 ${text}`))],
    // 199 marker rows plus the claims/state tail make the 200 rows the
    // omission-count assertion below is written against — the same shape
    // the comms-drafts case keeps.
    ['trail-claims', TRAIL_FRAME_BEGIN, TRAIL_FRAME_END, (text: string) => frameTrailClaims('codex', {
      status: 'ok', state: 'available', unreadable: 0, truncated: false,
      asOf: '2026-01-01T00:00:00.000Z',
      claims: Array.from({ length: 199 }, (_, i) => trailClaimView(i, text)),
    })],
    // One marker row, the checkpoint head and goal line, then 197 authored
    // items across done/next/evidence/openQuestions — the whole 200-row
    // frame the omission-count assertion is written against.
    ['trail-resume', TRAIL_FRAME_BEGIN, TRAIL_FRAME_END, (text: string) => frameTrailResume('codex', {
      status: 'ok', claim: trailClaimView(0, text), checkpoint: trailCheckpoint(text),
    })],
  ] as const;

  function envelope(text: string): BusEnvelope {
    return { id: 'a', from: 'agent:atlas', to: 'agent:nova', priority: 'P2', ttl: 60_000, body: text };
  }

  /** One seat-roster row — only the fields the frame renders need real values. */
  function botSeatView(i: number, text: string): BotSeatsRoster['seats'][number] {
    return {
      id: `seat-${i}`, kind: 'local', displayName: text, capabilities: [],
      participantId: `agent:seat-${i}`, provider: 'local', state: 'idle', acceptsNewWork: false,
      quota: { status: 'unknown', reason: 'no-quota-source', asOf: null },
      claims: [], claimsOwner: { ref: `agent:seat-${i}`, identity: null, registry: 'missing' },
      inFlight: [], handoffs: [], adapter: { status: 'unknown' },
    } as unknown as BotSeatsRoster['seats'][number];
  }

  function seatHandoff(i: number, text: string): SeatHandoff {
    return { schema: 'phantom-bot-handoff.v1', handoffId: 'a'.repeat(63) + String(i % 10),
      seatId: `seat-${i}`, work: { kind: 'bus-claim', ref: text },
      done: text, left: text, branch: text, pr: text, createdAt: '2026-01-01T00:00:00.000Z' };
  }

  function phantomBotRecord(i: number, text: string, needsYouCount: number): PhantomBot {
    return {
      schema: 'phantom-bot.v1', id: `bot-${i}`, outcome: text, repos: [], triggers: [],
      lanePolicy: { needs: [], min_tier: 'fast', max_tier: 'work', max_cost_class: 'included' },
      memory: { pointer: 'memory.md' }, channels: [],
      needsYou: Array.from({ length: needsYouCount }, (_, n) => ({
        id: `n-${n}`, kind: 'fyi' as const, title: text, createdAt: '2026-01-01T00:00:00.000Z' })),
      profile: 'helper',
    };
  }

  /** One stored outbound draft — only the fields the frame renders need real values. */
  function outboundDraft(i: number, text: string, body?: string): OutboundDraft {
    return { id: `d-${i.toString(16).padStart(16, '0')}`, status: 'pending', channel: 'email',
      to: 'reader@example.com', subject: `Draft ${i} ${text}`, body: body ?? text, source: `s${i}.eml`,
      digest: 'a'.repeat(64), createdAt: '2026-01-01T00:00:00.000Z' };
  }

  /** One trail marker — only the fields the frame renders need real values. */
  function trailClaimView(i: number, text: string): TrailClaimView {
    return { claimKey: `repo:example/project-${i}`, owner: `job-${i}`, jobId: `J-${i}`,
      status: 'live', leaseMs: 600_000, leaseUntil: 1_800_000_000_000,
      leaseRemainingMs: 300_000, heartbeatAt: 1_799_999_000_000, heartbeatAgeMs: 1_000,
      note: text, worktree: `/abs/wt-${i}`, checkpoint: `/abs/ckpt-${i}.json`,
      createdAt: 1_799_998_000_000, updatedAt: 1_799_999_000_000 };
  }

  /** One saved checkpoint whose 197 authored items make the resume frame's
   * 200 rows with the claim row, checkpoint head and goal line. */
  function trailCheckpoint(text: string): AgentCheckpoint {
    return { version: 1, goal: text,
      done: Array.from({ length: 49 }, () => text),
      next: Array.from({ length: 49 }, () => text),
      evidence: Array.from({ length: 50 }, () => text),
      openQuestions: Array.from({ length: 49 }, () => text) };
  }

  /** The needs-triage frame opens with a static status/applied head, so the
   * shared lines[1]-carries-text assertion cannot see it; this check keeps
   * the same byte bound, marker pair and honest omission count. */
  it('bounds the needs-triage frame as sent, with an accurate omission count', () => {
    const text = '測試🚀'.repeat(250);
    const frame = frameFleetNeedsTriage('codex', {
      status: 'available', applied: false,
      auto: Array.from({ length: 99 }, (_, i) => ({ id: `nm-auto-${i}`, text })),
      hardLimit: Array.from({ length: 99 }, (_, i) => ({ id: `nm-hard-${i}`, text, limit: 'money' as const, reason: 'money or billing' })),
    });
    const lines = frame.split('\n');
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
    expect(lines[0]).toBe(NEEDS_TRIAGE_FRAME_BEGIN);
    expect(lines.at(-1)).toBe(NEEDS_TRIAGE_FRAME_END);
    expect(lines.slice(1).join('\n')).toContain('測試🚀');
    // 2 head/summary rows plus 198 item rows is the whole 200-row frame.
    expect(lines.at(-2)).toBe(`(${200 - (lines.length - 3)} more needs-triage lines not shown; read the triage again)`);
  });

  it('bounds the leader-inbox frame as sent, with an accurate omission count', () => {
    const text = '測試🚀'.repeat(250);
    const entry = { at: '2026-11-28 09:14', source: 'phone (phone-a1b2c3d4e5f6g7h8)', priority: null, text };
    const frame = frameLeaderInbox('codex', {
      sourceState: 'healthy',
      entries: Array.from({ length: 199 }, () => entry),
    });
    const lines = frame.split('\n');
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
    expect(lines[0]).toBe(MASON_INBOX_FRAME_BEGIN);
    expect(lines.at(-1)).toBe(MASON_INBOX_FRAME_END);
    expect(lines.slice(1).join('\n')).toContain('測試🚀');
    expect(lines.at(-2)).toBe(`(${200 - (lines.length - 3)} more leader-inbox lines not shown; read the leader inbox again)`);
  });

  it.each(cases)('bounds the %s frame as sent, with an accurate omission count', (_, begin, end, render) => {
    const frame = render('測試🚀'.repeat(250));
    const lines = frame.split('\n');
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
    expect(lines[0]).toBe(begin);
    expect(lines.at(-1)).toBe(end);
    expect(lines[1]).toContain('測試🚀');
    expect(lines.at(-2)).toContain(`(${200 - (lines.length - 3)} more `);
  });

  /** One forum post — only the fields the frame renders need real values. */
  function forumPost(i: number, text: string): ForumView['posts'][number] {
    return { id: `p-${i}`, threadId: 't-0', channelId: 'goals', parentId: null,
      authorId: 'codex', authorKind: 'agent', kind: 'note', body: text,
      createdAt: '2026-01-01T00:00:00.000Z', threadTitle: text,
      payload: { kind: 'note' }, mentions: [] };
  }

  // Both forum frames open with a static coverage head (posts=/commitments=),
  // so the shared lines[1]-carries-text assertion cannot see them; these
  // checks keep the same byte bound, marker pair and honest omission count.
  it('bounds the forum-view frame as sent, with an accurate omission count', () => {
    const text = '測試🚀'.repeat(250);
    const view: ForumView = {
      v: 1, generatedAt: '2026-01-01T00:00:00.000Z', matched: 199, omitted: 0,
      channels: ['goals', 'incidents', 'reviews', 'releases', 'growth'].map(id => ({
        id, title: text, purpose: text, posts: 199, overdue: 0 })),
      threads: [{ id: 't-0', channelId: 'goals', title: text, posts: 199,
        createdAt: '2026-01-01T00:00:00.000Z' }],
      posts: Array.from({ length: 199 }, (_, i) => forumPost(i, text)),
      commitments: [],
    };
    const frame = frameForumView('codex', view);
    const lines = frame.split('\n');
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
    expect(lines[0]).toBe(FORUM_FRAME_BEGIN);
    expect(lines.at(-1)).toBe(FORUM_FRAME_END);
    expect(lines.slice(1).join('\n')).toContain('測試🚀');
    expect(lines[1]).toContain('matched=199');
    expect(lines.at(-2)).toContain('more forum lines not shown');
  });

  it('bounds the forum-commitments frame as sent, with an accurate omission count', () => {
    const text = '測試🚀'.repeat(250);
    const commitments: ForumView['commitments'] = Array.from({ length: 199 }, (_, i) => ({
      id: `p-${i}`, owner: text, deadline: '2026-01-01T00:00:00.000Z',
      status: 'open', summary: text, channelId: 'goals' }));
    const frame = frameForumCommitments('codex', commitments);
    const lines = frame.split('\n');
    expect(Buffer.byteLength(frame)).toBeLessThanOrEqual(BUS_INBOX_FRAME_MAX);
    expect(lines[0]).toBe(FORUM_FRAME_BEGIN);
    expect(lines.at(-1)).toBe(FORUM_FRAME_END);
    expect(lines.slice(1).join('\n')).toContain('測試🚀');
    expect(lines[1]).toBe('commitments=199');
    expect(lines.at(-2)).toContain('more forum lines not shown');
  });

  it('counts both markers, separators and the real footer after scrubbing', () => {
    const emptyBytes = Buffer.byteLength(`${BUS_FEED_FRAME_BEGIN}\n${BUS_FEED_FRAME_END}`);
    const note = '(1 more feed lines not shown; read the work feed again)';
    const rowBytes = BUS_INBOX_FRAME_MAX - emptyBytes - Buffer.byteLength(note) - 2;
    const first = '測'.repeat(Math.floor(rowBytes / 3)) + 'a'.repeat(rowBytes % 3);
    const frame = frameBusWorkFeed('codex', [first, '🚀'.repeat(40)]);
    expect(Buffer.byteLength(frame)).toBe(BUS_INBOX_FRAME_MAX);
    expect(frame).toBe([BUS_FEED_FRAME_BEGIN, first, note, BUS_FEED_FRAME_END].join('\n'));

    const exact = 'a'.repeat(BUS_INBOX_FRAME_MAX - emptyBytes - 1);
    expect(Buffer.byteLength(frameBusWorkFeed('claude', [exact]))).toBe(BUS_INBOX_FRAME_MAX);
    expect(frameBusWorkFeed('claude', [exact, 'b']))
      .toBe([BUS_FEED_FRAME_BEGIN, '(2 more feed lines not shown; read the work feed again)', BUS_FEED_FRAME_END].join('\n'));
    expect(frameBusWorkFeed('claude', [`one\t\n${BUS_FEED_FRAME_END}\u0007 two`]))
      .toBe([BUS_FEED_FRAME_BEGIN, 'one [frame marker removed]  two', BUS_FEED_FRAME_END].join('\n'));
  });
});
