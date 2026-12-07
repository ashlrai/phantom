/** The unified comms inbox for the Inbox pane (GET /api/verse/comms/inbox). Read only; narrowing is defensive, never repairing. */
import { relativeTime } from '../../../lib/relative-time.js';
export const UNIFIED_INBOX_PATH = '/api/verse/comms/inbox?limit=20';
/** Every pending item, for the expanded Waiting list. */
export const UNIFIED_INBOX_ALL_PATH = '/api/verse/comms/inbox?limit=200';
const DETAIL_MAX = 300;
/** The CLI twin of this card. */
export const UNIFIED_INBOX_COMMAND = 'phm comms inbox';

<<<<<<< eib
const SOURCES = ['needs-you', 'needs-you-delivery', 'imessage', 'teammate-tasks', 'imessage-patches', 'owner-thread', 'owner-delivery', 'owner-reply', 'owner-mirror', 'owner-pair', 'owner-chat', 'channel-mirror', 'inbox-acks', 'drafts', 'comms-mail', 'comms-agent', 'bus', 'mailbox', 'context-replies', 'board', 'work-board', 'conversations', 'wakes', 'seats', 'peer-dispatch', 'peer-inbox', 'session-handoff', 'org-outbox', 'subagents', 'gmail', 'linkedin', 'requests', 'email-inbox', 'email-outbox', 'team-approvals', 'proposals', 'slack', 'slack-sends', 'leader-delivery', 'leader-network', 'leader-replies', 'coordination', 'claim-drift', 'claim-notices', 'send-gate', 'devin-consumption', 'router-queue', 'jobs-stuck', 'channel-health', 'queue-parked', 'queue-defects', 'stuck-fixes', 'stranded-work', 'stranded-branches', 'dispatch-stuck', 'apps-recovery', 'forum', 'trail', 'job-control', 'orders', 'fleet-live', 'fleet-held', 'main-health', 'autofix-incidents', 'cos-delivery', 'node-pool', 'pins', 'holds', 'work-claims', 'orchestration', 'bus-mirror'] as const;
const KINDS = ['needs-you', 'needs-you-delivery', 'teammate-text', 'teammate-task', 'patch-transfer-failed', 'owner-message', 'owner-reply-undelivered', 'owner-reply-unconfirmed', 'owner-mirror-pending', 'owner-pair-waiting', 'owner-chat-pending', 'channel-mirror-pending', 'inbox-ack', 'draft-approval', 'comms-mail', 'comms-approvals', 'bus-work', 'bus-handoff', 'bus-dead-letter', 'bus-notice', 'forum-mention', 'forum-commitment', 'forum-proposal', 'forum-review-request', 'mailbox-message', 'context-reply', 'board-delivery', 'board-task', 'work-board-received', 'work-board-assigned', 'work-board-blocked', 'agent-thread', 'wake-hint', 'seat-handoff', 'seat-notice', 'peer-dispatch-result', 'peer-message', 'session-handoff', 'org-membership', 'subagent-plan', 'gmail-over-target', 'linkedin-message', 'comms-request', 'comms-request-undelivered', 'email-inbound', 'email-stuck', 'team-approval', 'inbox-proposal', 'slack-request', 'slack-send-unconfirmed', 'leader-message-undelivered', 'leader-request', 'leader-request-incomplete', 'leader-reply-unconfirmed', 'leader-digest-unconfirmed', 'leader-reply-failed', 'leader-reply-orphaned', 'leader-reply-unclaimed', 'coordination-message', 'coordination-assignment', 'coordination-return-unposted', 'claim-drift-bus', 'claim-drift-coordination', 'claim-drift-owner', 'claim-unbound', 'claim-notice-pending', 'send-gate-kill', 'send-gate-pause', 'devin-consumption-unconfirmed', 'router-queue-job', 'stuck-ghost', 'stuck-job', 'channel-blocked', 'channel-degraded', 'channel-unknown', 'parked-dep-waiting', 'parked-dep-stale', 'parked-group', 'queue-defect', 'stuck-fix', 'stranded-worktree', 'stranded-branch', 'dispatch-stuck', 'apps-recovery-retrying', 'apps-recovery-silent', 'apps-recovery-failed', 'trail-claim', 'job-control-request', 'order-uncovered', 'owner-hold', 'quarantine', 'revert', 'owner-lane-pr', 'held-launch', 'idle-lane', 'launched-no-finish', 'finished-no-publish', 'main-red', 'main-guardian-off', 'main-guardian-stale', 'autofix-incident-failed', 'autofix-incident-open', 'cos-delivery-uncertain', 'cos-delivery-orphaned', 'node-pool-blocked', 'node-pool-waiting', 'node-pool-unscoped', 'staged-pin', 'explicit-hold', 'work-claim-expired', 'bus-mirror-lag', 'orchestration-reserved', 'orchestration-stale', 'orchestration-invalid', 'orchestration-capacity'] as const;
=======
const SOURCES = ['needs-you', 'needs-you-delivery', 'imessage', 'teammate-tasks', 'imessage-patches', 'owner-thread', 'owner-delivery', 'owner-mirror', 'owner-pair', 'owner-chat', 'channel-mirror', 'inbox-acks', 'drafts', 'comms-mail', 'bus', 'mailbox', 'context-replies', 'board', 'work-board', 'conversations', 'wakes', 'seats', 'peer-dispatch', 'peer-inbox', 'session-handoff', 'org-outbox', 'subagents', 'gmail', 'linkedin', 'requests', 'email-inbox', 'email-outbox', 'team-approvals', 'proposals', 'slack', 'slack-sends', 'leader-delivery', 'leader-network', 'leader-replies', 'coordination', 'claim-drift', 'claim-notices', 'send-gate', 'devin-consumption', 'router-queue', 'jobs-stuck', 'channel-health', 'queue-parked', 'queue-defects', 'stuck-fixes', 'stranded-work', 'stranded-branches', 'dispatch-stuck', 'apps-recovery', 'forum', 'trail', 'job-control', 'fleet-live', 'fleet-held', 'main-health', 'node-pool', 'pins', 'holds', 'orchestration'] as const;
const KINDS = ['needs-you', 'needs-you-delivery', 'teammate-text', 'teammate-task', 'patch-transfer-failed', 'owner-message', 'owner-reply-undelivered', 'owner-mirror-pending', 'owner-pair-waiting', 'owner-chat-pending', 'channel-mirror-pending', 'inbox-ack', 'draft-approval', 'comms-mail', 'bus-work', 'bus-handoff', 'bus-dead-letter', 'bus-notice', 'forum-mention', 'forum-commitment', 'forum-proposal', 'forum-review-request', 'mailbox-message', 'context-reply', 'board-delivery', 'board-task', 'work-board-received', 'work-board-assigned', 'work-board-blocked', 'agent-thread', 'wake-hint', 'seat-handoff', 'seat-notice', 'peer-dispatch-result', 'peer-message', 'session-handoff', 'org-membership', 'subagent-plan', 'gmail-over-target', 'linkedin-message', 'comms-request', 'comms-request-undelivered', 'email-inbound', 'email-stuck', 'team-approval', 'inbox-proposal', 'slack-request', 'slack-send-unconfirmed', 'leader-message-undelivered', 'leader-request', 'leader-request-incomplete', 'leader-reply-unconfirmed', 'leader-digest-unconfirmed', 'leader-reply-failed', 'leader-reply-orphaned', 'leader-reply-unclaimed', 'coordination-message', 'coordination-assignment', 'coordination-return-unposted', 'claim-drift-bus', 'claim-drift-coordination', 'claim-drift-owner', 'claim-unbound', 'claim-notice-pending', 'send-gate-kill', 'send-gate-pause', 'devin-consumption-unconfirmed', 'router-queue-job', 'stuck-ghost', 'stuck-job', 'channel-blocked', 'channel-degraded', 'channel-unknown', 'parked-dep-waiting', 'parked-dep-stale', 'parked-group', 'queue-defect', 'stuck-fix', 'stranded-worktree', 'stranded-branch', 'dispatch-stuck', 'apps-recovery-retrying', 'apps-recovery-silent', 'apps-recovery-failed', 'trail-claim', 'job-control-request', 'owner-hold', 'quarantine', 'revert', 'owner-lane-pr', 'held-launch', 'idle-lane', 'launched-no-finish', 'finished-no-publish', 'main-red', 'main-guardian-off', 'main-guardian-stale', 'node-pool-blocked', 'node-pool-waiting', 'node-pool-unscoped', 'staged-pin', 'explicit-hold', 'orchestration-reserved', 'orchestration-stale', 'orchestration-invalid', 'orchestration-capacity'] as const;
>>>>>>> master
const SEVERITIES = ['info', 'warn', 'high'] as const;
const STATES = ['healthy', 'missing', 'degraded', 'unavailable'] as const;
const EXPIRES_SOON_MS = 30 * 60_000;

export type InboxSource = (typeof SOURCES)[number];
export type InboxKind = (typeof KINDS)[number];
export type InboxSeverity = (typeof SEVERITIES)[number];
export type InboxSourceState = (typeof STATES)[number];

export interface UnifiedInboxEntry {
  id: string;
  source: InboxSource;
  kind: InboxKind;
  severity: InboxSeverity;
  blocking: boolean;
  title: string;
  /** Why it waits (sender and age, subject, plan size); absent when the API sent none or a non-string. */
  detail?: string;
  since: string | null;
  expiresAt: string | null;
  act: string[];
}

export interface UnifiedInboxSources {
  /** null: the source was absent from the response. `pending` is null when
   * the source could not be read — its pending total is unknown, never 0. */
  [source: string]: { state: InboxSourceState; pending: number | null } | null;
}

export type UnifiedInboxView =
  | { unavailable: true }
  | { unavailable?: false; total: number; omitted: number; sources: UnifiedInboxSources; items: UnifiedInboxEntry[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === 'string' && (list as readonly string[]).includes(v);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

function readEntry(raw: unknown): UnifiedInboxEntry | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.title !== 'string') return null;
  if (!oneOf(SOURCES, raw.source) || !oneOf(KINDS, raw.kind) || !oneOf(SEVERITIES, raw.severity)) return null;
  return {
    id: raw.id, source: raw.source, kind: raw.kind, severity: raw.severity,
    blocking: raw.blocking === true, title: raw.title,
    since: isoOrNull(raw.since), expiresAt: isoOrNull(raw.expiresAt),
    act: Array.isArray(raw.act) ? raw.act.filter((a): a is string => typeof a === 'string') : [],
    // Omitted (not null) when absent so entries without a detail keep their prior shape.
    ...(typeof raw.detail === 'string' && { detail: raw.detail.slice(0, DETAIL_MAX) }),
  };
}

export function readUnifiedInboxView(data: unknown): UnifiedInboxView | null {
  if (!isRecord(data) || data.schema !== 'comms.unified-inbox.v1') return null;
  if (data.unavailable === true) return { unavailable: true };
  if (!isCount(data.total) || !isCount(data.omitted) || !isRecord(data.sources) || !Array.isArray(data.items)) return null;
  const sources: UnifiedInboxSources = {};
  for (const source of SOURCES) {
    const report = (data.sources as Record<string, unknown>)[source];
    sources[source] = isRecord(report) && oneOf(STATES, report.state) &&
      (report.pending === null || isCount(report.pending))
      ? { state: report.state, pending: report.pending } : null;
  }
  const items = data.items.map(readEntry).filter((e): e is UnifiedInboxEntry => e !== null);
  return { total: data.total, omitted: data.omitted, sources, items };
}

<<<<<<< eib
const SOURCE_NAMES: Record<InboxSource, string> = { 'needs-you': 'Needs you', 'needs-you-delivery': 'Needs-you delivery', imessage: 'iMessage', 'teammate-tasks': 'Teammate tasks', 'imessage-patches': 'Patch transfers', 'owner-thread': 'Owner thread', 'owner-delivery': 'Owner delivery', 'owner-mirror': 'Owner mirror', 'owner-pair': 'Owner pair', 'owner-chat': 'Owner chat', 'channel-mirror': 'Channel mirror', 'inbox-acks': 'Inbox acks', drafts: 'Drafts', 'comms-mail': 'Comms mail', bus: 'Bus', mailbox: 'Mailbox', 'context-replies': 'Context replies', board: 'Board', 'work-board': 'Work board', conversations: 'Conversations', wakes: 'Wakes', seats: 'Seats', 'peer-dispatch': 'Peer dispatch', 'peer-inbox': 'Peer inbox', 'session-handoff': 'Session handoff', 'org-outbox': 'Org outbox', subagents: 'Subagents', gmail: 'Gmail', linkedin: 'LinkedIn', requests: 'Requests', 'email-inbox': 'Email inbox', 'email-outbox': 'Email outbox', 'team-approvals': 'Team approvals', proposals: 'Proposals', slack: 'Slack', 'slack-sends': 'Slack sends', 'leader-delivery': 'Leader delivery', 'leader-network': 'Leader network', 'leader-replies': 'Leader replies', coordination: 'Coordination', 'claim-drift': 'Claim drift', 'claim-notices': 'Claim notices', 'send-gate': 'Send gate', 'devin-consumption': 'Devin consumption', 'router-queue': 'Router queue', 'jobs-stuck': 'Jobs stuck', 'channel-health': 'Channel health', 'queue-parked': 'Queue parked', 'queue-defects': 'Queue defects', 'stuck-fixes': 'Stuck fixes', 'stranded-work': 'Stranded work', 'stranded-branches': 'Stranded branches', 'dispatch-stuck': 'Dispatch stuck', 'apps-recovery': 'Apps recovery', forum: 'Forum', trail: 'Trail', 'job-control': 'Job control', 'fleet-live': 'Fleet live', 'fleet-held': 'Fleet held', 'main-health': 'Main health', 'node-pool': 'Node pool', pins: 'Pins', holds: 'Holds', orchestration: 'Orchestration', 'orders': 'Orders', 'cos-delivery': 'CoS delivery', 'autofix-incidents': 'Autofix incidents', 'comms-agent': 'Comms agent', 'bus-mirror': 'Dispatch mirror', 'work-claims': 'Work claims', 'owner-reply': 'Owner reply'};
const ITEM_LABELS: Record<InboxSource, string> = { 'needs-you': 'Needs you', 'needs-you-delivery': 'Needs-you delivery', imessage: 'Teammate text', 'teammate-tasks': 'Teammate task', 'imessage-patches': 'Patch transfer', 'owner-thread': 'Owner message', 'owner-delivery': 'Undelivered reply', 'owner-mirror': 'Bus mirror', 'owner-pair': 'Owner pair', 'owner-chat': 'Owner chat', 'channel-mirror': 'Channel mirror', 'inbox-acks': 'Inbox ack', drafts: 'Draft', 'comms-mail': 'Comms mail', bus: 'Bus work', mailbox: 'Mailbox mail', 'context-replies': 'Context reply', board: 'Board item', 'work-board': 'Work board item', conversations: 'Agent thread', wakes: 'Wake hint', seats: 'Seat handoff', 'peer-dispatch': 'Peer result', 'peer-inbox': 'Peer mail', 'session-handoff': 'Session handoff', 'org-outbox': 'Org membership', subagents: 'Subagent', gmail: 'Gmail inbox', linkedin: 'LinkedIn message', requests: 'Comms request', 'email-inbox': 'Inbound email', 'email-outbox': 'Stuck reply', 'team-approvals': 'Team approval', proposals: 'Proposal', slack: 'Slack request', 'slack-sends': 'Slack send', 'leader-delivery': 'Leader message', 'leader-network': 'Leader network', 'leader-replies': 'Leader reply', coordination: 'Coordination', 'claim-drift': 'Claim drift', 'claim-notices': 'Claim notice', 'send-gate': 'Send gate', 'devin-consumption': 'Devin connection', 'router-queue': 'Router job', 'jobs-stuck': 'Stuck job', 'channel-health': 'Channel', 'queue-parked': 'Parked job', 'queue-defects': 'Dead queue row', 'stuck-fixes': 'Stuck fix', 'stranded-work': 'Stranded work', 'stranded-branches': 'Stranded branch', 'dispatch-stuck': 'Dispatch job', 'apps-recovery': 'App recovery', forum: 'Forum item', trail: 'Trail claim', 'job-control': 'Control request', 'fleet-live': 'Fleet needs you', 'fleet-held': 'Not running', 'main-health': 'Main health', 'node-pool': 'Node job', pins: 'Staged pin', holds: 'Hold', orchestration: 'Orchestration', 'orders': 'Uncovered order', 'cos-delivery': 'CoS delivery', 'autofix-incidents': 'Autofix incident', 'comms-agent': 'Comms approvals', 'bus-mirror': 'Dispatch mirror', 'work-claims': 'Work claim', 'owner-reply': 'Plan reply'};
=======
const SOURCE_NAMES: Record<InboxSource, string> = { 'needs-you': 'Needs you', 'needs-you-delivery': 'Needs-you delivery', imessage: 'iMessage', 'teammate-tasks': 'Teammate tasks', 'imessage-patches': 'Patch transfers', 'owner-thread': 'Owner thread', 'owner-delivery': 'Owner delivery', 'owner-mirror': 'Owner mirror', 'owner-pair': 'Owner pair', 'owner-chat': 'Owner chat', 'channel-mirror': 'Channel mirror', 'inbox-acks': 'Inbox acks', drafts: 'Drafts', 'comms-mail': 'Comms mail', bus: 'Bus', mailbox: 'Mailbox', 'context-replies': 'Context replies', board: 'Board', 'work-board': 'Work board', conversations: 'Conversations', wakes: 'Wakes', seats: 'Seats', 'peer-dispatch': 'Peer dispatch', 'peer-inbox': 'Peer inbox', 'session-handoff': 'Session handoff', 'org-outbox': 'Org outbox', subagents: 'Subagents', gmail: 'Gmail', linkedin: 'LinkedIn', requests: 'Requests', 'email-inbox': 'Email inbox', 'email-outbox': 'Email outbox', 'team-approvals': 'Team approvals', proposals: 'Proposals', slack: 'Slack', 'slack-sends': 'Slack sends', 'leader-delivery': 'Leader delivery', 'leader-network': 'Leader network', 'leader-replies': 'Leader replies', coordination: 'Coordination', 'claim-drift': 'Claim drift', 'claim-notices': 'Claim notices', 'send-gate': 'Send gate', 'devin-consumption': 'Devin consumption', 'router-queue': 'Router queue', 'jobs-stuck': 'Jobs stuck', 'channel-health': 'Channel health', 'queue-parked': 'Queue parked', 'queue-defects': 'Queue defects', 'stuck-fixes': 'Stuck fixes', 'stranded-work': 'Stranded work', 'stranded-branches': 'Stranded branches', 'dispatch-stuck': 'Dispatch stuck', 'apps-recovery': 'Apps recovery', forum: 'Forum', trail: 'Trail', 'job-control': 'Job control', 'fleet-live': 'Fleet live', 'fleet-held': 'Fleet held', 'main-health': 'Main health', 'node-pool': 'Node pool', pins: 'Pins', holds: 'Holds', orchestration: 'Orchestration' };
const ITEM_LABELS: Record<InboxSource, string> = { 'needs-you': 'Needs you', 'needs-you-delivery': 'Needs-you delivery', imessage: 'Teammate text', 'teammate-tasks': 'Teammate task', 'imessage-patches': 'Patch transfer', 'owner-thread': 'Owner message', 'owner-delivery': 'Undelivered reply', 'owner-mirror': 'Bus mirror', 'owner-pair': 'Owner pair', 'owner-chat': 'Owner chat', 'channel-mirror': 'Channel mirror', 'inbox-acks': 'Inbox ack', drafts: 'Draft', 'comms-mail': 'Comms mail', bus: 'Bus work', mailbox: 'Mailbox mail', 'context-replies': 'Context reply', board: 'Board item', 'work-board': 'Work board item', conversations: 'Agent thread', wakes: 'Wake hint', seats: 'Seat handoff', 'peer-dispatch': 'Peer result', 'peer-inbox': 'Peer mail', 'session-handoff': 'Session handoff', 'org-outbox': 'Org membership', subagents: 'Subagent', gmail: 'Gmail inbox', linkedin: 'LinkedIn message', requests: 'Comms request', 'email-inbox': 'Inbound email', 'email-outbox': 'Stuck reply', 'team-approvals': 'Team approval', proposals: 'Proposal', slack: 'Slack request', 'slack-sends': 'Slack send', 'leader-delivery': 'Leader message', 'leader-network': 'Leader network', 'leader-replies': 'Leader reply', coordination: 'Coordination', 'claim-drift': 'Claim drift', 'claim-notices': 'Claim notice', 'send-gate': 'Send gate', 'devin-consumption': 'Devin connection', 'router-queue': 'Router job', 'jobs-stuck': 'Stuck job', 'channel-health': 'Channel', 'queue-parked': 'Parked job', 'queue-defects': 'Dead queue row', 'stuck-fixes': 'Stuck fix', 'stranded-work': 'Stranded work', 'stranded-branches': 'Stranded branch', 'dispatch-stuck': 'Dispatch job', 'apps-recovery': 'App recovery', forum: 'Forum item', trail: 'Trail claim', 'job-control': 'Control request', 'fleet-live': 'Fleet needs you', 'fleet-held': 'Not running', 'main-health': 'Main health', 'node-pool': 'Node job', pins: 'Staged pin', holds: 'Hold', orchestration: 'Orchestration' };
>>>>>>> master

/** "Needs you 3 · iMessage 1 · Drafts 0 · Bus degraded 2"; a missing source shows "—", never 0. */
export function sourceSummary(sources: UnifiedInboxSources): string {
  return SOURCES.map(source => {
    const report = sources[source] ?? null;
    if (report === null || report.state === 'missing') return `${SOURCE_NAMES[source]} —`;
    const state = report.state === 'healthy' ? '' : ` ${report.state}`;
    return `${SOURCE_NAMES[source]}${state} ${report.pending === null || report.state === 'unavailable' ? '—' : report.pending}`;
  }).join(' · ');
}

function relativeAge(iso: string, nowMs: number): string {
  return relativeTime(iso, nowMs)?.text ?? 'time unknown';
}

export function itemLine(item: UnifiedInboxEntry, nowMs: number): { label: string; title: string; age: string | null } {
  const parts: string[] = [];
  if (item.since !== null) parts.push(relativeAge(item.since, nowMs));
  if (item.expiresAt !== null) {
    const left = Date.parse(item.expiresAt) - nowMs;
    if (left <= EXPIRES_SOON_MS) parts.push(`expires in ${Math.max(0, Math.ceil(left / 60_000))}m`);
  }
  return { label: ITEM_LABELS[item.source], title: item.title, age: parts.length ? parts.join(' · ') : null };
}

const SOURCE_COMMANDS: Record<InboxSource, string> = {
  'needs-you': 'phm fleet needs', 'needs-you-delivery': 'phm fleet needs', imessage: 'phm fleet teammate-texts', 'teammate-tasks': 'phm fleet imessage-tasks list', 'imessage-patches': 'phm fleet teammate-texts', 'owner-thread': 'phm comms thread', 'owner-delivery': 'phm comms thread', 'owner-mirror': 'phm comms status', 'owner-pair': 'phm owner pair status', 'owner-chat': 'phm agents bus chat read', 'channel-mirror': 'phm agents bus status', 'inbox-acks': 'phm fleet inbox-acks',
  drafts: 'phm drafts list --status pending', 'comms-mail': 'phm comms-agent run', bus: 'phm fleet bus-claim', mailbox: 'phm bus inbox', 'context-replies': 'phm fleet context-drain --json', board: 'phm bus board pending', 'work-board': 'phm fleet work-board', conversations: 'phm agents conversations',
  wakes: 'phm agents bus wakes --all',
  seats: 'phm bots handoffs', 'peer-dispatch': 'phm agentnet peers dispatch --apply', 'peer-inbox': 'phm agentnet peers read', 'session-handoff': 'phm checkpoint handoff list', 'org-outbox': 'phm fleet org-sync --apply', subagents: 'phm subagent list --parent <parent-id>', gmail: 'phm fleet gmail-archive-plan', linkedin: 'phm drafts list --status pending', requests: 'phm comms status',
  'email-inbox': 'phm comms email-cycle', 'email-outbox': 'phm fleet email-outbox', 'team-approvals': 'phm approvals', proposals: 'phm inbox', slack: 'phm fleet slack-trace', 'slack-sends': 'phm channels slack status',
  'leader-delivery': 'phm channels', 'leader-network': 'phm leader inbox', 'leader-replies': 'phm imessage replies', coordination: 'phm fleet coordination board',
  'claim-drift': 'phm fleet claim-drift', 'claim-notices': 'phm fleet claim-notices', 'send-gate': 'phm agents bus status',
  'devin-consumption': 'phm devin status',
  'router-queue': 'phm queue stuck', 'jobs-stuck': 'phm jobs stuck', 'channel-health': 'phm fleet channel-health',
  'queue-parked': 'phm fleet queue-parked', 'queue-defects': 'phm fleet ready-bad', 'stuck-fixes': 'phm fleet stuck-fixes', 'stranded-work': 'phm fleet stranded',
  'stranded-branches': 'phm jobs stranded',
  'dispatch-stuck': 'phm fleet stuck', 'apps-recovery': 'phm fleet apps-recovery-state', forum: 'phm forum read',
<<<<<<< eib
  trail: 'phm trail list', 'job-control': 'phm sessions thread', 'fleet-live': 'phm comms inbox --source fleet-live', orders: 'phm fleet orders --uncovered',
  'fleet-held': 'phm fleet held', 'main-health': 'phm fleet main-health', 'autofix-incidents': 'phm autofix --json',
  'cos-delivery': 'phm comms inbox --source cos-delivery',
  'node-pool': 'phm node plan', pins: 'phm approvals', holds: 'phm approvals', 'work-claims': 'phm agents bus work claims --state expired',
  'bus-mirror': 'phm agents bus status',
  orchestration: 'phm fleet orchestrate --json', 'comms-agent': 'phm comms-agent status', 'owner-reply': 'phm owner reply --dry-run'};
=======
  trail: 'phm trail list', 'job-control': 'phm sessions thread', 'fleet-live': 'phm comms inbox --source fleet-live',
  'fleet-held': 'phm fleet held', 'main-health': 'phm fleet main-health',
  'node-pool': 'phm node plan', pins: 'phm approvals', holds: 'phm approvals',
  orchestration: 'phm fleet orchestrate --json',
};
>>>>>>> master
const STATE_MEANINGS: Record<Exclude<InboxSourceState, 'healthy'>, string> = {
  missing: 'not set up on this Mac', degraded: 'read partly; some items may be missing', unavailable: 'could not be read',
};

export interface SourceProblem { source: InboxSource; name: string; meaning: string; command: string }

/** One entry per source that is not healthy; a source absent from the response counts as unreadable. */
export function sourceProblems(sources: UnifiedInboxSources): SourceProblem[] {
  const problems: SourceProblem[] = [];
  for (const source of SOURCES) {
    const state = sources[source]?.state ?? 'unavailable';
    if (state === 'healthy') continue;
    problems.push({ source, name: SOURCE_NAMES[source], meaning: STATE_MEANINGS[state], command: SOURCE_COMMANDS[source] });
  }
  return problems;
}
